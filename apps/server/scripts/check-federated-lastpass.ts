#!/usr/bin/env node

// @effect-diagnostics nodeBuiltinImport:off -- Only synthetic values enter these privileged-boundary assertions.
import * as NodeAssert from "node:assert/strict";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProviderInstanceId,
  SecretProviderId,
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
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";

import { acquireSecretFixtureArtifacts } from "../../../packages/secret-provider-fixture/scripts/artifacts.ts";
import {
  makeSyntheticLastPass,
  syntheticPassword,
  syntheticUnusedValue,
  syntheticNativeAnswer,
  syntheticRuntimeEnvironment,
} from "../../../packages/secret-provider-lastpass/scripts/syntheticLpass.ts";
import {
  lastPassDescriptor,
  lastPassRelease,
} from "../../../packages/secret-provider-lastpass/src/release.ts";
import {
  LASTPASS_HOST_POLICY_ENV,
  LastPassHostPolicy,
} from "../../../packages/secret-provider-lastpass/src/server/policy.ts";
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

class LastPassFederationProofError extends Schema.TaggedError<LastPassFederationProofError>()(
  "LastPassFederationProofError",
  { cause: Schema.Defect() },
) {}

const check = (assertion: () => void) =>
  Effect.try({
    try: assertion,
    catch: (cause) => new LastPassFederationProofError({ cause }),
  });

const installSyntheticHostPolicy = (value: string) => {
  const previous = process.env[LASTPASS_HOST_POLICY_ENV];
  process.env[LASTPASS_HOST_POLICY_ENV] = value;
  return () => {
    if (previous === undefined) delete process.env[LASTPASS_HOST_POLICY_ENV];
    else process.env[LASTPASS_HOST_POLICY_ENV] = previous;
  };
};

const encodeHostPolicy = Schema.encodeEffect(Schema.fromJsonString(LastPassHostPolicy));

const vaultId = SecretProviderId.make("lastpass-work");
const instanceId = ProviderInstanceId.make("lastpass-consumer");
const reference: SecretReference = {
  provider: vaultId,
  reference: "lastpass://123456789/password",
};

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

export const checkFederatedLastPass = Effect.gen(function* () {
  const fixture = yield* makeSyntheticLastPass();
  const hostPolicyJson = yield* encodeHostPolicy(fixture.interactivePolicy);
  yield* Effect.acquireRelease(
    Effect.sync(() => installSyntheticHostPolicy(hostPolicyJson)),
    (restore) => Effect.sync(restore),
  );
  const artifact = yield* acquireSecretFixtureArtifacts(
    new URL("../../../packages/secret-provider-lastpass/dist/federation/node", import.meta.url),
  );
  const release = lastPassRelease(artifact.entry);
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
    catch: (cause) => new LastPassFederationProofError({ cause }),
  });
  const { runtimeIdentity } =
    loaded as typeof import("../../../packages/secret-provider-lastpass/src/server.ts");
  yield* check(() => {
    NodeAssert.equal(runtimeIdentity.effectGen, Effect.gen);
    NodeAssert.equal(runtimeIdentity.defineSecretProviderDriver, defineSecretProviderDriver);
    NodeAssert.equal(
      BUILT_IN_SECRET_PROVIDER_DRIVER_LIST.some(({ kind }) => kind === lastPassDescriptor.kind),
      false,
    );
  });
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lastpass-federation-" });
  const runPhase = Effect.fn("LastPassFederationProof.phase")(function* (
    name: "selected" | "disabled" | "restored",
  ) {
    const catalog = yield* SecretProviderCatalog.SecretProviderCatalog;
    const settings = yield* ServerSettings.ServerSettingsService;
    const { settingsPath } = yield* ServerConfig.ServerConfig;
    const enabled = name !== "disabled";
    if (name === "selected") {
      yield* settings.updateSettings({
        secretProviders: {
          [vaultId]: {
            kind: lastPassDescriptor.kind,
            label: "Work LastPass",
            config: fixture.config,
          },
        },
      });
      yield* settings.updateProviderInstance({
        operation: "create",
        instanceId,
        instance: {
          driver: FixtureDriver.driverKind,
          displayName: "LastPass synthetic consumer",
          enabled: true,
          environment: [{ name: "VAULT_TOKEN", value: reference, sensitive: true }],
          config: { endpoint: "fixture://lastpass", model: "fixture-model", note: "" },
        },
      });
    }
    const saved = yield* settings.getSettings;
    const resolver = yield* SecretResolver.make({
      drivers: catalog.drivers,
      secretProviders: Effect.succeed(saved.secretProviders),
      isAvailable: catalog.isAvailable,
    });
    const received = yield* Ref.make<ResolvedProviderInstanceEnvironment | undefined>(undefined);
    const consumerDriver = {
      ...FixtureDriver,
      create: Effect.fn("LastPassFederationProof.captureConsumer")(function* (
        input: Parameters<typeof FixtureDriver.create>[0],
      ) {
        yield* Ref.set(received, input.environment);
        return yield* FixtureDriver.create(input);
      }),
    };
    const { registry, mutator } = yield* makeProviderInstanceRegistry({
      drivers: [consumerDriver],
      configMap: saved.providerInstances,
    }).pipe(Effect.provideService(SecretResolver.SecretResolver, resolver));
    yield* mutator.reconcile(saved.providerInstances);
    const consumer = yield* registry.getInstance(instanceId);
    const delivered = yield* Ref.get(received);
    const onDisk = yield* fs.readFileString(settingsPath);
    const publicSettings = ServerSettings.redactServerSettingsForClient(
      saved,
      { secretReferences: true },
      catalog,
    );
    yield* check(() => {
      NodeAssert.equal(catalog.isAvailable(lastPassDescriptor.kind), enabled);
      NodeAssert.equal(consumer !== undefined, enabled);
      NodeAssert.deepStrictEqual(
        delivered?.map(({ name, value, sensitive }) => ({ name, value, sensitive })),
        enabled ? [{ name: "VAULT_TOKEN", value: syntheticPassword, sensitive: true }] : undefined,
      );
      NodeAssert.deepStrictEqual(
        saved.providerInstances[instanceId]?.environment?.[0]?.value,
        reference,
      );
      NodeAssert.deepStrictEqual(saved.secretProviders[vaultId]?.config, fixture.config);
      const client = JSON.stringify(publicSettings);
      for (const value of [
        syntheticPassword.trim(),
        syntheticUnusedValue,
        fixture.binary,
        fixture.profile,
        fixture.pinentry,
      ]) {
        NodeAssert.equal(client.includes(value), false);
        NodeAssert.equal(onDisk.includes(value), false);
      }
      NodeAssert.deepStrictEqual(
        publicSettings.secretProviders[vaultId]?.config,
        enabled ? fixture.config : undefined,
      );
    });
    if (consumer !== undefined) {
      const snapshot = yield* consumer.snapshot.getSnapshot;
      yield* check(() => {
        NodeAssert.equal(JSON.stringify(snapshot).includes(syntheticPassword.trim()), false);
        NodeAssert.equal(JSON.stringify(snapshot).includes(syntheticUnusedValue), false);
      });
    }
    const driver = catalog.drivers.find(({ kind }) => kind === lastPassDescriptor.kind);
    if (enabled && driver !== undefined) {
      // Direct reads check the native profile afresh, outside the Settings resolver cache.
      yield* fixture.writeScenario({ locked: true });
      const locked = yield* driver.read(fixture.config, [reference.reference]);
      const lockedStatus = yield* driver.status!(fixture.config);
      const unlockResult = yield* driver.unlock!(fixture.config);
      const unlocked = yield* driver.read(fixture.config, [reference.reference]);
      yield* fixture.writeScenario({ reprompt: true });
      const noninteractive = yield* driver.read(fixture.config, [reference.reference]);
      const interactive = yield* driver.readWithInteraction!(fixture.config, [reference.reference]);
      yield* fixture.writeScenario({ afterRead: { account: "changed@example.test" } });
      const changed = yield* driver.read(fixture.config, [reference.reference]);
      yield* fixture.writeScenario({});
      const restored = yield* driver.read(fixture.config, [reference.reference]);
      yield* check(() => {
        NodeAssert.deepStrictEqual(driver.definition.capabilities, [
          "status",
          "unlock",
          "interactiveRead",
        ]);
        NodeAssert.deepStrictEqual(locked, [undefined]);
        NodeAssert.deepStrictEqual(lockedStatus, { status: "locked" });
        NodeAssert.deepStrictEqual(unlockResult, { status: "ready" });
        NodeAssert.deepStrictEqual(unlocked, [syntheticPassword]);
        NodeAssert.deepStrictEqual(noninteractive, [undefined]);
        NodeAssert.deepStrictEqual(interactive, [syntheticPassword]);
        NodeAssert.deepStrictEqual(changed, [undefined]);
        NodeAssert.deepStrictEqual(restored, [syntheticPassword]);
      });
    }
    return { catalog, resolver };
  });
  for (const name of ["selected", "disabled", "restored"] as const) {
    const { catalog, resolver } = yield* runPhase(name).pipe(
      Effect.provide(Layer.fresh(settingsLayer(baseDir, release, name !== "disabled"))),
      Effect.scoped,
    );
    const afterClose = yield* resolver.read([reference]);
    yield* check(() => {
      NodeAssert.equal(catalog.isAvailable(lastPassDescriptor.kind), false);
      NodeAssert.deepStrictEqual(afterClose, [undefined]);
    });
    yield* Console.log(`LastPass emitted provider: ${name}; synthetic consumer boundary verified.`);
  }
  const calls = yield* fixture.invocations;
  const prompts = yield* fixture.prompts;
  const runtimeEnvironment = yield* syntheticRuntimeEnvironment;
  yield* check(() => {
    NodeAssert.ok(prompts.length >= 4);
    NodeAssert.equal(JSON.stringify(prompts).includes(syntheticNativeAnswer), false);
    NodeAssert.ok(calls.some((call) => call.args[0] === "show"));
    for (const call of calls) {
      NodeAssert.ok(["--version", "status", "show", "login"].includes(call.args[0] ?? ""));
      NodeAssert.equal(call.stdinBytes, 0);
      if (Object.hasOwn(call.env, "LPASS_PINENTRY")) {
        NodeAssert.ok(["show", "login"].includes(call.args[0] ?? ""));
        NodeAssert.deepStrictEqual(call.env, {
          ...runtimeEnvironment,
          LPASS_HOME: fixture.profile,
          LANG: "C",
          LC_ALL: "C",
          DISPLAY: ":fixture",
          LPASS_PINENTRY: fixture.pinentry,
          LPASS_AGENT_TIMEOUT: "300",
        });
      } else {
        NodeAssert.deepStrictEqual(call.env, {
          ...runtimeEnvironment,
          LPASS_HOME: fixture.profile,
          LPASS_DISABLE_PINENTRY: "1",
          LANG: "C",
          LC_ALL: "C",
        });
      }
      NodeAssert.equal(JSON.stringify(call).includes(syntheticNativeAnswer), false);
    }
  });
});

if (import.meta.main) {
  const command = Command.make("check-federated-lastpass", {}, () => checkFederatedLastPass);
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
