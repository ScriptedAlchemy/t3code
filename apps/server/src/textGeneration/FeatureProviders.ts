import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type ProjectId,
  type TextGenerationError,
} from "@t3tools/contracts";
import {
  FeatureGenerationError,
  type FeatureProviderSelection,
} from "@t3tools/plugin-api/feature-generation";
import type { FeatureTaskClaim } from "@t3tools/plugin-api/feature-domain";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as PayloadSigner from "../auth/PayloadSigner.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as Registry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as FeatureProviderDispatches from "./FeatureProviderDispatches.ts";

interface Dispatch {
  readonly claim: FeatureTaskClaim;
  readonly modelSelection: ModelSelection;
  readonly revision: string | undefined;
  readonly prompt: string;
  readonly outputSchema: Schema.Codec<unknown, unknown>;
  readonly assertCurrent: () => Effect.Effect<void, FeatureGenerationError>;
}

export class FeatureProviders extends Context.Service<
  FeatureProviders,
  {
    readonly models: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<FeatureProviderSelection>, FeatureGenerationError>;
    readonly generate: (
      request: Dispatch,
    ) => Effect.Effect<unknown, FeatureGenerationError | TextGenerationError>;
    readonly listDispatches: Effect.Success<typeof FeatureProviderDispatches.make>["listForTask"];
  }
>()("t3/textGeneration/FeatureProviders") {}

const InstanceNonces = Context.Reference<WeakMap<ProviderInstance, string>>(
  "t3/textGeneration/FeatureProviders/InstanceNonces",
  { defaultValue: () => new WeakMap() },
);
const encodeRevisionInput = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const make = Effect.gen(function* () {
  const registry = yield* Registry.ProviderInstanceRegistry;
  const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const signer = yield* PayloadSigner.make("feature-provider-revision-key");
  const random = yield* SecureRandom.SecureRandom;
  const dispatches = yield* FeatureProviderDispatches.make;
  const unavailable = () => new FeatureGenerationError({ code: "unavailable", retryable: true });
  const readSettings = settings.getSettings.pipe(Effect.mapError(unavailable));
  const liveInstanceNonces = yield* InstanceNonces;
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
  ) {
    const { instanceId } = instance;
    if (
      !instance.enabled ||
      !instance.textGeneration.generateFeature ||
      !resolveProjectProviderInstanceEnabled(config, projectId, instanceId)
    )
      return [];
    const snapshot = yield* instance.snapshot.getSnapshot;
    if (
      snapshot.instanceId !== instanceId ||
      !snapshot.enabled ||
      !snapshot.installed ||
      snapshot.auth.status === "unauthenticated" ||
      snapshot.status === "error" ||
      snapshot.status === "disabled" ||
      !isProviderAvailable(snapshot) ||
      !isProviderTextGenerationCapable(snapshot)
    )
      return [];
    const { auth } = snapshot;
    const entry = config.providerInstances[instanceId];
    const billingRoute = entry && {
      ...entry,
      displayName: undefined,
      accentColor: undefined,
      usageAccess: undefined,
    };
    // A workspace can be shared by multiple accounts. Only an account identity
    // can keep the same consent revision across instance replacement or restart.
    const reportedAccount = auth.email ?? auth.profileId;
    const revision = yield* encodeRevisionInput([
      instanceId,
      instance.driverKind,
      billingRoute,
      auth.type,
      auth.email,
      auth.profileId,
      auth.workspaceId,
      auth.endpoint,
      auth.subscriptionSharing,
      reportedAccount === undefined ? yield* liveInstanceNonce(instance) : null,
    ]).pipe(Effect.flatMap(signer.sign), Effect.mapError(unavailable));
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    return snapshot.models.flatMap(({ slug, supportsTextGeneration }) =>
      supportsTextGeneration === false || exhaustedUsageWindow(snapshot, now, slug)
        ? []
        : [{ instanceId, model: slug, revision }],
    );
  });
  return FeatureProviders.of({
    listDispatches: dispatches.listForTask,
    models: Effect.fn("FeatureProviders.models")(function* (projectId) {
      const config = yield* readSettings;
      const instances = yield* registry.listInstances;
      return (yield* Effect.forEach(instances, (instance) =>
        eligible(instance, projectId, config),
      )).flat();
    }),
    generate: Effect.fn("FeatureProviders.generate")((request: Dispatch) =>
      gate.execute(
        request.modelSelection.instanceId,
        Effect.scoped(
          Effect.gen(function* () {
            const { claim, modelSelection, revision, prompt, outputSchema, assertCurrent } =
              request;
            const { projectId } = claim.scope;
            const instance = yield* registry.getInstance(modelSelection.instanceId);
            const listed = (choices: ReadonlyArray<FeatureProviderSelection>) =>
              choices.find(({ model }) => model === modelSelection.model);
            const unsupported = () =>
              new FeatureGenerationError({ code: "unsupported", retryable: false });
            if (
              !instance ||
              instance.instanceId !== modelSelection.instanceId ||
              !instance.textGeneration.generateFeature
            )
              return yield* unsupported();
            const choice = listed(yield* eligible(instance, projectId, yield* readSettings));
            if (!choice) return yield* unsupported();
            const stale = () => new FeatureGenerationError({ code: "stale", retryable: false });
            if (choice.revision !== revision) return yield* stale();
            const cwd = yield* fs
              .makeTempDirectoryScoped({ prefix: "t3-feature-" })
              .pipe(Effect.mapError(unavailable));
            const generate = instance.textGeneration.generateFeature;
            const preflight = Effect.gen(function* () {
              if (
                listed(yield* eligible(instance, projectId, yield* readSettings))?.revision !==
                revision
              )
                return yield* stale();
              yield* assertCurrent();
              if ((yield* registry.getInstance(modelSelection.instanceId)) !== instance)
                return yield* unavailable();
            });
            return yield* dispatches.run(
              claim,
              choice,
              preflight,
              Effect.suspend(() => generate({ cwd, modelSelection, prompt, outputSchema })),
            );
          }),
        ),
      ),
    ),
  });
});

export const layer = Layer.effect(FeatureProviders, make).pipe(
  Layer.provide(Layer.merge(ProviderInstallationGate.layer, ServerSecretStore.layer)),
);
