import { SecretProviderDescriptor, SecretProviderKind } from "@t3tools/contracts";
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
import { onePasswordRelease } from "@t3tools/secret-provider-onepassword/release";
import { definition as onePasswordDefinition } from "@t3tools/secret-provider-onepassword/shared/definition";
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
import { reservePluginOwnership } from "../plugins/pluginOwnership.ts";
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
  available: true,
}));

export class SecretProviderCatalog extends Context.Reference<{
  readonly drivers: ReadonlyArray<SecretProviderDriver>;
  readonly definitions: ReturnType<typeof makeSecretProviderDefinitionRegistry>;
  readonly descriptors: ReadonlyArray<SecretProviderDescriptor>;
  readonly isAvailable: (kind: SecretProviderKind) => boolean;
}>("t3/secrets/SecretProviderCatalog", {
  defaultValue: () => ({
    drivers: BUILT_IN_SECRET_PROVIDER_DRIVER_LIST,
    definitions: makeSecretProviderDefinitionRegistry(
      BUILT_IN_SECRET_PROVIDER_DRIVER_LIST.map(({ definition }) => definition),
    ),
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
      if (
        release.hostApiVersion !== secretProviderHostCompatibility.hostApiVersion ||
        release.effectVersion !== secretProviderHostCompatibility.effectVersion
      )
        throw new Error("The secret provider release is incompatible with this host.");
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
  onePasswordEntry?: string,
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
  // Only the host can select a replacement for this reserved slot. Ownership is planned
  // before the replacement enters the load list, so regular selections cannot claim it.
  const replacement =
    onePasswordEntry === undefined ? undefined : onePasswordRelease(onePasswordEntry);
  const drivers: SecretProviderDriver[] = BUILT_IN_SECRET_PROVIDER_DRIVER_LIST.filter(
    ({ kind }) => replacement === undefined || kind !== onePasswordDefinition.kind,
  );
  const descriptors: SecretProviderDescriptor[] = builtInDescriptors.filter(
    ({ kind }) => replacement === undefined || kind !== onePasswordDefinition.kind,
  );
  const releases =
    replacement === undefined
      ? selection.plugins
      : [{ enabled: true, release: replacement }, ...selection.plugins];
  for (const { enabled, release } of releases) {
    const reserved = release === replacement;
    const plugin = enabled
      ? yield* loadRelease(release, remoteLoader).pipe(
          Effect.catch((error) =>
            Effect.logWarning(
              reserved
                ? "Configured 1Password remote is unavailable; bundled 1Password will not be used"
                : "Selected secret provider plugin is unavailable",
              {
                pluginId: release.pluginId,
                stage: error._tag === "SecretProviderPluginError" ? error.stage : "timeout",
              },
            ).pipe(Effect.as(undefined)),
          ),
          Effect.tap((loaded) =>
            reserved && loaded !== undefined
              ? Effect.logInfo("Loaded federated 1Password provider")
              : Effect.void,
          ),
        )
      : undefined;
    for (const { localId, ...presentation } of release.providers) {
      descriptors.push(Object.freeze({ ...presentation, available: plugin !== undefined }));
      const implementation = plugin?.providers.find((provider) => provider.localId === localId);
      if (implementation === undefined) continue;
      const { driver } = implementation;
      drivers.push({
        ...driver,
        definition: reserved ? onePasswordDefinition : driver.definition,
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
          // The built-in driver bounds the whole batch and may return partial results at its deadline.
          const result = reserved
            ? Effect.asSome(read)
            : read.pipe(Effect.timeoutOption("45 seconds"));
          const decode = reserved ? decodeBuiltInReadResult : decodeReadResult;
          return result.pipe(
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
  }
  const available = new Set(drivers.map((driver) => driver.kind));
  return {
    drivers: Object.freeze(drivers),
    descriptors: Object.freeze(descriptors),
    definitions: makeSecretProviderDefinitionRegistry(drivers.map((driver) => driver.definition)),
    isAvailable: (kind: SecretProviderKind) => open && available.has(kind),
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
    const entry = environment.T3CODE_ONE_PASSWORD_NODE_REMOTE?.trim();
    return Layer.effect(SecretProviderCatalog, make(selection, loadRemote, entry || undefined));
  }),
);
