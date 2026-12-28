import { SecretProviderDescriptor } from "@t3tools/contracts/secretProvider";
import { SecretProviderKind } from "@t3tools/contracts/settings";
import { readVaultInstallation } from "@t3tools/plugin-api/installation";
import {
  decodeSecretProviderPluginSelection,
  planSecretProviderOwnership,
  SecretProviderOwnership,
  SecretProviderPluginRelease,
} from "@t3tools/plugin-api/secret-provider-release";
import { validateSecretProviderCompatibility } from "@t3tools/plugin-api/secret-provider-sharing";
import type { ServerSecretProviderPlugin } from "@t3tools/plugin-api/secret-provider-server";
import type {
  SecretProviderDriver,
  SecretProviderDriverServices,
} from "@t3tools/secret-provider-core/server/driver";
import { makeSecretProviderDefinitionRegistry } from "@t3tools/secret-provider-core/shared/definition";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";

import * as ServerConfig from "../config.ts";
import { serveInstalledNode } from "../plugins/installedNodeArtifacts.ts";
import { loadNodePluginArtifact, validateNodePluginArtifact } from "../plugins/nodeArtifact.ts";
import { reservePluginOwnership } from "../plugins/pluginOwnership.ts";
import { builtInSecretProviderDefinitions } from "@t3tools/secret-provider-definitions/registry";
import { BUILT_IN_SECRET_PROVIDER_DRIVER_LIST } from "./secretProviderDefinitions.ts";

export const SECRET_PROVIDER_OWNERS_FILE = "secret-provider-plugin-owners.json";

export class SecretProviderPluginError extends Schema.TaggedError<SecretProviderPluginError>()(
  "SecretProviderPluginError",
  {
    stage: Schema.Literals(["selection", "ownership", "compatibility", "load", "exports"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Secret provider plugin initialization failed during ${this.stage}.`;
  }
}

const builtInDescriptors = BUILT_IN_SECRET_PROVIDER_DRIVER_LIST.map(({ definition }) => ({
  kind: definition.kind,
  label: definition.label,
  referencePlaceholder: definition.referencePlaceholder,
  invalidReferenceMessage: definition.invalidReferenceMessage,
  configFields: definition.configFields ?? [],
  available: true,
}));
const builtInDrivers = new Map<SecretProviderKind, SecretProviderDriver>(
  BUILT_IN_SECRET_PROVIDER_DRIVER_LIST.map((driver) => [driver.kind, driver]),
);

export class SecretProviderCatalog extends Context.Reference<{
  readonly drivers: ReadonlyArray<SecretProviderDriver>;
  readonly definitions: ReturnType<typeof makeSecretProviderDefinitionRegistry>;
  readonly descriptors: ReadonlyArray<SecretProviderDescriptor>;
  readonly isAvailable: (kind: SecretProviderKind) => boolean;
}>("t3/secrets/SecretProviderCatalog", {
  defaultValue: () => ({
    drivers: BUILT_IN_SECRET_PROVIDER_DRIVER_LIST,
    definitions: builtInSecretProviderDefinitions,
    descriptors: builtInDescriptors,
    isAvailable: (kind) =>
      BUILT_IN_SECRET_PROVIDER_DRIVER_LIST.some((driver) => driver.kind === kind),
  }),
}) {}

const Module = Schema.Struct({
  secretProviderPlugin: Schema.Struct({
    pluginId: SecretProviderPluginRelease.fields.pluginId,
    releaseId: SecretProviderPluginRelease.fields.releaseId,
    hostApiVersion: SecretProviderPluginRelease.fields.hostApiVersion,
    target: Schema.Literal("node"),
    providers: Schema.Array(
      Schema.Struct({
        localId: SecretProviderOwnership.fields.localId,
        kind: SecretProviderKind,
        driver: Schema.Unknown,
      }),
    ),
  }),
});
const Driver = Schema.Struct({
  kind: SecretProviderKind,
  definition: Schema.Struct({
    kind: SecretProviderKind,
    label: Schema.String,
    configSchema: Schema.declare<Schema.Top>(Schema.isSchema),
    configFields: Schema.optionalKey(SecretProviderDescriptor.fields.configFields),
    isReference: Schema.declare(Predicate.isFunction),
    referencePlaceholder: Schema.String,
    invalidReferenceMessage: Schema.String,
  }),
  read: Schema.declare(Predicate.isFunction),
});
const decodeModule = Schema.decodeUnknownSync(Module);
const decodeDriver = Schema.decodeUnknownSync(Driver);
const ReadResult = Schema.Array(
  Schema.Union([Schema.String.check(Schema.isMaxLength(1024 * 1024)), Schema.Undefined]),
);
const decodeReadResult = Schema.decodeUnknownOption(ReadResult);
const decodeBuiltInReadResult = Schema.decodeUnknownOption(
  Schema.Array(Schema.Union([Schema.String, Schema.Undefined])),
);
const OwnersJson = Schema.fromJsonString(Schema.Array(SecretProviderOwnership));
const decodeOwners = Schema.decodeEffect(OwnersJson);
const encodeOwners = Schema.encodeEffect(OwnersJson);
const decodeSelectionJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const sameConfigFields = (
  left: SecretProviderDescriptor["configFields"],
  right: SecretProviderDescriptor["configFields"],
) =>
  left.length === right.length &&
  left.every((field, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      field.key === other.key &&
      field.label === other.label &&
      field.description === other.description &&
      field.placeholder === other.placeholder &&
      field.required === other.required &&
      field.maxLength === other.maxLength
    );
  });

export type SecretProviderRemoteLoader = (release: SecretProviderPluginRelease) => Promise<unknown>;

const loadRemote: SecretProviderRemoteLoader = async (release) => {
  const { secretProviderNodeShares } = await import("../plugins/secretProviderShares.ts");
  return loadNodePluginArtifact(
    {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      artifact: release.artifacts.node,
    },
    secretProviderNodeShares,
  );
};

const loadRelease = Effect.fn("SecretProviderCatalog.loadRelease")(function* (
  release: SecretProviderPluginRelease,
  loader: SecretProviderRemoteLoader,
) {
  yield* Effect.try({
    try: () => {
      validateSecretProviderCompatibility(release);
      validateNodePluginArtifact(release.artifacts.node);
    },
    catch: (cause) => new SecretProviderPluginError({ stage: "compatibility", cause }),
  });
  const remote = yield* Effect.tryPromise({
    try: () => loader(release),
    catch: (cause) => new SecretProviderPluginError({ stage: "load", cause }),
  });
  return yield* Effect.try({
    try: () => {
      const { secretProviderPlugin } = decodeModule(remote);
      if (
        secretProviderPlugin.pluginId !== release.pluginId ||
        secretProviderPlugin.releaseId !== release.releaseId ||
        secretProviderPlugin.hostApiVersion !== release.hostApiVersion ||
        secretProviderPlugin.providers.length !== release.providers.length
      )
        throw new Error("The secret provider module exported a different release.");
      const seen = new Set<string>();
      for (const { localId, kind, driver: raw } of secretProviderPlugin.providers) {
        const declaration = release.providers.find((provider) => provider.localId === localId);
        if (declaration === undefined || seen.has(localId) || declaration.kind !== kind)
          throw new Error("The secret provider module exported a different catalog.");
        seen.add(localId);
        const driver = decodeDriver(raw);
        const { definition } = driver;
        if (
          driver.kind !== kind ||
          definition.kind !== kind ||
          definition.label !== declaration.label ||
          definition.referencePlaceholder !== declaration.referencePlaceholder ||
          definition.invalidReferenceMessage !== declaration.invalidReferenceMessage ||
          !sameConfigFields(definition.configFields ?? [], declaration.configFields)
        )
          throw new Error("The secret provider module exported different metadata.");
      }
      return secretProviderPlugin as ServerSecretProviderPlugin;
    },
    catch: (cause) => new SecretProviderPluginError({ stage: "exports", cause }),
  });
}, Effect.timeout("10 seconds"));

const make = Effect.fn("SecretProviderCatalog.make")(function* (
  input: unknown,
  remoteLoader: SecretProviderRemoteLoader,
) {
  const selection = yield* Effect.try({
    try: () => decodeSecretProviderPluginSelection(input),
    catch: (cause) => new SecretProviderPluginError({ stage: "selection", cause }),
  });
  yield* reservePluginOwnership({
    fileName: SECRET_PROVIDER_OWNERS_FILE,
    decode: decodeOwners,
    encode: encodeOwners,
    plan: (retained) =>
      planSecretProviderOwnership(
        selection,
        retained,
        BUILT_IN_SECRET_PROVIDER_DRIVER_LIST.map((driver) => driver.kind),
      ),
  }).pipe(Effect.mapError((cause) => new SecretProviderPluginError({ stage: "ownership", cause })));
  const closed = yield* Deferred.make<void>();
  let open = true;
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      open = false;
    }).pipe(Effect.andThen(Deferred.succeed(closed, undefined))),
  );
  const drivers = new Map(builtInDrivers);
  const descriptors = new Map<SecretProviderKind, SecretProviderDescriptor>(
    builtInDescriptors.map((descriptor) => [descriptor.kind, descriptor]),
  );
  for (const { enabled, release } of selection.plugins) {
    const plugin = enabled
      ? yield* loadRelease(release, remoteLoader).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Selected secret provider plugin is unavailable", {
              pluginId: release.pluginId,
              stage: error._tag === "SecretProviderPluginError" ? error.stage : "timeout",
            }).pipe(Effect.as(undefined)),
          ),
        )
      : undefined;
    for (const { localId, ...presentation } of release.providers) {
      const { kind } = presentation;
      const builtIn = builtInDrivers.get(kind);
      descriptors.set(
        kind,
        Object.freeze({
          ...(descriptors.get(kind) ?? presentation),
          available: plugin !== undefined,
        }),
      );
      const implementation = plugin?.providers.find((provider) => provider.localId === localId);
      // A selected release owns the slot even when disabled or unavailable.
      if (implementation === undefined) {
        drivers.delete(kind);
        continue;
      }
      const { driver } = implementation;
      drivers.set(kind, {
        ...driver,
        definition: builtIn?.definition ?? driver.definition,
        read: (config, references) => {
          const missing = references.map(() => undefined);
          const read = Effect.suspend(() =>
            open ? driver.read(config, references) : Effect.succeed(missing),
          ).pipe(
            // Vault diagnostics can contain credentials, including annotations on the caller's span.
            Effect.provideService(Logger.CurrentLoggers, new Set()),
            Effect.updateContext((context: Context.Context<SecretProviderDriverServices>) =>
              Context.omit(Tracer.ParentSpan)(context),
            ),
            Effect.withTracerEnabled(false),
          );
          const decode = builtIn ? decodeBuiltInReadResult : decodeReadResult;
          return read.pipe(
            // The 1Password artifact returns partial results at 45 seconds. Allow it to finish first.
            Effect.timeoutOption(builtIn ? "46 seconds" : "45 seconds"),
            Effect.map((result) => {
              if (!open || Option.isNone(result)) return missing;
              const decoded = decode(result.value);
              return Option.isSome(decoded) && decoded.value.length === references.length
                ? decoded.value
                : missing;
            }),
            Effect.raceFirst(Deferred.await(closed).pipe(Effect.as(missing))),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterrupts(cause),
              () =>
                Effect.logWarning("Secret provider read failed", {
                  pluginId: release.pluginId,
                }).pipe(Effect.as(missing)),
            ),
          );
        },
      });
    }
    if (plugin !== undefined) {
      yield* Effect.logInfo("Loaded secret provider plugin", {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
      });
    }
  }
  const availableDrivers = Object.freeze([...drivers.values()]);
  return {
    drivers: availableDrivers,
    descriptors: Object.freeze([...descriptors.values()]),
    definitions: makeSecretProviderDefinitionRegistry(
      availableDrivers.map((driver) => driver.definition),
    ),
    isAvailable: (kind: SecretProviderKind) => open && drivers.has(kind),
  } satisfies typeof SecretProviderCatalog.Service;
});

export const layerFromSelection = (
  selection: unknown,
  loader: SecretProviderRemoteLoader = loadRemote,
) => Layer.effect(SecretProviderCatalog, make(selection, loader));

const noPlugins = { format: 1, plugins: [] };

/** The verified files `t3 plugins vault` saved. Trouble with them never stops the server. */
const layerInstalled = Layer.unwrap(
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const installation = yield* readVaultInstallation(stateDir);
    for (const unavailable of installation?.unavailable ?? [])
      yield* Effect.logWarning("Selected secret provider plugin is unavailable", unavailable);
    if (!installation?.selection.plugins.some(({ enabled }) => enabled))
      return layerFromSelection(installation?.selection ?? noPlugins);
    return layerFromSelection(yield* serveInstalledNode(installation));
  }),
).pipe(
  Layer.catch((cause) =>
    Layer.unwrap(
      Effect.logWarning("Cannot use the installed secret provider plugins", { cause }).pipe(
        Effect.as(layerFromSelection(noPlugins)),
      ),
    ),
  ),
);

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const environment = yield* HostProcess.Environment;
    // An empty variable still replaces the installed vaults, so an operator can start without them.
    if (environment.T3CODE_SECRET_PROVIDER_PLUGINS === undefined) return layerInstalled;
    const configured = environment.T3CODE_SECRET_PROVIDER_PLUGINS.trim();
    const selection = configured
      ? yield* decodeSelectionJson(configured).pipe(
          Effect.mapError((cause) => new SecretProviderPluginError({ stage: "selection", cause })),
        )
      : noPlugins;
    return layerFromSelection(selection);
  }),
);
