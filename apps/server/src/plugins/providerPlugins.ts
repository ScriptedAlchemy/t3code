import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { ProviderPreparationPresets, type ServerProviderPlugin } from "@t3tools/contracts/server";
import { UsageProviderKind } from "@t3tools/contracts/usage";
import {
  decodeProviderPluginSelection,
  planProviderOwnership,
  validateProviderPluginIdentity,
  validateProviderReleaseCompatibility,
  type ProviderOwnership,
  type ProviderPluginRelease,
  type ProviderPluginSelection,
} from "@t3tools/plugin-api/release";
import type { ServerProviderPlugin as ServerProviderContribution } from "@t3tools/plugin-api/server";
import type {
  UsageLimitSourceImplementation,
  UsageLimitSourceKind,
} from "@t3tools/plugin-api/usage-limit-source";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";
import type { AnyProviderDriver } from "@t3tools/provider-core/server/driver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { providerSecretFieldsOf, rememberProviderSecretFields } from "../settingsSecrets.ts";
import {
  BUILT_IN_DRIVERS,
  BUILT_IN_USAGE_DRIVERS,
  type BuiltInDriversEnv,
  type BuiltInUsageReadersEnv,
} from "../provider/builtInDrivers.ts";
import { loadNodePluginArtifact, validateNodePluginArtifact } from "./nodeArtifact.ts";
import * as ProviderPluginSettings from "./ProviderPluginSettings.ts";
import { ProviderPluginError } from "./ProviderPluginError.ts";
import {
  createPreparedProviderInputs,
  validateProviderPreparations,
  withProviderPreparations,
  type ProviderPreparationBinding,
} from "./providerPreparation.ts";

const Callable = Schema.declare(Predicate.isFunction);
const Driver = Schema.Struct({
  driverKind: ProviderDriverKind,
  metadata: Schema.Struct({
    displayName: Schema.NonEmptyString,
    snapshotOmitsDisplayName: Schema.optionalKey(Schema.Boolean),
    supportsMultipleInstances: Schema.optionalKey(Schema.Boolean),
    hasDefaultInstance: Schema.optionalKey(Schema.Boolean),
  }),
  configSchema: Schema.declare<Schema.Top>(Schema.isSchema),
  defaultConfig: Callable,
  create: Callable,
  usage: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("transcripts"),
        provider: UsageProviderKind,
        directories: Callable,
        format: Schema.Struct({
          selectFields: Schema.Record(Schema.String, Schema.Unknown),
          usageMarkers: Schema.NonEmptyArray(Schema.String),
          parseLine: Callable,
          parseProjected: Callable,
        }),
      }),
      Schema.Struct({
        kind: Schema.Literal("scan"),
        provider: UsageProviderKind,
        scan: Callable,
      }),
    ]),
  ),
});
const decodeDriver = Schema.decodeUnknownSync(Driver);
const decodeUsageSources = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ kind: Schema.Literal("cliproxy"), make: Callable })),
);

/** A selected plugin owns its usage source kinds; `implementation` is absent while it cannot load. */
export interface UsageLimitSourceClaim {
  readonly pluginId: string;
  readonly implementation?: UsageLimitSourceImplementation;
  /** Why it waits for the user, so its hubs say so. */
  readonly heldReason?: string;
}
const decodePresets = Schema.decodeUnknownEffect(ProviderPreparationPresets);

type ProviderRemoteLoader = (release: ProviderPluginRelease) => Promise<unknown>;

const loadRemote: ProviderRemoteLoader = async (release) => {
  const { providerNodeShares } = await import("./providerShares.ts");
  return loadNodePluginArtifact(
    { pluginId: release.pluginId, releaseId: release.releaseId, artifact: release.artifacts.node },
    providerNodeShares,
  );
};

/** How installed provider code is imported. */
export const ProviderCodeLoader = Context.Reference<ProviderRemoteLoader>(
  "t3/plugins/ProviderCodeLoader",
  { defaultValue: () => loadRemote },
);

const loadRelease = Effect.fn("ProviderPlugins.loadRelease")(function* (
  release: ProviderPluginRelease,
  loader: ProviderRemoteLoader,
) {
  yield* Effect.try({
    try: () => {
      validateProviderReleaseCompatibility(release, providerHostCompatibility);
      validateNodePluginArtifact(release.artifacts.node);
    },
    catch: (cause) => new ProviderPluginError({ stage: "compatibility", cause }),
  });
  const remote = yield* Effect.tryPromise({
    try: () => loader(release),
    catch: (cause) => new ProviderPluginError({ stage: "load", cause }),
  });
  const contribution = yield* Effect.try({
    try: () => {
      validateProviderPluginIdentity(remote, release, "node");
      const { providerPlugin } = remote as {
        providerPlugin: ServerProviderContribution<BuiltInDriversEnv, BuiltInUsageReadersEnv>;
      };
      for (const { driver } of providerPlugin.providers) decodeDriver(driver);
      validateProviderPreparations(providerPlugin.preparations, release);
      const usageKinds = decodeUsageSources(providerPlugin.usageLimitSources ?? []).map(
        ({ kind }) => kind,
      );
      if (usageKinds.join() !== (release.usageLimitSources ?? []).join()) {
        throw new Error("The exported usage limit sources differ from the release.");
      }
      return providerPlugin;
    },
    catch: (cause) => new ProviderPluginError({ stage: "exports", cause }),
  });
  for (const { localId, driver } of contribution.providers) {
    const declaration = release.providers.find((provider) => provider.localId === localId)!;
    if (declaration.usageOrder !== undefined && driver.usage === undefined) {
      return yield* new ProviderPluginError({
        stage: "exports",
        cause: new Error("The selected usage reader is missing."),
      });
    }
    yield* Effect.try({
      try: () => {
        // oxlint-disable-next-line t3code/no-inline-schema-compile -- Each independently loaded driver codec is compiled once before catalog publication.
        return Schema.decodeEffect(driver.configSchema)(driver.defaultConfig());
      },
      catch: (cause) => new ProviderPluginError({ stage: "exports", cause }),
    }).pipe(
      Effect.flatten,
      Effect.mapError((cause) => new ProviderPluginError({ stage: "exports", cause })),
    );
  }
  return contribution;
}, Effect.timeout("10 seconds"));

export const loadProviderPlugins = Effect.fn("ProviderPlugins.loadProviderPlugins")(function* (
  input: ProviderPluginSelection,
  injected?: ProviderRemoteLoader,
  retainedOwners: ReadonlyArray<ProviderOwnership> = [],
  source?: {
    readonly stateDir: string;
    readonly fs: FileSystem.FileSystem;
    readonly path: Path.Path;
  },
  /** Plugins that wait for the user's agreement. None of their code may load. */
  held: ReadonlyMap<string, string> = new Map(),
) {
  const loader = injected ?? (yield* ProviderCodeLoader);
  const { selection, owners } = yield* Effect.try({
    try: () => {
      const selection = decodeProviderPluginSelection(input);
      const owners = planProviderOwnership(
        selection,
        retainedOwners,
        BUILT_IN_DRIVERS.map((driver) => driver.driverKind),
      );
      return { selection, owners };
    },
    catch: (cause) => new ProviderPluginError({ stage: "selection", cause }),
  });
  const drivers = new Map(
    BUILT_IN_DRIVERS.map((driver, order) => [driver.driverKind, { driver, order }]),
  );
  const usageDrivers = new Map(
    BUILT_IN_USAGE_DRIVERS.map((driver, order) => [driver.driverKind, { driver, order }]),
  );
  const providerPlugins: Array<ServerProviderPlugin> = [];
  const preparations: Array<ProviderPreparationBinding<BuiltInDriversEnv>> = [];
  const pluginSettings = new Map<string, ProviderPluginSettings.PluginSettingsRuntime>();
  const secretFields = new Map<string, ReadonlyArray<string>>();
  const usageLimitSources = new Map<UsageLimitSourceKind, UsageLimitSourceClaim>();

  for (const { enabled, release } of selection.plugins) {
    const driverKinds = release.providers.map(({ driverKind }) => driverKind);
    const heldReason = held.get(release.pluginId);
    const waits = heldReason !== undefined;
    // Selection owns the slot even when disabled, incompatible or unavailable. A plugin that waits
    // owns nothing yet, so a built-in driver keeps serving its accounts.
    for (const provider of waits ? [] : release.providers) {
      drivers.delete(provider.driverKind);
      usageDrivers.delete(provider.driverKind);
    }
    const contribution =
      enabled && !waits
        ? yield* loadRelease(release, loader).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Selected provider plugin is unavailable", {
                pluginId: release.pluginId,
                stage: error._tag === "ProviderPluginError" ? error.stage : "timeout",
              }).pipe(Effect.as(undefined)),
            ),
          )
        : undefined;
    if (contribution !== undefined) {
      for (const { localId, driver } of contribution.providers) {
        const declaration = release.providers.find((provider) => provider.localId === localId)!;
        const fields = providerSecretFieldsOf(driver.configSchema);
        rememberProviderSecretFields(driver.driverKind, fields);
        secretFields.set(driver.driverKind, fields);
        drivers.set(driver.driverKind, { driver, order: declaration.driverOrder });
        if (declaration.usageOrder !== undefined) {
          usageDrivers.set(driver.driverKind, { driver, order: declaration.usageOrder });
        }
      }
      yield* Effect.logInfo("Loaded provider plugin", {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        driverKinds,
      });
    }
    // A claim holds while disabled, unavailable or waiting, so no reader takes its place. Unlike a
    // driver, the bundled reader has no account row to show that it stood in.
    for (const kind of release.usageLimitSources ?? []) {
      const implementation = contribution?.usageLimitSources?.find((item) => item.kind === kind);
      usageLimitSources.set(kind, {
        pluginId: release.pluginId,
        ...(implementation ? { implementation } : {}),
        ...(waits ? { heldReason } : {}),
      });
    }
    const preparationPresets: NonNullable<ServerProviderPlugin["preparationPresets"]>[number][] =
      [];
    for (const implementation of contribution?.preparations ?? []) {
      const { declaration, listPresets } = implementation;
      const settings =
        declaration.settings && source
          ? yield* ProviderPluginSettings.make(
              release.pluginId,
              declaration.settings,
              implementation.settings,
              source.stateDir,
            ).pipe(
              Effect.provideService(FileSystem.FileSystem, source.fs),
              Effect.provideService(Path.Path, source.path),
              Effect.timeout("5 seconds"),
              Effect.catchCause((cause) =>
                Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.undefined,
              ),
            )
          : undefined;
      if (settings) pluginSettings.set(release.pluginId, settings);
      const choices = declaration.settings
        ? (settings?.choices ?? [])
        : listPresets && source
          ? yield* Effect.suspend(() => listPresets({ stateDir: source.stateDir })).pipe(
              Effect.provideService(FileSystem.FileSystem, source.fs),
              Effect.provideService(Path.Path, source.path),
              Effect.flatMap(decodePresets),
              Effect.map((rows) =>
                new Set(rows.map(({ id }) => id)).size === rows.length ? rows : [],
              ),
              Effect.timeout("1 second"),
              Effect.catchCause((cause) =>
                Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed([]),
              ),
            )
          : [];
      if (declaration.presets) {
        preparationPresets.push({ driverKinds: declaration.driverKinds, choices });
      }
      if (!declaration.settings || settings)
        preparations.push({
          ...release,
          declaration,
          presets: choices,
          implementation,
          ...(settings ? { settings } : {}),
        });
    }
    providerPlugins.push({
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      driverKinds: waits ? driverKinds.filter((kind) => !drivers.has(kind)) : driverKinds,
      available: contribution !== undefined,
      ...(waits ? { heldReason } : {}),
      ...(preparationPresets.length ? { preparationPresets } : {}),
    });
  }
  const ordered = <R, UsageR>(
    catalog: ReadonlyMap<
      ProviderDriverKind,
      { readonly driver: AnyProviderDriver<R, UsageR>; readonly order: number }
    >,
  ) =>
    Array.from(catalog.values())
      .sort(
        (a, b) =>
          a.order - b.order ||
          (a.driver.driverKind < b.driver.driverKind
            ? -1
            : a.driver.driverKind > b.driver.driverKind
              ? 1
              : 0),
      )
      .map(({ driver }) => driver);
  const preparedInputs = createPreparedProviderInputs(pluginSettings);
  return {
    drivers: ordered(drivers).map((driver) =>
      withProviderPreparations(driver, preparations, preparedInputs),
    ),
    preparedInputs,
    usageDrivers: ordered(usageDrivers),
    usageLimitSources,
    providerPlugins: Object.freeze(providerPlugins),
    // Owners carry what the loaded artifact declared, so the ledger outlives the artifact.
    owners: owners.map((owner) => {
      const fields = secretFields.get(owner.driverKind);
      return fields === undefined ? owner : Object.freeze({ ...owner, secretFields: fields });
    }),
  };
});
