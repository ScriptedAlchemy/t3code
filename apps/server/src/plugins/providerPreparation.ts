import {
  ProviderPreparationDeclaration,
  ProviderPreparationPatch,
  type ProviderPreparationImplementation,
} from "@t3tools/plugin-api/provider-preparation";
import type { ProviderPluginIdentity, ProviderPluginRelease } from "@t3tools/plugin-api/release";
import type {
  AnyProviderDriver,
  ProviderDriverCreateInput,
  ProviderWorkspaceSnapshot,
} from "@t3tools/provider-core/server/driver";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import { isProviderPreparationVariable } from "@t3tools/contracts/providerInstance";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  ProviderDriverKind,
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import { ProviderAdapterProtocolError } from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { formatModelSlugName } from "@t3tools/shared/model";
import { stableStringify } from "@t3tools/shared/relaySigning";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Predicate from "effect/Predicate";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type { PluginSettingsRuntime } from "./ProviderPluginSettings.ts";
import { providerSecretFieldsOf, SECRET_REDACTED } from "../settingsSecrets.ts";
import {
  availablePreparations,
  preparationEnvironmentName,
  providerPreparationSelection,
} from "./providerPreparationSelection.ts";

const Preparation = Schema.Struct({
  declaration: ProviderPreparationDeclaration,
  prepare: Schema.declare(Predicate.isFunction),
  settings: Schema.optionalKey(
    Schema.Struct({
      importNotice: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
      importRows: Schema.optionalKey(Schema.declare(Predicate.isFunction)),
      validate: Schema.optionalKey(Schema.declare(Predicate.isFunction)),
      test: Schema.optionalKey(Schema.declare(Predicate.isFunction)),
    }),
  ),
  listPresets: Schema.optionalKey(Schema.declare(Predicate.isFunction)),
});
const decodePreparations = Schema.decodeUnknownSync(Schema.Array(Preparation));
const equivalentDeclaration = Schema.toEquivalence(ProviderPreparationDeclaration);
const decodePatch = Schema.decodeUnknownEffect(ProviderPreparationPatch);
const decodeConfig = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Json));
const decodeRecord = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown));

export function validateProviderPreparations(input: unknown, release: ProviderPluginRelease): void {
  const implementations = decodePreparations(input === undefined ? [] : input, {
    onExcessProperty: "error",
  });
  const declarations = release.preparations ?? [];
  if (implementations.length !== declarations.length)
    throw new Error("A provider plugin exported a different preparation catalog.");
  if (declarations.filter((entry) => entry.settings).length > 1)
    throw new Error("Declare provider plugin settings once.");
  const seen = new Set<string>();
  const driverKinds = new Set<ProviderDriverKind>();
  for (const implementation of implementations) {
    const declaration = declarations.find(
      ({ localId }) => localId === implementation.declaration.localId,
    );
    if (
      declaration === undefined ||
      seen.has(declaration.localId) ||
      declaration.driverKinds.some((driver) => driverKinds.has(driver)) ||
      (declaration.settings === undefined && implementation.settings !== undefined) ||
      (declaration.settings === undefined &&
        (declaration.presets === true) !== (implementation.listPresets !== undefined)) ||
      !equivalentDeclaration(declaration, implementation.declaration)
    )
      throw new Error("A provider plugin exported an undeclared preparation.");
    seen.add(declaration.localId);
    for (const driver of declaration.driverKinds) driverKinds.add(driver);
  }
}

export interface ProviderPreparationBinding<R> extends ProviderPluginIdentity {
  readonly declaration: ProviderPreparationDeclaration;
  readonly settings?: PluginSettingsRuntime;
  readonly presets: ReadonlyArray<{ readonly id: string }>;
  readonly implementation: ProviderPreparationImplementation<R>;
}

export const preparationSource = Symbol("preparationSource");

interface PreparedInput {
  readonly input: ProviderDriverCreateInput<unknown>;
  readonly fingerprint: string;
  readonly source: ProviderInstanceConfig | undefined;
}

const sameSource = (a: ProviderInstanceConfig, b: ProviderInstanceConfig) =>
  a.driver === b.driver &&
  stableStringify([a.config, a.environment]) === stableStringify([b.config, b.environment]);

export interface PreparedProviderInputs {
  readonly pluginSettings?: ReadonlyMap<string, PluginSettingsRuntime>;
  readonly get: (
    driverKind: ProviderDriverKind,
    instanceId: ProviderInstanceId,
    source: ProviderInstanceConfig,
  ) => PreparedInput | undefined;
}

export function createPreparedProviderInputs(
  pluginSettings = new Map<string, PluginSettingsRuntime>(),
) {
  const live = new Map<ProviderInstanceId, PreparedInput>();
  return {
    pluginSettings,
    get: (
      driverKind: ProviderDriverKind,
      instanceId: ProviderInstanceId,
      source: ProviderInstanceConfig,
    ) => {
      const entry = live.get(instanceId);
      return entry?.source?.driver === driverKind && sameSource(entry.source, source)
        ? entry
        : undefined;
    },
    publish: (entry: PreparedInput) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          live.set(entry.input.instanceId, entry);
        }),
        () =>
          Effect.sync(() => {
            if (live.get(entry.input.instanceId) === entry) live.delete(entry.input.instanceId);
          }),
      ),
  };
}

// Only exact matches inherit picker order. Leave the endpoint IDs used for launch and continuation alone.
function orderPreparedModels(
  ids: ReadonlyArray<string>,
  catalog: ModelCatalog.ProviderCatalog | undefined,
): ReadonlyArray<string> {
  if (!catalog) return ids;
  const remaining = new Set(ids);
  const ordered: string[] = [];
  for (const status of ["current", "legacy"]) {
    for (const model of catalog.models) {
      if (model.status === status && remaining.delete(model.slug)) ordered.push(model.slug);
    }
  }
  return [...ordered, ...remaining];
}

export function withProviderPreparations<R, UsageR>(
  driver: AnyProviderDriver<R, UsageR>,
  bindings: ReadonlyArray<ProviderPreparationBinding<R>>,
  inputs: ReturnType<typeof createPreparedProviderInputs>,
): AnyProviderDriver<R | ModelCatalog.ModelCatalog, UsageR> {
  const available = new Map<string, ProviderPreparationBinding<R> | undefined>();
  const applicable = bindings.filter(({ declaration }) =>
    declaration.driverKinds.includes(driver.driverKind),
  );
  if (!applicable.length) return driver;
  const updateSelections = () => {
    available.clear();
    for (const binding of applicable) {
      for (const value of binding.declaration.presets
        ? binding.presets.map(({ id }) => `${binding.pluginId}#${id}`)
        : [binding.pluginId]) {
        available.set(value, available.has(value) ? undefined : binding);
      }
    }
  };
  updateSelections();
  for (const binding of applicable) binding.settings?.onChange.add(updateSelections);

  const preparations = { driverKind: driver.driverKind, [availablePreparations]: available };
  const secretFields = new Set(providerSecretFieldsOf(driver.configSchema));
  const decodeDriverConfig = Schema.decodeUnknownEffect(Schema.toType(driver.configSchema));
  const encodeDriverConfig = Schema.encodeEffect(driver.configSchema);
  return {
    ...driver,
    ...preparations,
    create: Effect.fn("ProviderPreparation.create")(function* (
      supplied: ProviderDriverCreateInput<unknown> & {
        readonly [preparationSource]?: ProviderInstanceConfig;
      },
    ) {
      const { [preparationSource]: source, ...input } = supplied;
      const platform = yield* HostProcess.Platform;
      const marker = providerPreparationSelection(
        preparations,
        { driver: driver.driverKind, config: input.config, environment: input.environment },
        platform,
      );
      if (marker.kind === "unselected") return yield* driver.create(input);
      const fail = (detail: string) =>
        new ProviderDriverError({
          driver: driver.driverKind,
          instanceId: input.instanceId,
          detail,
        });
      if (marker.kind === "blocked") return yield* fail(marker.reason);
      if (!input.enabled) return yield* fail("This provider preparation is disabled.");
      const { binding, environmentNames: declaredEnvironment } = marker;
      const { declaration, implementation } = binding;
      const environmentName = (name: string) => preparationEnvironmentName(name, platform);
      const environment = input.environment.filter(
        ({ name }) => !isProviderPreparationVariable(name),
      );
      const restrictError = (detail: string) =>
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.fail(fail(detail)),
        );
      const prepare = Effect.fn("ProviderPreparation.prepare")(function* (
        launchModels?: ReadonlyArray<string>,
      ) {
        if (declaredEnvironment.size !== declaration.environmentNames.length) {
          return yield* Effect.fail("Ambiguous preparation environment.");
        }
        const record = yield* decodeRecord(input.config);
        const visibleConfig = yield* decodeConfig(
          Object.fromEntries(
            Object.entries(record).filter(
              ([field, value]) =>
                value !== undefined &&
                declaration.configFields.includes(field) &&
                !secretFields.has(field),
            ),
          ),
        );
        const scope = yield* Effect.acquireRelease(Scope.make(), (child) =>
          Scope.close(child, Exit.void).pipe(Effect.ignoreCause),
        );
        const settings = yield* binding.settings?.resolve(marker.presetId) ?? Effect.undefined;
        const patch = yield* Effect.suspend(() =>
          implementation.prepare({
            ...(settings === undefined ? {} : { settings }),
            driverKind: driver.driverKind,
            ...(marker.presetId === undefined ? {} : { presetId: marker.presetId }),
            instanceId: input.instanceId,
            config: structuredClone(visibleConfig),
            environment: environment
              .filter(
                ({ name, value, valueRedacted, sensitive }) =>
                  !sensitive &&
                  !valueRedacted &&
                  value !== SECRET_REDACTED &&
                  declaredEnvironment.has(environmentName(name)),
              )
              .map(({ name, value }) => ({
                name: declaredEnvironment.get(environmentName(name))!,
                value,
              })),
          }),
        ).pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.mapError(() => "The connection could not be set up."),
          Effect.flatMap(decodePatch),
          Effect.timeout("10 seconds"),
        );
        const replacedNames = new Set(patch.environment.map(({ name }) => environmentName(name)));
        if (
          Object.keys(patch.config).some(
            (field) =>
              !declaration.configFields.includes(field) ||
              secretFields.has(field) ||
              ["enabled", "setupMode", "__proto__", "prototype", "constructor"].includes(field),
          ) ||
          patch.environment.some(
            ({ name }) =>
              isProviderPreparationVariable(name) ||
              !declaredEnvironment.has(environmentName(name)),
          ) ||
          replacedNames.size !== patch.environment.length
        )
          return yield* Effect.fail("Provider preparation exceeded its declared fields.");
        const config = yield* decodeDriverConfig({
          ...record,
          ...patch.config,
          ...(patch.catalog && Object.hasOwn(record, "customModels") ? { customModels: [] } : {}),
        });
        const effectiveEnvironment = [
          ...environment.filter(({ name }) => !replacedNames.has(environmentName(name))),
          ...patch.environment,
        ];
        const encodedConfig = yield* encodeDriverConfig(config);
        // Persisted continuation keys include the launch IDs. Compare the same launch on
        // refresh, allowing only its catalog contents to change.
        const catalogIdentity = patch.catalog && {
          endpoint: patch.catalog.endpoint,
          models: launchModels ?? patch.catalog.models,
        };
        const identity = stableStringify({
          pluginId: binding.pluginId,
          releaseId: binding.releaseId,
          localId: declaration.localId,
          selection: marker.value,
          continuationKey: patch.continuationKey,
          config: encodedConfig,
          environment: effectiveEnvironment,
          catalog: catalogIdentity,
        });
        const fingerprint = yield* Effect.promise(async () =>
          Hex.encode(
            new Uint8Array(
              await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity)),
            ),
          ),
        );
        return {
          config,
          environment: effectiveEnvironment,
          fingerprint,
          catalog: patch.catalog,
        };
      });
      const preparationError = (fallback: string) => {
        const choice = marker.presetId && binding.settings?.testableChoice(marker.presetId);
        return restrictError(
          choice
            ? `Could not use “${choice.label}”. Test this connection in Settings → Plugins.`
            : fallback,
        );
      };
      const prepared = yield* prepare().pipe(
        preparationError(
          "The connection could not be set up. Refresh to try again or choose another connection.",
        ),
      );
      const { catalog, fingerprint } = prepared;
      let modelIds = catalog && new Set(catalog.models);
      const exactModels = modelIds && [...modelIds];
      const driverInput = {
        ...input,
        config: prepared.config,
        environment: prepared.environment,
        ...(exactModels === undefined ? {} : { preparedModelIds: exactModels }),
      };
      const instance = yield* driver
        .create(driverInput)
        .pipe(
          restrictError(
            "Could not start the prepared provider. Check the account's launch settings and refresh.",
          ),
        );
      yield* inputs.publish({ input: driverInput, fingerprint, source });
      const continuationKey = `${instance.continuationIdentity.continuationKey}:preparation:${fingerprint}`;
      let displayNames = new Map(catalog?.displayNames);
      const services = yield* Effect.context<R>();
      const serial = yield* Semaphore.make(1);
      const refreshModels = Effect.fn("ProviderPreparation.refreshModels")(function* () {
        const next = yield* prepare(catalog?.models).pipe(
          Effect.scoped,
          Effect.provideContext(services),
          preparationError("Could not refresh this connection's models. Refresh to try again."),
        );
        if (!exactModels || !next.catalog || next.fingerprint !== fingerprint) {
          return yield* fail(
            "The provider preparation changed. Check the account's launch settings.",
          );
        }
        yield* instance.refreshModels?.() ?? Effect.void;
        // Drivers retain the original array for text generation. Publish IDs and labels together.
        modelIds = new Set(next.catalog.models);
        exactModels.splice(0, exactModels.length, ...modelIds);
        displayNames = new Map(next.catalog.displayNames);
      }, serial.withPermits(1));
      const modelCatalog = yield* ModelCatalog.ModelCatalog;
      const pickerIds =
        exactModels === undefined
          ? Effect.undefined
          : modelCatalog
              .current(driver.driverKind)
              .pipe(Effect.map((native) => orderPreparedModels(exactModels, native)));
      const projectModels = (
        ids: ReadonlyArray<string>,
        snapshot: ServerProvider,
        workspaceModels?: ReadonlyArray<ServerProviderModel>,
      ): ReadonlyArray<ServerProviderModel> => {
        const byId = new Map(
          [...snapshot.models, ...(workspaceModels ?? [])].map((model) => [model.slug, model]),
        );
        return ids.map((slug) => {
          const model = byId.get(slug);
          const name = displayNames.get(slug) ?? model?.name;
          return {
            slug,
            name: name && name !== slug ? name : formatModelSlugName(slug),
            isCustom: false,
            capabilities: model?.capabilities ?? null,
            ...(model?.supportsTextGeneration === undefined
              ? {}
              : { supportsTextGeneration: model.supportsTextGeneration }),
            ...(model?.supportsAudioInput === undefined
              ? {}
              : { supportsAudioInput: model.supportsAudioInput }),
          };
        });
      };
      const restamp = <S extends ProviderWorkspaceSnapshot>(snapshot: S) =>
        Effect.map(pickerIds, (ids): S => {
          const models = ids === undefined ? snapshot.models : projectModels(ids, snapshot);
          return {
            ...snapshot,
            models,
            ...(ids === undefined || snapshot.workspaceModels === undefined
              ? {}
              : { workspaceModels: projectModels(ids, snapshot, snapshot.workspaceModels) }),
            ...(catalog === undefined
              ? {}
              : {
                  preparationCatalog: {
                    selection: marker.value,
                    endpoint: catalog.endpoint,
                    modelCount: models.length,
                  },
                  updateRequiredModels: [],
                }),
            continuation: { groupKey: continuationKey },
          };
        });
      const { orchestrationAdapter } = instance;
      const openSession: typeof orchestrationAdapter.openSession = (request) =>
        (binding.settings?.hold(driverInput.instanceId) ?? Effect.void).pipe(
          Effect.andThen(orchestrationAdapter.openSession(request)),
        );
      const guard =
        <I extends { readonly modelSelection?: ModelSelection }, A, E, R>(
          run: (input: I) => Effect.Effect<A, E, R>,
        ) =>
        (input: I) =>
          Effect.suspend<A, E | ProviderAdapterProtocolError, R>(() =>
            input.modelSelection === undefined || modelIds?.has(input.modelSelection.model)
              ? run(input)
              : Effect.fail(
                  new ProviderAdapterProtocolError({
                    driver: driver.driverKind,
                    detail: "Choose a model from the prepared provider catalog",
                  }),
                ),
          );
      const { snapshot, snapshotForCwd } = instance;
      return {
        ...instance,
        ...(exactModels === undefined
          ? { orchestrationAdapter: { ...orchestrationAdapter, openSession } }
          : {
              refreshModels,
              orchestrationAdapter: {
                ...orchestrationAdapter,
                openSession: (input) =>
                  guard(openSession)(input).pipe(
                    Effect.map((runtime) => ({
                      ...runtime,
                      ensureThread: guard(runtime.ensureThread),
                      resumeThread: guard(runtime.resumeThread),
                      startTurn: guard(runtime.startTurn),
                      forkThread: guard(runtime.forkThread),
                      steerTurn: guard(runtime.steerTurn),
                      ...(runtime.resumeTurn ? { resumeTurn: guard(runtime.resumeTurn) } : {}),
                      ...(runtime.compactThread
                        ? { compactThread: guard(runtime.compactThread) }
                        : {}),
                      ...(runtime.applyModelSelection
                        ? { applyModelSelection: guard(runtime.applyModelSelection) }
                        : {}),
                      ...(runtime.prepareCompaction
                        ? { prepareCompaction: guard(runtime.prepareCompaction) }
                        : {}),
                      ...(runtime.applyPreparedCompaction
                        ? { applyPreparedCompaction: guard(runtime.applyPreparedCompaction) }
                        : {}),
                    })),
                  ),
              },
            }),
        continuationIdentity: { ...instance.continuationIdentity, continuationKey },
        snapshot: {
          ...snapshot,
          getSnapshot: Effect.suspend(() => snapshot.getSnapshot).pipe(Effect.flatMap(restamp)),
          refresh: Effect.suspend(() => snapshot.refresh).pipe(Effect.flatMap(restamp)),
          streamChanges: Stream.suspend(() => snapshot.streamChanges).pipe(
            Stream.mapEffect(restamp),
          ),
        },
        ...(snapshotForCwd === undefined
          ? {}
          : {
              snapshotForCwd: (cwd: string) => snapshotForCwd(cwd).pipe(Effect.flatMap(restamp)),
            }),
      };
    }),
  };
}
