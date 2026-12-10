#!/usr/bin/env node

// @effect-diagnostics nodeBuiltinImport:off -- Assertions check synthetic values at the privileged consumer boundary.
import * as NodeAssert from "node:assert/strict";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProviderInstanceId,
  SecretProviderId,
  SecretProviderKind,
  type ProviderInstanceConfig,
  type ResolvedProviderInstanceEnvironment,
  type SecretReference,
} from "@t3tools/contracts";
import type { SecretProviderPluginRelease } from "@t3tools/plugin-api/secret-provider-release";
import { FixtureDriver } from "@t3tools/provider-fixture/server";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";

import { acquireSecretFixtureArtifacts } from "../../../packages/secret-provider-fixture/scripts/artifacts.ts";
import {
  fixtureSecretKind,
  fixtureSecretRelease,
} from "../../../packages/secret-provider-fixture/src/release.ts";
import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as ServerConfig from "../src/config.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";
import { secretProviderNodeShares } from "../src/plugins/secretProviderShares.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";
import { makeProviderInstanceRegistry } from "../src/provider/ProviderInstanceRegistry.ts";
import * as SecretProviderCatalog from "../src/secrets/SecretProviderCatalog.ts";
import { BUILT_IN_SECRET_PROVIDER_DRIVER_LIST } from "../src/secrets/secretProviderDefinitions.ts";
import * as ServerSettings from "../src/serverSettings.ts";

class SecretFederationProofError extends Schema.TaggedError<SecretFederationProofError>()(
  "SecretFederationProofError",
  {
    stage: Schema.Literals([
      "identity",
      "persistence",
      "redaction",
      "consumer",
      "unavailable",
      "revocation",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Federated secret-provider proof failed during ${this.stage}.`;
  }
}

const check = (stage: SecretFederationProofError["stage"], assertion: () => void) =>
  Effect.try({
    try: assertion,
    catch: (cause) => new SecretFederationProofError({ stage, cause }),
  });
const decodeRecord = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown));
const RecordJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeRecordJson = Schema.decodeUnknownEffect(RecordJson);
const encodeRecordJson = Schema.encodeEffect(RecordJson);

const vaultId = SecretProviderId.make("fixture-vault");
const existingId = SecretProviderId.make("existing");
const boundInstanceId = ProviderInstanceId.make("vault-bound-consumer");
const localInstanceId = ProviderInstanceId.make("local-secret-consumer");
const reference: SecretReference = { provider: vaultId, reference: "fixture://api-token" };
const syntheticValue = "synthetic-fixture-work-api-token";
const localValue = "synthetic-existing-local-secret";
const providerConfig = {
  kind: fixtureSecretKind,
  label: "Work fixture vault",
  config: { account: "work", retainedHint: "preserve-server-only-metadata" },
};
const account = (value: string | SecretReference): ProviderInstanceConfig => ({
  driver: FixtureDriver.driverKind,
  displayName: "Secret consumer",
  enabled: true,
  environment: [{ name: "VAULT_TOKEN", value, sensitive: true }],
  config: { endpoint: "fixture://reference", model: "fixture-model", note: "Retain this binding." },
});

const settingsLayer = (baseDir: string, release: SecretProviderPluginRelease, enabled: boolean) =>
  ServerSettings.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(
      SecretProviderCatalog.layerFromSelection({
        format: 1,
        plugins: [{ enabled, release }],
      }),
    ),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(Layer.fresh(ServerConfig.layerTest(process.cwd(), baseDir))),
  );

const verifyConsumer = Effect.fn("SecretFederationProof.consumer")(function* (
  settings: ServerSettings.ServerSettingsService["Service"],
  available: boolean,
) {
  const received = yield* Ref.make(
    new Map<ProviderInstanceId, ResolvedProviderInstanceEnvironment>(),
  );
  const consumerDriver = {
    ...FixtureDriver,
    create: Effect.fn("SecretFederationProof.captureConsumer")(function* (
      input: Parameters<typeof FixtureDriver.create>[0],
    ) {
      yield* Ref.update(received, (previous) =>
        new Map(previous).set(input.instanceId, input.environment),
      );
      return yield* FixtureDriver.create(input);
    }),
  };
  const saved = yield* settings.getSettings;
  const { registry, mutator } = yield* makeProviderInstanceRegistry({
    drivers: [consumerDriver],
    configMap: saved.providerInstances,
  });
  yield* mutator.reconcile(saved.providerInstances);
  const bound = yield* registry.getInstance(boundInstanceId);
  const local = yield* registry.getInstance(localInstanceId);
  const observed = yield* Ref.get(received);
  const values = (id: ProviderInstanceId) =>
    observed.get(id)?.map(({ name, value, sensitive }) => ({ name, value, sensitive }));
  const unavailable = yield* registry.listUnavailable;
  yield* check("consumer", () => {
    NodeAssert.equal(bound !== undefined, available);
    NodeAssert.ok(local !== undefined);
    NodeAssert.deepStrictEqual(values(localInstanceId), [
      { name: "VAULT_TOKEN", value: localValue, sensitive: true },
    ]);
    NodeAssert.deepStrictEqual(
      values(boundInstanceId),
      available ? [{ name: "VAULT_TOKEN", value: syntheticValue, sensitive: true }] : undefined,
    );
    NodeAssert.equal(
      unavailable.some((entry) => entry.instanceId === boundInstanceId),
      !available,
    );
  });
  if (bound !== undefined) {
    const snapshot = yield* bound.snapshot.getSnapshot;
    yield* check("redaction", () =>
      NodeAssert.equal(JSON.stringify(snapshot).includes(syntheticValue), false),
    );
  }
});

const verifyPhase = Effect.fn("SecretFederationProof.phase")(function* (input: {
  readonly save: boolean;
  readonly available: boolean;
}) {
  const catalog = yield* SecretProviderCatalog.SecretProviderCatalog;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const { settingsPath } = yield* ServerConfig.ServerConfig;
  yield* check("identity", () => {
    NodeAssert.equal(catalog.isAvailable(fixtureSecretKind), input.available);
    NodeAssert.equal(
      catalog.descriptors.find(({ kind }) => kind === fixtureSecretKind)?.available,
      input.available,
    );
    NodeAssert.ok(catalog.definitions.find("one_password"));
  });
  if (input.save) {
    yield* settings.updateSettings({
      secretProviders: {
        [vaultId]: { ...providerConfig, config: { account: "work" } },
        [existingId]: {
          kind: SecretProviderKind.make("one_password"),
          label: "Existing vault",
          config: { account: "work" },
        },
      },
    });
    yield* settings.updateProviderInstance({
      operation: "create",
      instanceId: boundInstanceId,
      instance: account(reference),
    });
    yield* settings.updateProviderInstance({
      operation: "create",
      instanceId: localInstanceId,
      instance: account(localValue),
    });
  }
  const before = yield* settings.getSettings;
  yield* settings.updateSettings({ responseStreamingMode: "paragraph" });
  if (input.available) {
    yield* settings.updateSettings({
      secretProviders: { [vaultId]: { ...providerConfig, config: { account: "work" } } },
    });
  }
  const after = yield* settings.getSettings;
  const onDisk = yield* fs.readFileString(settingsPath);
  const publicSettings = ServerSettings.redactServerSettingsForClient(
    after,
    { secretReferences: true },
    catalog,
  );
  const expectedProvider = input.save
    ? { ...providerConfig, config: { account: "work" } }
    : providerConfig;
  yield* check("persistence", () => {
    NodeAssert.deepStrictEqual(before.secretProviders[vaultId], expectedProvider);
    NodeAssert.deepStrictEqual(after.secretProviders[vaultId], expectedProvider);
    NodeAssert.deepStrictEqual(after.secretProviders[existingId], {
      kind: "one_password",
      label: "Existing vault",
      config: { account: "work" },
    });
    NodeAssert.deepStrictEqual(after.providerInstances[boundInstanceId], account(reference));
    NodeAssert.equal(onDisk.includes(syntheticValue), false);
    NodeAssert.equal(onDisk.includes(localValue), false);
  });
  yield* check("redaction", () => {
    const serialized = JSON.stringify(publicSettings);
    NodeAssert.equal(serialized.includes(syntheticValue), false);
    NodeAssert.equal(serialized.includes(localValue), false);
    NodeAssert.equal(serialized.includes(providerConfig.config.retainedHint), false);
    NodeAssert.equal(publicSettings.secretProviders[vaultId]?.kind, fixtureSecretKind);
    NodeAssert.deepStrictEqual(
      publicSettings.secretProviders[vaultId]?.config,
      input.available ? { account: "work" } : undefined,
    );
  });
  if (!input.available) {
    const rejected = yield* Effect.exit(
      settings.updateSettings({
        secretProviders: { [vaultId]: { ...providerConfig, config: { account: "other" } } },
      }),
    );
    yield* check("unavailable", () => NodeAssert.ok(Exit.isFailure(rejected)));
    const afterRejection = yield* settings.getSettings;
    yield* check("persistence", () =>
      NodeAssert.deepStrictEqual(
        afterRejection.secretProviders[vaultId],
        before.secretProviders[vaultId],
      ),
    );
  }
  const resolver = yield* SecretResolver.make({
    drivers: catalog.drivers,
    secretProviders: Effect.succeed(after.secretProviders),
    isAvailable: catalog.isAvailable,
  });
  yield* verifyConsumer(settings, input.available).pipe(
    Effect.provideService(SecretResolver.SecretResolver, resolver),
  );
  return { resolver, catalog, settingsPath };
});

export const checkFederatedSecretProvider = Effect.gen(function* () {
  yield* check("identity", () =>
    NodeAssert.equal(
      BUILT_IN_SECRET_PROVIDER_DRIVER_LIST.some(({ kind }) => kind === fixtureSecretKind),
      false,
    ),
  );
  const artifact = yield* acquireSecretFixtureArtifacts();
  const release = fixtureSecretRelease(artifact.entry);
  const loaded = yield* Effect.tryPromise({
    try: () =>
      loadNodePluginArtifact(
        {
          pluginId: release.pluginId,
          releaseId: release.releaseId,
          artifact: release.artifacts.node,
        },
        secretProviderNodeShares,
      ),
    catch: (cause) => new SecretFederationProofError({ stage: "identity", cause }),
  });
  const { runtimeIdentity } =
    loaded as typeof import("../../../packages/secret-provider-fixture/src/server.ts");
  yield* check("identity", () => {
    NodeAssert.equal(runtimeIdentity.effectGen, Effect.gen);
    NodeAssert.equal(runtimeIdentity.defineSecretProviderDriver, defineSecretProviderDriver);
  });
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-secret-federation-" });
  const phases = [
    { name: "selected", enabled: true, available: true, save: true, release },
    { name: "disabled", enabled: false, available: false, save: false, release },
    {
      name: "missing",
      enabled: true,
      available: false,
      save: false,
      release: {
        ...release,
        artifacts: {
          node: { ...release.artifacts.node, entry: new URL("missing.json", artifact.entry).href },
        },
      },
    },
    {
      name: "incompatible",
      enabled: true,
      available: false,
      save: false,
      release: { ...release, hostApiVersion: "unavailable-version" },
    },
    { name: "restored", enabled: true, available: true, save: false, release },
  ];
  for (const phase of phases) {
    const { resolver, catalog, settingsPath } = yield* verifyPhase(phase).pipe(
      Effect.provide(Layer.fresh(settingsLayer(baseDir, phase.release, phase.enabled))),
      Effect.scoped,
    );
    const afterClose = yield* resolver.read([reference]);
    yield* check("revocation", () => {
      NodeAssert.equal(catalog.isAvailable(fixtureSecretKind), false);
      NodeAssert.deepStrictEqual(afterClose, [undefined]);
    });
    if (phase.save) {
      const persisted = yield* decodeRecordJson(yield* fs.readFileString(settingsPath));
      const providers = yield* decodeRecord(persisted.secretProviders);
      yield* fs.writeFileString(
        settingsPath,
        yield* encodeRecordJson({
          ...persisted,
          secretProviders: { ...providers, [vaultId]: providerConfig },
        }),
      );
    }
    yield* Console.log(
      `Independent vault: ${phase.name}; settings and consumer boundaries verified.`,
    );
  }
});

if (import.meta.main) {
  const command = Command.make(
    "check-federated-secret-provider",
    {},
    () => checkFederatedSecretProvider,
  );
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(
      TestProviderHost.layer({ runBackgroundWork: false }).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    NodeRuntime.runMain,
  );
}
