import {
  SecretProviderDescriptor,
  SecretProviderKind,
  SecretProviderStatus,
  SecretProviderUnlockResult,
} from "@t3tools/contracts";
import {
  decodeSecretProviderPluginSelection,
  planSecretProviderOwnership,
  SecretProviderOwnership,
  SecretProviderPluginRelease,
} from "@t3tools/plugin-api/secret-provider-release";
import { secretProviderHostCompatibility } from "@t3tools/plugin-api/secret-provider-sharing";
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

import { loadNodePluginArtifact, validateNodePluginArtifact } from "../plugins/nodeArtifact.ts";
import * as ArtifactStore from "../plugins/ArtifactStore.ts";
import { reservePluginOwnership } from "../plugins/pluginOwnership.ts";
import { builtInSecretProviderDefinitions } from "@t3tools/secret-provider-definitions/registry";
import { BUILT_IN_SECRET_PROVIDER_DRIVER_LIST } from "./secretProviderDefinitions.ts";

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
  ...(definition.capabilities === undefined ? {} : { capabilities: definition.capabilities }),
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
    capabilities: SecretProviderDescriptor.fields.capabilities,
    isReference: Schema.declare(Predicate.isFunction),
    referencePlaceholder: Schema.String,
    invalidReferenceMessage: Schema.String,
  }),
  read: Schema.declare(Predicate.isFunction),
  status: Schema.optionalKey(Schema.declare(Predicate.isFunction)),
  unlock: Schema.optionalKey(Schema.declare(Predicate.isFunction)),
  readWithInteraction: Schema.optionalKey(Schema.declare(Predicate.isFunction)),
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
const decodeStatus = Schema.decodeUnknownOption(SecretProviderStatus);
const decodeUnlockResult = Schema.decodeUnknownOption(SecretProviderUnlockResult);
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
  const installedRelease = yield* ArtifactStore.resolveNodeEntry(release).pipe(
    Effect.mapError((cause) => new SecretProviderPluginError({ stage: "load", cause })),
  );
  yield* Effect.try({
    try: () => {
      if (
        release.hostApiVersion !== secretProviderHostCompatibility.hostApiVersion ||
        release.effectVersion !== secretProviderHostCompatibility.effectVersion
      )
        throw new Error("The secret provider release is incompatible with this host.");
      validateNodePluginArtifact(installedRelease.artifacts.node);
    },
    catch: (cause) => new SecretProviderPluginError({ stage: "compatibility", cause }),
  });
  const remote = yield* Effect.tryPromise({
    try: () => loader(installedRelease),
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
        const capabilities = declaration.capabilities ?? [];
        const definedCapabilities = definition.capabilities ?? [];
        if (
          driver.kind !== kind ||
          definition.kind !== kind ||
          definition.label !== declaration.label ||
          definition.referencePlaceholder !== declaration.referencePlaceholder ||
          definition.invalidReferenceMessage !== declaration.invalidReferenceMessage ||
          !sameConfigFields(definition.configFields ?? [], declaration.configFields) ||
          definedCapabilities.length !== capabilities.length ||
          !definedCapabilities.every((capability) => capabilities.includes(capability)) ||
          capabilities.includes("status") !== (driver.status !== undefined) ||
          capabilities.includes("unlock") !== (driver.unlock !== undefined) ||
          capabilities.includes("interactiveRead") !== (driver.readWithInteraction !== undefined)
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
    fileName: "secret-provider-plugin-owners.json",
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
      const bounded = <A>(
        operation: () => Effect.Effect<A, never, SecretProviderDriverServices>,
        decode: (value: unknown) => Option.Option<A>,
        fallback: A,
        timeout?: "10 seconds" | "45 seconds" | "90 seconds",
      ) => {
        const effect = Effect.suspend(() => (open ? operation() : Effect.succeed(fallback))).pipe(
          // Vault diagnostics may contain credentials or caller span annotations.
          Effect.provideService(Logger.CurrentLoggers, new Set()),
          Effect.updateContext((context: Context.Context<SecretProviderDriverServices>) =>
            Context.omit(Tracer.ParentSpan)(context),
          ),
          Effect.withTracerEnabled(false),
        );
        const result =
          timeout === undefined
            ? Effect.asSome(effect)
            : effect.pipe(Effect.timeoutOption(timeout));
        return result.pipe(
          Effect.map((result) =>
            open && Option.isSome(result)
              ? Option.getOrElse(decode(result.value), () => fallback)
              : fallback,
          ),
          Effect.raceFirst(Deferred.await(closed).pipe(Effect.as(fallback))),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterrupts(cause),
            () =>
              Effect.logWarning("Secret provider operation failed", {
                pluginId: release.pluginId,
              }).pipe(Effect.as(fallback)),
          ),
        );
      };
      const read = (
        operation: SecretProviderDriver["read"],
        config: unknown,
        references: ReadonlyArray<string>,
        timeout?: "45 seconds" | "90 seconds",
      ) =>
        bounded(
          () => operation(config, references),
          (value) =>
            (builtIn ? decodeBuiltInReadResult(value) : decodeReadResult(value)).pipe(
              Option.filter((values) => values.length === references.length),
            ),
          references.map(() => undefined),
          timeout,
        );
      const unavailable = { status: "unavailable", reason: "failed" } as const;
      const status = driver.status;
      const unlock = driver.unlock;
      const readWithInteraction = driver.readWithInteraction;
      drivers.set(kind, {
        ...driver,
        definition: builtIn?.definition ?? driver.definition,
        // Built-in drivers already bound their batch and preserve partial results at the deadline.
        read: (config, references) =>
          read(driver.read, config, references, builtIn ? undefined : "45 seconds"),
        ...(status === undefined
          ? {}
          : {
              status: (config: unknown) =>
                bounded(() => status(config), decodeStatus, unavailable, "10 seconds"),
            }),
        ...(unlock === undefined
          ? {}
          : {
              unlock: (config: unknown) =>
                bounded(() => unlock(config), decodeUnlockResult, unavailable, "90 seconds"),
            }),
        ...(readWithInteraction === undefined
          ? {}
          : {
              readWithInteraction: (config: unknown, references: ReadonlyArray<string>) =>
                read(readWithInteraction, config, references, "90 seconds"),
            }),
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

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const environment = yield* HostProcess.Environment;
    const configured = environment.T3CODE_SECRET_PROVIDER_PLUGINS?.trim();
    const selection = configured
      ? yield* decodeSelectionJson(configured).pipe(
          Effect.mapError((cause) => new SecretProviderPluginError({ stage: "selection", cause })),
        )
      : { format: 1, plugins: [] };
    return layerFromSelection(selection);
  }),
);
