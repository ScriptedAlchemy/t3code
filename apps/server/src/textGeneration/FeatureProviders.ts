import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  type ServerProvider,
} from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings as Settings,
} from "@t3tools/contracts/settings";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import {
  FeatureGenerationError,
  FeatureProviderSelection,
} from "@t3tools/plugin-api/feature-generation";
import * as PayloadSigner from "../auth/PayloadSigner.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as Registry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { currentProviderOffers } from "./FeatureProviderCatalog.ts";
import * as FeatureProviderDispatches from "./FeatureProviderDispatches.ts";

export interface FeatureProviderClaim {
  readonly taskId: string;
  readonly commandId: string;
  readonly attempt: number;
  readonly pluginId: string;
  readonly domainId: string;
  readonly scope: {
    readonly environmentId: string;
    readonly projectId: ProjectId;
    readonly threadId: string;
  };
}

export interface FeatureProviderDispatch {
  readonly claim: FeatureProviderClaim;
  readonly modelSelection: ModelSelection;
  /** The revision the user consented to with this exact instance and model. */
  readonly revision: string | undefined;
  readonly prompt: string;
  readonly outputSchema: Schema.Codec<unknown, unknown>;
  /** Fails when the task claim or the plugin's admission changed since the call began. */
  readonly assertCurrent: () => Effect.Effect<void, FeatureGenerationError>;
  readonly isCurrent?: () => boolean;
  /** Run the task's evidence check only at the native transport, after discovery. */
  readonly beforeDispatch?: Effect.Effect<void, FeatureGenerationError>;
  /** T3's own reads of the task and its sources, repeated as the last step before sending. */
  readonly stillAllowed?: Effect.Effect<void, FeatureGenerationError>;
}

export type RetainDeliveryCheck = (
  matchesRoute: (settings: Settings) => boolean,
  check: Effect.Effect<void, FeatureGenerationError>,
  watch?: (withdraw: () => void) => Effect.Effect<void, never, Scope.Scope>,
) => Effect.Effect<void>;

export class FeatureProviders extends Context.Service<
  FeatureProviders,
  {
    readonly models: (
      projectId: ProjectId,
      retainCurrent?: (current: () => ReadonlyArray<FeatureProviderSelection>) => void,
    ) => Effect.Effect<ReadonlyArray<FeatureProviderSelection>, FeatureGenerationError>;
    readonly generate: (
      request: FeatureProviderDispatch,
      retainCheck?: RetainDeliveryCheck,
    ) => Effect.Effect<unknown, FeatureGenerationError | TextGenerationError>;
    readonly listDispatches: Effect.Success<typeof FeatureProviderDispatches.make>["listForTask"];
  }
>()("t3/textGeneration/FeatureProviders") {}

/** Binds a revision to a live instance object when its provider reports no account. */
const InstanceNonces = Context.Reference<WeakMap<ProviderInstance, string>>(
  "t3/textGeneration/FeatureProviders/InstanceNonces",
  { defaultValue: () => new WeakMap() },
);
const isProviderModel = Schema.is(FeatureProviderSelection.fields.model);
const encodeRevisionInput = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const accountIdentity = ({ auth }: ServerProvider) => [
  auth.type,
  auth.email,
  auth.profileId,
  auth.workspaceId,
  auth.endpoint,
  auth.subscriptionSharing,
];

const available = (snapshot: ServerProvider, instanceId: ProviderInstance["instanceId"]) =>
  snapshot.instanceId === instanceId &&
  snapshot.enabled &&
  snapshot.installed &&
  snapshot.auth.status !== "unauthenticated" &&
  snapshot.status !== "error" &&
  snapshot.status !== "disabled" &&
  isProviderAvailable(snapshot) &&
  isProviderTextGenerationCapable(snapshot);

export const savedRoute = (config: Settings, instanceId: ProviderInstance["instanceId"]) => {
  const entry = config.providerInstances[instanceId];
  // Cosmetic fields and the usage-reading answer do not change who pays or how requests route.
  return (
    entry && {
      ...entry,
      displayName: undefined,
      accentColor: undefined,
      usageAccess: undefined,
    }
  );
};

export const make = Effect.gen(function* () {
  const registry = yield* Registry.ProviderInstanceRegistry;
  const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const signer = yield* PayloadSigner.make("feature-provider-revision-key");
  const random = yield* SecureRandom.SecureRandom;
  const dispatches = yield* FeatureProviderDispatches.make;
  const liveInstanceNonces = yield* InstanceNonces;
  const unavailable = () => new FeatureGenerationError({ code: "unavailable", retryable: true });
  const unsupported = () => new FeatureGenerationError({ code: "unsupported", retryable: false });
  const stale = () => new FeatureGenerationError({ code: "stale", retryable: false });
  const readSettings = settings.getSettings.pipe(Effect.mapError(unavailable));

  // A restart can replace an instance without changing settings. A catalog replacement
  // stops new work even while existing chat sessions keep the old adapter alive.
  const whileLive = <A, E, R>(instance: ProviderInstance, work: Effect.Effect<A, E, R>) => {
    const { retired, superseded } = instance.orchestrationAdapter;
    if (!retired && !superseded) return work;
    const withdrawn = Effect.fail(stale());
    return Effect.raceAllFirst([
      work,
      ...(retired ? [Effect.andThen(retired, withdrawn)] : []),
      ...(superseded ? [Effect.andThen(superseded, withdrawn)] : []),
    ]);
  };

  const currentSettings = (fallback: Effect.Success<typeof readSettings>) =>
    Object.hasOwn(settings, "currentSettings") && settings.currentSettings
      ? settings.currentSettings()
      : fallback;

  const currentInstances = (snapshot: Effect.Success<typeof readSettings>) =>
    Object.hasOwn(registry, "currentInstances") ? registry.currentInstances?.(snapshot) : undefined;

  const liveInstanceNonce = Effect.fn("FeatureProviders.liveInstanceNonce")(function* (
    instance: ProviderInstance,
  ) {
    if (!liveInstanceNonces.has(instance)) {
      const created = yield* random.uuidV4().pipe(Effect.mapError(unavailable));
      if (!liveInstanceNonces.has(instance)) liveInstanceNonces.set(instance, created);
    }
    return liveInstanceNonces.get(instance)!;
  });

  const eligible = Effect.fn("FeatureProviders.eligible")(function* (
    instance: ProviderInstance,
    projectId: ProjectId,
    config: Effect.Success<typeof readSettings>,
    request?: { readonly model: string; readonly phase: "dispatch" | "delivery" },
  ) {
    const { instanceId } = instance;
    if (
      !instance.enabled ||
      !instance.textGeneration.generateFeature ||
      !resolveProjectProviderInstanceEnabled(config, projectId, instanceId)
    ) {
      if (request?.phase === "dispatch") return yield* unavailable();
      return [];
    }
    const snapshot = yield* instance.snapshot.getSnapshot;
    const { currentSnapshot } = instance.snapshot;
    if (!available(snapshot, instanceId)) {
      if (request?.phase === "dispatch") return yield* unavailable();
      return [];
    }
    if (
      request?.phase === "dispatch" &&
      !snapshot.models.some(({ slug }) => slug === request.model)
    ) {
      return yield* new FeatureGenerationError({ code: "model-not-listed", retryable: false });
    }
    const { auth } = snapshot;
    const entry = config.providerInstances[instanceId];
    const route = savedRoute(config, instanceId);
    const account = auth.email ?? auth.profileId;
    const saved = entry?.driver === instance.driverKind;
    const pinnedRoute = saved ? instance.textGeneration.featureGenerationRoute : undefined;
    const routes = instance.textGeneration.featureGenerationRoutes
      ? yield* instance.textGeneration.featureGenerationRoutes.pipe(Effect.mapError(unavailable))
      : undefined;
    // A saved, pinned route can identify its credentials even when the endpoint reports no account.
    // For unproven routes, an absent account still binds consent to this live instance.
    const identity = accountIdentity(snapshot);
    const binding = [
      "feature-provider-revision/v1",
      instanceId,
      instance.driverKind,
      route,
      ...identity,
      account === undefined && pinnedRoute === undefined && !(saved && routes)
        ? yield* liveInstanceNonce(instance)
        : null,
      ...(pinnedRoute === undefined ? [] : [Redacted.value(pinnedRoute)]),
    ];
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const supports = (provider: ServerProvider, model: ServerProvider["models"][number]) =>
      model.supportsTextGeneration !== false &&
      isProviderModel(model.slug) &&
      instance.textGeneration.supportsFeatureGeneration?.(model.slug, provider.auth) !== false &&
      routes?.has(model.slug) !== false;
    const models = (provider: ServerProvider) =>
      provider.models.filter(
        (model) =>
          supports(provider, model) &&
          (request === undefined || model.slug === request.model) &&
          // A paid answer can itself exhaust the usage window.
          (request?.phase === "delivery" || !exhaustedUsageWindow(provider, now, model.slug)),
      );
    const offered = models(snapshot);
    // A provider can publish a new account or model catalog on the same instance
    // while the task's final claim read is suspended.
    const matches = (live: ServerProvider) =>
      available(live, instanceId) && Equal.equals(identity, accountIdentity(live));
    return yield* Effect.forEach(offered, ({ slug }) => {
      const modelRoute = routes?.get(slug);
      const accepts = (live: ServerProvider) =>
        matches(live) && live.models.some((model) => model.slug === slug && supports(live, model));
      return encodeRevisionInput([
        ...binding,
        slug,
        ...(modelRoute === undefined ? [] : [Redacted.value(modelRoute)]),
      ]).pipe(
        Effect.flatMap(signer.sign),
        Effect.mapError(unavailable),
        Effect.map((revision) => ({
          choice: { instanceId, model: slug, revision } satisfies FeatureProviderSelection,
          route: modelRoute,
          accepts,
          current: (phase: "dispatch" | "delivery") => {
            if (!currentSnapshot) return true;
            const live = currentSnapshot();
            return (
              accepts(live) && (phase === "delivery" || !exhaustedUsageWindow(live, now, slug))
            );
          },
        })),
      );
    });
  });

  const choiceFor = Effect.fn("FeatureProviders.choiceFor")(function* (
    instance: ProviderInstance,
    projectId: ProjectId,
    model: string,
  ) {
    const config = yield* readSettings;
    if (currentInstances(config)?.includes(instance) === false) return yield* stale();
    const [selected] = yield* eligible(instance, projectId, config, { model, phase: "dispatch" });
    return selected && { ...selected, saved: savedRoute(config, instance.instanceId) };
  });

  const dispatch = Effect.fn("FeatureProviders.dispatch")(function* (
    instance: ProviderInstance,
    request: FeatureProviderDispatch,
    retainCheck?: RetainDeliveryCheck,
  ) {
    const { claim, modelSelection, revision, prompt, outputSchema, assertCurrent } = request;
    const { projectId } = claim.scope;
    const generateFeature = instance.textGeneration.generateFeature;
    if (!generateFeature) return yield* unavailable();
    const offered = yield* choiceFor(instance, projectId, modelSelection.model);
    if (!offered) return yield* unsupported();
    const { choice, route } = offered;
    if (choice.revision !== revision) {
      return yield* new FeatureGenerationError({ code: "provider-changed", retryable: false });
    }
    // Runs immediately before the paid call: the account, config, model and admission must
    // all still match the user's consent, on the same live instance.
    const preflight = Effect.gen(function* () {
      const current = yield* choiceFor(instance, projectId, modelSelection.model);
      if (current?.choice.revision !== revision) return yield* stale();
      yield* assertCurrent();
      if ((yield* registry.getInstance(modelSelection.instanceId)) !== instance)
        return yield* unavailable();
    });
    const matchesRoute = (config: Effect.Success<typeof readSettings>) =>
      resolveProjectProviderInstanceEnabled(config, projectId, choice.instanceId) &&
      Equal.equals(savedRoute(config, choice.instanceId), offered.saved) &&
      currentInstances(config)?.includes(instance) !== false;
    const watch = instance.snapshot.watchForWithdrawal;
    if (retainCheck)
      yield* retainCheck(
        (config) => matchesRoute(config) && offered.current("delivery"),
        Effect.gen(function* () {
          const config = yield* readSettings;
          if (!matchesRoute(config)) return yield* stale();
          const [current] = yield* whileLive(
            instance,
            eligible(instance, projectId, config, { model: choice.model, phase: "delivery" }),
          );
          if (
            current?.choice.revision !== revision ||
            (yield* registry.getInstance(choice.instanceId)) !== instance
          )
            return yield* stale();
        }),
        watch && ((withdraw) => watch(offered.accepts, withdraw)),
      );
    const cwd = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-feature-" })
      .pipe(Effect.mapError(unavailable));
    return yield* dispatches.run(claim, choice, preflight, (gate, isDispatchCurrent) =>
      generateFeature({
        cwd,
        isDispatchCurrent,
        modelSelection: { instanceId: choice.instanceId, model: choice.model },
        prompt,
        outputSchema,
        ...(route === undefined ? {} : { route }),
        beforeDispatch: gate(
          preflight.pipe(Effect.andThen(request.beforeDispatch ?? Effect.void)),
          // The account can change while the plugin reads storage or the ledger writes.
          (request.stillAllowed ?? Effect.void).pipe(Effect.andThen(preflight)),
          (config) =>
            !resolveProjectProviderInstanceEnabled(config, projectId, choice.instanceId) ||
            !Equal.equals(savedRoute(config, choice.instanceId), offered.saved)
              ? Effect.fail(stale())
              : registry
                  .getInstance(choice.instanceId)
                  .pipe(
                    Effect.flatMap((live) =>
                      live === instance ? Effect.void : Effect.fail(unavailable()),
                    ),
                  ),
          (config) =>
            request.isCurrent?.() !== false && matchesRoute(config) && offered.current("dispatch"),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new TextGenerationError({
                operation: "generateFeature",
                detail: "The provider or task admission changed before dispatch.",
                cause,
              }),
          ),
        ),
      }),
    );
  });

  return FeatureProviders.of({
    listDispatches: dispatches.listForTask,
    models: Effect.fn("FeatureProviders.models")(function* (
      projectId: ProjectId,
      retainCurrent?: (current: () => ReadonlyArray<FeatureProviderSelection>) => void,
    ) {
      const config = yield* readSettings;
      const instances = currentInstances(config) ?? (yield* registry.listInstances);
      const byInstance = yield* Effect.forEach(instances, (instance) =>
        whileLive(instance, eligible(instance, projectId, config)).pipe(
          // A retired instance or one with unreadable routes must not hide other choices.
          Effect.orElseSucceed(() => []),
          Effect.map((offers) =>
            offers.map(({ choice, current }) => ({
              instance,
              choice,
              modelIsCurrent: () => current("dispatch"),
            })),
          ),
        ),
      );
      const offered = byInstance.flat();
      const current = yield* readSettings;
      const live = currentInstances(current) ?? (yield* registry.listInstances);
      const currentOffers = () => {
        const snapshot = currentSettings(current);
        if (snapshot === undefined) return [];
        return currentProviderOffers(
          offered,
          currentInstances(snapshot) ?? live,
          ({ instance: { instanceId }, modelIsCurrent }) =>
            resolveProjectProviderInstanceEnabled(snapshot, projectId, instanceId) &&
            Equal.equals(savedRoute(config, instanceId), savedRoute(snapshot, instanceId)) &&
            modelIsCurrent(),
        ).map(({ choice }) => choice);
      };
      retainCurrent?.(currentOffers);
      return currentOffers();
    }),
    generate: Effect.fn("FeatureProviders.generate")(
      (request: FeatureProviderDispatch, retainCheck?: RetainDeliveryCheck) =>
        gate.execute(
          request.modelSelection.instanceId,
          Effect.gen(function* () {
            const { instanceId } = request.modelSelection;
            const instance = yield* registry.getInstance(instanceId);
            if (!instance || instance.instanceId !== instanceId) return yield* unavailable();
            const work = Effect.scoped(dispatch(instance, request, retainCheck));
            return yield* whileLive(instance, work);
          }),
        ),
    ),
  });
});

export const layer = Layer.effect(FeatureProviders, make).pipe(
  Layer.provide(Layer.merge(ProviderInstallationGate.layer, ServerSecretStore.layer)),
);
