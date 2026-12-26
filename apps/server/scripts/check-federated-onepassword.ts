#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { McpServerName } from "@t3tools/contracts/agentTools";
import { AuthOrchestrationOperateScope, AuthProvidersManageScope } from "@t3tools/contracts/auth";
import {
  AuthSessionId,
  ProjectId,
  SecretRef,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretProviderId, type SecretReference } from "@t3tools/contracts/secretReference";
import type {
  SecretProviderPluginRelease,
  SecretProviderPluginSelection,
} from "@t3tools/plugin-api/secret-provider-release";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { FixtureDriver } from "@t3tools/provider-fixture/server";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import { onePasswordRelease } from "@t3tools/secret-provider-onepassword/release";
import { definition } from "@t3tools/secret-provider-onepassword/shared/definition";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { acquireSecretFixtureArtifacts } from "../../../examples/secret-provider-fixture/scripts/artifacts.ts";
import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as SessionStore from "../src/auth/SessionStore.ts";
import * as ServerConfig from "../src/config.ts";
import * as ProviderSessions from "../src/orchestration-v2/ProviderSessionManager.ts";
import * as Threads from "../src/orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";
import { secretProviderNodeShares } from "../src/plugins/secretProviderShares.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";
import * as ModelManifest from "../src/provider/ModelManifest.ts";
import * as Instances from "../src/provider/ProviderInstanceRegistry.ts";
import * as Mutator from "../src/provider/ProviderInstanceRegistryMutator.ts";
import * as Registry from "../src/provider/ProviderRegistry.ts";
import * as Approved from "../src/secrets/ApprovedSecretUse.ts";
import * as SecretCheck from "../src/secrets/SecretCheck.ts";
import * as Catalog from "../src/secrets/SecretProviderCatalog.ts";
import * as ServerSettings from "../src/serverSettings.ts";

class OnePasswordFederationProofError extends Schema.TaggedError<OnePasswordFederationProofError>()(
  "OnePasswordFederationProofError",
  { cause: Schema.Defect() },
) {}

const check = (assertion: () => void) =>
  Effect.try({
    try: assertion,
    catch: (cause) => new OnePasswordFederationProofError({ cause }),
  });

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeArgv = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

const syntheticValue = "synthetic-1password-proof-value";
const publicCanary = "t3-federated-vault-canary-v1";
const provider = SecretProviderId.make("existing-vault");
const instanceId = ProviderInstanceId.make("existing-consumer");
const source: SecretReference = { provider, reference: "op://Vault/Existing Item/credential" };
const canary: SecretReference = { provider, reference: "op://test/item/canary" };
const config = { account: "my.1password.com" };
const failedCheck = {
  _tag: "Failed",
  detail:
    'Could not read this secret from "Work". Check the provider\'s settings and that its store is unlocked.',
};

const selectRelease = (
  release: SecretProviderPluginRelease,
  enabled = true,
): SecretProviderPluginSelection => ({ format: 1, plugins: [{ enabled, release }] });

const runWithCatalog = (baseDir: string, selection?: SecretProviderPluginSelection) =>
  ServerSettings.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(
      Catalog.layer.pipe(
        Layer.provide(
          Layer.succeed(HostProcess.Environment, {
            T3CODE_SECRET_PROVIDER_PLUGINS:
              selection === undefined ? undefined : JSON.stringify(selection),
          }),
        ),
      ),
    ),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(
      ServerConfig.layerTest(HostProcess.WorkingDirectory.defaultValue(), baseDir),
    ),
  );

const fixtureOp = Effect.fn("OnePasswordProof.fixtureOp")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const node = yield* HostProcess.ExecutablePath;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const bin = yield* fs.makeTempDirectoryScoped({ prefix: "t3-proof-op-" });
  const binary = path.join(bin, "op");
  const mode = path.join(bin, "mode");
  const calls = path.join(bin, "calls");
  yield* fs.writeFileString(calls, "");
  const isolated = ChildProcessSpawner.make((command) => {
    if (
      !ChildProcess.isStandardCommand(command) ||
      command.command !== "op" ||
      command.options.shell
    )
      return Effect.die("Unexpected command in the 1Password fixture");
    return spawner.spawn(ChildProcess.make(binary, command.args, command.options));
  });
  const callsLiteral = yield* encodeJson(calls);
  const modeLiteral = yield* encodeJson(mode);
  const valueLiteral = yield* encodeJson(syntheticValue);
  const install = fs.writeFileString(
    binary,
    `#!${node}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${callsLiteral}, JSON.stringify(args) + "\\n");
const mode = fs.readFileSync(${modeLiteral}, "utf8");
const value = ${valueLiteral};
if (mode === "hang") {
  process.on("SIGTERM", () => {});
  process.stderr.write("started");
  setInterval(() => {}, 1000);
} else if (mode === "locked" || args.at(-1) === "op://Vault/Missing/credential") {
  process.stderr.write((mode === "locked" ? "signed out: " : "item not found: ") + value);
  process.exitCode = 1;
} else if (mode === "canary" || mode === "extra-newline") {
  process.stdout.write("t3-federated-vault-canary-v1" + (mode === "canary" ? "" : "\\n"));
} else {
  process.stdout.write(value);
}
`,
    { mode: 0o700 },
  );
  // The command an operator runs by hand, with the fixture as the only `op` it can find.
  const runLive = Effect.fn("OnePasswordProof.runLive")(function* (
    account: string,
    reference: string,
    path = bin,
  ) {
    const child = yield* spawner.spawn(
      ChildProcess.make(
        node,
        [
          NodeURL.fileURLToPath(new URL("check-live-vault.ts", import.meta.url)),
          `--account=${account}`,
          `--reference=${reference}`,
        ],
        { env: { PATH: path, HOME: bin }, extendEnv: false },
      ),
    );
    const [output, code] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(child.all)), child.exitCode],
      { concurrency: 2 },
    );
    return { output, code };
  }, Effect.scoped);
  return {
    runLive,
    spawner: isolated,
    install,
    mode: (scenario: "locked" | "unlocked" | "hang" | "canary" | "extra-newline") =>
      fs.writeFileString(mode, scenario),
    calls: fs.readFileString(calls),
    /** Back to a machine where `op` was never installed or called. */
    reset: fs.remove(binary).pipe(Effect.andThen(fs.writeFileString(calls, ""))),
  };
});

const matchesCanary = Effect.fn("OnePasswordProof.matchesCanary")(function* (
  resolver: SecretResolver.SecretResolver["Service"],
  target: SecretReference,
) {
  const [value] = yield* resolver.read([target], { fresh: true });
  return value === publicCanary;
});

const assertPublicCanary = Effect.fn("OnePasswordProof.publicCanary")(function* (
  op: Effect.Success<ReturnType<typeof fixtureOp>>,
) {
  let expectedCalls = yield* op.calls;
  const catalog = yield* Catalog.SecretProviderCatalog;
  const missing = SecretProviderId.make("missing-config");
  const invalid = SecretProviderId.make("invalid-config");
  const slot = { kind: definition.kind, label: "Canary" };
  const resolver = yield* SecretResolver.make({
    drivers: catalog.drivers,
    isAvailable: catalog.isAvailable,
    secretProviders: Effect.succeed({
      [provider]: { ...slot, config: { account: "proof" } },
      [missing]: slot,
      [invalid]: { ...slot, config: { account: "--invalid" } },
    }),
  });
  for (const target of [
    { ...canary, provider: missing },
    { ...canary, provider: invalid },
    { ...canary, provider: SecretProviderId.make("unknown") },
    { ...canary, reference: "op://test/item" },
  ]) {
    NodeAssert.equal(yield* matchesCanary(resolver, target), false);
  }
  NodeAssert.ok((yield* op.calls) === expectedCalls, "Invalid canary settings reached op");

  const read = yield* encodeJson([
    "--cache=false",
    "read",
    "--account=proof",
    "--no-newline",
    "op://test/item/canary",
  ]);
  for (const mode of ["canary", "extra-newline", "unlocked", "locked"] as const) {
    yield* op.mode(mode);
    NodeAssert.equal(
      yield* matchesCanary(resolver, canary),
      mode === "canary",
      `Unexpected canary result for ${mode}`,
    );
    expectedCalls += `${read}\n`;
    NodeAssert.ok((yield* op.calls) === expectedCalls, "Expected one designated read");
  }
});

const assertLiveCommand = Effect.fn("OnePasswordProof.liveCommand")(function* (
  op: Effect.Success<ReturnType<typeof fixtureOp>>,
) {
  const pass = "PASS 1Password plugin read the public canary";
  const target = "op://test/item/canary";
  for (const { mode, account, reference, reads, message } of [
    { mode: "canary", account: "proof", reference: target, reads: 1, message: pass },
    { mode: "extra-newline", account: "proof", reference: target, reads: 1, message: "exactly" },
    { mode: "unlocked", account: "proof", reference: target, reads: 1, message: "exactly" },
    { mode: "locked", account: "proof", reference: target, reads: 1, message: "signed in" },
    { mode: "canary", account: "--all", reference: target, reads: 0, message: "--account" },
    { mode: "canary", account: "proof", reference: "op://test", reads: 0, message: "--reference" },
  ] as const) {
    yield* op.mode(mode);
    const before = (yield* op.calls).split("\n").length;
    const { code, output } = yield* op.runLive(account, reference);
    const label = `${mode} ${account} ${reference}`;
    NodeAssert.equal(code === 0, message === pass, `Unexpected exit code for ${label}`);
    NodeAssert.equal(output.includes(pass), message === pass, `Unexpected result for ${label}`);
    NodeAssert.ok(output.includes(message), `Missing reason for ${label}`);
    NodeAssert.equal(output.includes(syntheticValue), false, `Value printed for ${label}`);
    NodeAssert.equal((yield* op.calls).split("\n").length - before, reads, `Reads for ${label}`);
  }
  yield* op.mode("canary");
  const absent = yield* op.runLive("proof", target, "/nonexistent");
  NodeAssert.notEqual(absent.code, 0, "The live check passed without op");
  yield* Console.log("PASS live vault command: canary, wrong value, locked, invalid input, no op");
});

const assertApprovalBinding = Effect.fn("OnePasswordProof.approval")(function* (
  calls: Effect.Effect<string, PlatformError.PlatformError>,
) {
  const threadId = ThreadId.make("approval-thread");
  const projectId = ProjectId.make("approval-project");
  const turnItemId = TurnItemId.make("approval-item");
  const ref = SecretRef.make("secret-ref:0123456789abcdef0123456789abcdef");
  const principal = {
    sessionId: AuthSessionId.make("grantor"),
    subject: "owner",
    method: "browser-session-cookie",
    scopes: [AuthOrchestrationOperateScope, AuthProvidersManageScope],
  } as const;
  const caller = {
    threadId,
    providerInstanceId: instanceId,
    providerSessionId: "approved-session",
  };
  let status: "pending" | "saved" = "pending";
  const approval = Approved.layer.pipe(
    Layer.provide(
      Layer.mock(Threads.ThreadManagementService)({
        getThreadEventSequence: () => Effect.succeed(0),
        streamStoredEventsFrom: () => Stream.never,
        getThreadRecords: () =>
          Effect.sync(
            () =>
              ({
                thread: { id: threadId, projectId, archivedAt: null, deletedAt: null },
                runs: [
                  {
                    id: "run",
                    ordinal: 1,
                    status: "running",
                    rootNodeId: "node",
                    activeAttemptId: "attempt",
                    providerInstanceId: instanceId,
                    providerThreadId: "provider-thread",
                  },
                ],
                providerThreads: [
                  {
                    id: "provider-thread",
                    providerSessionId: "orchestrator-provider-session",
                    providerInstanceId: instanceId,
                    status: "active",
                  },
                ],
                turnItems: [
                  {
                    id: turnItemId,
                    type: "secret_request",
                    threadId,
                    runId: "run",
                    nodeId: "node",
                    secretStatus: status,
                    label: "Credential",
                    reason: "Configure a consumer.",
                  },
                ],
              }) as never,
          ),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderSessions.ProviderSessionManagerV2)({
        // The agent presents its MCP credential, never the orchestrator's session id.
        mcpCredentialFor: (session) =>
          Effect.succeed(
            session.threadId === threadId &&
              session.providerSessionId === "orchestrator-provider-session"
              ? caller.providerSessionId
              : undefined,
          ),
      }),
    ),
    Layer.provide(
      Layer.mock(SessionStore.SessionStore)({
        cookieName: "t3-proof-session",
        legacyCookieName: undefined,
        listActive: () =>
          Effect.succeed([
            {
              ...principal,
              expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00Z"),
            },
          ] as never),
        awaitInvalidation: () => Effect.never,
      }),
    ),
  );
  yield* Effect.gen(function* () {
    const broker = yield* Approved.ApprovedSecretUse;
    let approvalId = "";
    yield* broker.approve({ threadId, turnItemId, ref, reference: source, principal }, (id) =>
      Effect.sync(() => {
        approvalId = id;
        status = "saved";
      }),
    );
    const delivery = {
      approvalId,
      ref,
      projectId,
      delivery: "secretRef",
      caller,
      destination: {
        kind: "mcp-server",
        projectId: null,
        name: McpServerName.make("federated-onepassword-check"),
        target: "https://onepassword.example.test/mcp",
      },
    } as const;
    const before = yield* calls;
    const refused = yield* broker
      .deliver(
        { ...delivery, caller: { ...caller, providerSessionId: "unapproved-session" } },
        () => Effect.die("Unapproved consumer reached the sink"),
      )
      .pipe(Effect.flip);
    NodeAssert.equal(refused.reason, "ref_unavailable");
    NodeAssert.equal((yield* calls) === before, true, "Unapproved consumer reached op");
    const delivered = yield* broker.deliver(delivery, (secret) =>
      Effect.succeed(secret === syntheticValue),
    );
    NodeAssert.equal(delivered, true, "Approved consumer did not receive the credential");
  }).pipe(Effect.provide(approval));
});

const assertCancellation = Effect.fn("OnePasswordProof.cancel")(function* (
  driver: (typeof Catalog.SecretProviderCatalog.Service.drivers)[number],
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const started = yield* Deferred.make<ChildProcessSpawner.ChildProcessHandle>();
  const observed = ChildProcessSpawner.make((command) =>
    spawner.spawn(command).pipe(
      Effect.map((child) =>
        ChildProcessSpawner.makeHandle({
          ...child,
          stderr: child.stderr.pipe(Stream.tap(() => Deferred.succeed(started, child))),
        }),
      ),
    ),
  );
  const reading = yield* driver
    .read(config, [source.reference])
    .pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observed),
      Effect.forkChild,
    );
  const child = yield* Deferred.await(started).pipe(Effect.timeout("5 seconds"));
  yield* Fiber.interrupt(reading);
  NodeAssert.equal(yield* child.isRunning, false, "Cancelled op subprocess stayed running");
});

const checkFederatedOnePassword = Effect.fn("OnePasswordProof.check")(function* (
  op: Effect.Success<ReturnType<typeof fixtureOp>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-onepassword-federation-" });
  const artifact = yield* acquireSecretFixtureArtifacts(
    new URL("../../../packages/secret-provider-onepassword/dist/federation/node", import.meta.url),
  );
  const incompatible = yield* acquireSecretFixtureArtifacts();
  const missingEntry = new URL("missing/mf-manifest.json", artifact.entry).href;
  const release = onePasswordRelease(artifact.entry);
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
    catch: (cause) => new OnePasswordFederationProofError({ cause }),
  });
  const { runtimeIdentity } =
    loaded as typeof import("../../../packages/secret-provider-onepassword/src/server.ts");
  yield* check(() => {
    NodeAssert.equal(runtimeIdentity.effectGen, Effect.gen);
    NodeAssert.equal(runtimeIdentity.defineSecretProviderDriver, defineSecretProviderDriver);
  });

  const presentation = yield* Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* settings.updateSettings({
      secretProviders: { [provider]: { kind: definition.kind, label: "Work", config } },
    });
    yield* settings.updateProviderInstance({
      operation: "create",
      instanceId,
      instance: {
        driver: FixtureDriver.driverKind,
        displayName: "1Password consumer",
        enabled: true,
        environment: [{ name: "VAULT_TOKEN", value: source, sensitive: true }],
        config: { endpoint: "fixture://onepassword", model: "fixture-model", note: "" },
      },
    });
    const catalog = yield* Catalog.SecretProviderCatalog;
    return catalog.descriptors.find(({ kind }) => kind === definition.kind);
  }).pipe(Effect.provide(runWithCatalog(baseDir)));

  const logs: string[] = [];
  const errors: unknown[] = [];
  yield* Effect.gen(function* () {
    const catalog = yield* Catalog.SecretProviderCatalog;
    const settings = yield* ServerSettings.ServerSettingsService;
    const { settingsPath } = yield* ServerConfig.ServerConfig;
    const saved = yield* settings.getSettings;
    const driver = catalog.drivers.find(({ kind }) => kind === definition.kind);
    NodeAssert.ok(driver);
    NodeAssert.deepStrictEqual(
      catalog.descriptors.filter(({ label }) => label === "1Password"),
      [presentation],
    );
    NodeAssert.deepStrictEqual(saved.secretProviders[provider]?.config, config);
    NodeAssert.deepStrictEqual(
      saved.providerInstances[instanceId]?.environment?.[0]?.value,
      source,
    );
    const delivered = new Set<string>();
    const consumerDriver = {
      ...FixtureDriver,
      create: Effect.fn("OnePasswordProof.consumer")(function* (
        input: Parameters<typeof FixtureDriver.create>[0],
      ) {
        for (const variable of input.environment) delivered.add(variable.value);
        return yield* FixtureDriver.create(input);
      }),
    };
    const resolver = SecretResolver.layer({
      drivers: catalog.drivers,
      secretProviders: Effect.succeed(saved.secretProviders),
      isAvailable: catalog.isAvailable,
    });
    const registry = Registry.layer.pipe(
      Layer.provide(ModelManifest.layerTest),
      Layer.provide(ProviderLatestVersions.layer),
      Layer.provideMerge(
        Instances.layer({
          drivers: [consumerDriver],
          configMap: saved.providerInstances,
        }).pipe(Layer.provide(resolver)),
      ),
    );
    yield* Effect.gen(function* () {
      const checker = yield* SecretCheck.SecretCheck;
      const providers = yield* Registry.ProviderRegistry;
      const mutator = yield* Mutator.ProviderInstanceRegistryMutator;
      yield* mutator.reconcile(saved.providerInstances);
      const absent = yield* checker.check(source);
      errors.push(absent);
      NodeAssert.deepStrictEqual(absent, failedCheck);
      yield* op.install;
      yield* op.mode("locked");
      const locked = yield* checker.check(source);
      errors.push(locked);
      NodeAssert.deepStrictEqual(locked, failedCheck);
      NodeAssert.equal(delivered.size, 0);
      yield* op.mode("unlocked");
      const refreshed = yield* providers.reloadSecretsAndRefresh(instanceId);
      NodeAssert.ok(refreshed.some(({ instanceId: id }) => id === instanceId));
      NodeAssert.equal(
        delivered.has(syntheticValue),
        true,
        "Refresh did not deliver the credential",
      );
      NodeAssert.deepStrictEqual(yield* checker.check(source), { _tag: "Resolved" });
      const missing = yield* checker.check({
        ...source,
        reference: "op://Vault/Missing/credential",
      });
      errors.push(missing);
      NodeAssert.deepStrictEqual(missing, failedCheck);
      const calls = yield* op.calls;
      for (const reference of ["https://example.test/item", "--help"]) {
        const invalid = yield* checker.check({ ...source, reference });
        errors.push(invalid);
        NodeAssert.deepStrictEqual(invalid, failedCheck);
      }
      NodeAssert.equal(yield* op.calls, calls, "An invalid reference reached op");
      NodeAssert.deepStrictEqual(yield* decodeArgv(calls.split("\n")[0] ?? ""), [
        "--cache=false",
        "read",
        "--account=my.1password.com",
        "--no-newline",
        source.reference,
      ]);
      const publicSettings = ServerSettings.redactServerSettingsForClient(
        saved,
        { secretReferences: true },
        catalog,
      );
      for (const output of [
        yield* encodeJson(publicSettings),
        yield* encodeJson(refreshed),
        yield* fs.readFileString(settingsPath),
      ]) {
        NodeAssert.equal(
          output.includes(syntheticValue),
          false,
          "Credential leaked to public state",
        );
      }
    }).pipe(
      Effect.provide(SecretCheck.layer.pipe(Layer.provide(resolver), Layer.provideMerge(registry))),
    );
    yield* assertApprovalBinding(op.calls);
    yield* assertPublicCanary(op);
    yield* op.mode("hang");
    yield* assertCancellation(driver);
    yield* op.mode("unlocked");
  }).pipe(
    Effect.provide(
      runWithCatalog(baseDir, selectRelease(release)).pipe(
        Layer.provideMerge(
          Logger.layer([
            Logger.make((options) => {
              logs.push(Logger.formatJson.log(options));
            }),
          ]),
        ),
      ),
    ),
  );
  NodeAssert.ok(
    logs.some(
      (line) => line.includes("Loaded secret provider plugin") && line.includes(release.releaseId),
    ),
  );
  NodeAssert.equal(
    logs.some((line) => line.includes("Could not read secret from 1Password")),
    false,
  );
  const output = [...logs, yield* encodeJson(errors)];
  for (const marker of [syntheticValue, publicCanary, canary.reference, "signed out:"]) {
    NodeAssert.equal(
      output.some((line) => line.includes(marker)),
      false,
      "Provider output leaked to captured logs or errors",
    );
  }

  yield* Console.log(
    "PASS selected artifact: saved settings, argv, CLI failures and recovery, approval binding, cancellation, and redaction",
  );
  yield* Console.log("PASS 1Password public canary fixture");

  for (const { label, selection, available } of [
    {
      label: "missing artifact",
      selection: selectRelease(onePasswordRelease(missingEntry)),
      available: false,
    },
    {
      label: "incompatible artifact",
      selection: selectRelease(onePasswordRelease(incompatible.entry)),
      available: false,
    },
    { label: "disabled release", selection: selectRelease(release, false), available: false },
    { label: "no selection", selection: undefined, available: true },
  ]) {
    yield* Effect.gen(function* () {
      const catalog = yield* Catalog.SecretProviderCatalog;
      const settings = yield* ServerSettings.ServerSettingsService;
      const saved = yield* settings.getSettings;
      NodeAssert.equal(catalog.isAvailable(definition.kind), available);
      NodeAssert.deepStrictEqual(
        catalog.descriptors.filter(({ label }) => label === "1Password"),
        [{ ...presentation, available }],
      );
      NodeAssert.deepStrictEqual(saved.secretProviders[provider]?.config, config);
      NodeAssert.deepStrictEqual(
        saved.providerInstances[instanceId]?.environment?.[0]?.value,
        source,
      );
      const resolver = yield* SecretResolver.make({
        drivers: catalog.drivers,
        secretProviders: Effect.succeed(saved.secretProviders),
        isAvailable: catalog.isAvailable,
      });
      const before = yield* op.calls;
      if (!available) NodeAssert.equal(yield* matchesCanary(resolver, canary), false);
      const [value] = yield* resolver.read([source], { fresh: true });
      NodeAssert.equal(
        available ? value === syntheticValue : value === undefined,
        true,
        "Unexpected credential availability after changing the artifact",
      );
      NodeAssert.equal((yield* op.calls) === before, !available);
    }).pipe(Effect.provide(runWithCatalog(baseDir, selection)));
    yield* Console.log(
      `PASS ${label}: ${available ? "bundled driver available" : "slot unavailable"}, settings retained`,
    );
  }

  const failure = yield* Catalog.SecretProviderCatalog.pipe(
    Effect.provide(
      runWithCatalog(baseDir, selectRelease({ ...release, pluginId: "example/claim" })),
    ),
    Effect.flip,
  );
  NodeAssert.ok(failure._tag === "SecretProviderPluginError");
  NodeAssert.equal(failure.stage, "ownership");
  yield* Console.log("PASS third-party claim: rejected during ownership planning");
});

if (import.meta.main) {
  const command = Command.make("check-federated-onepassword", {}, () =>
    Effect.gen(function* () {
      const op = yield* fixtureOp();
      yield* op.install;
      yield* assertLiveCommand(op);
      yield* op.reset;
      yield* checkFederatedOnePassword(op).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, op.spawner),
      );
    }),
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
