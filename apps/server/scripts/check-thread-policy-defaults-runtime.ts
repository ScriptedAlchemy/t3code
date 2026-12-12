#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  CommandId,
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2Command,
  type ThreadPolicySelection,
} from "@t3tools/contracts";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { FeatureThreadKindDeclaration } from "@t3tools/plugin-api/feature-thread-policy";
import {
  threadPolicyDeclaration,
  threadPolicyIdentity,
  threadPolicyRelease,
} from "@t3tools/plugin-thread-context/thread-policy-metadata";
import { clearProjectSettingsOverrides } from "@t3tools/shared/projectSettings";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { acquireThreadPolicyArtifacts } from "../../../packages/plugin-thread-context/scripts/artifacts.ts";
import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as ServerConfig from "../src/config.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import { makeControlledProvider } from "../src/orchestration-v2/testkit/ControlledProvider.ts";
import * as ProviderReplayHarness from "../src/orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as DomainRegistry from "../src/plugins/DomainRegistry.ts";
import * as DomainStore from "../src/plugins/DomainStore.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";
import * as TaskRegistry from "../src/plugins/TaskRegistry.ts";
import * as ThreadPolicyRegistry from "../src/plugins/ThreadPolicyRegistry.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";
import * as ServerSettings from "../src/serverSettings.ts";

class ThreadPolicyDefaultsProofError extends Schema.TaggedError<
  ThreadPolicyDefaultsProofError,
  { readonly brand: unique symbol }
>()("ThreadPolicyDefaultsProofError", { stage: Schema.String, cause: Schema.Defect() }) {}

const assert = (stage: string, check: () => void) =>
  Effect.try({
    try: check,
    catch: (cause) => new ThreadPolicyDefaultsProofError({ stage, cause }),
  });

const environmentId = EnvironmentId.make("thread-policy-defaults-environment");
const projectId = ProjectId.make("thread-policy-defaults-project");
const providerInstanceId = ProviderInstanceId.make("thread-policy-defaults-provider");
const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
const id = (name: string) => ThreadId.make(`thread-policy-defaults:${name}`);
const selection = (label: string): ThreadPolicySelection => ({
  kind: {
    pluginId: threadPolicyIdentity.pluginId,
    localId: threadPolicyDeclaration.localId,
    contractVersion: threadPolicyDeclaration.contractVersion,
  },
  configVersion: 1,
  config: { label },
});
const environmentSelection = selection("Environment review");
const projectSelection = selection("Project review");
const explicitSelection = selection("Explicit review");
const laterSelection = selection("Later environment review");

function runtimeLayer(
  filename: string,
  home: string,
  release: FeaturePluginRelease | undefined,
  loader: FeatureRuntime.FeatureRemoteLoader,
  providerLayer: Layer.Layer<ProviderAdapterRegistry.ProviderAdapterRegistryV2>,
  distributionDefault?: ThreadPolicySelection,
) {
  const database = SqlitePersistence.layerFromPath(filename).pipe(
    Layer.provide(NodeServices.layer),
  );
  const stores = Layer.mergeAll(
    DomainStore.layer,
    FeatureStateStore.layer,
    ProjectStore.layer,
    ProjectionStore.layer,
  ).pipe(Layer.provide(Layer.merge(database, NodeCrypto.layer)));
  const infrastructure = Layer.mergeAll(
    stores,
    DomainRegistry.layer,
    TaskRegistry.layer,
    ThreadPolicyRegistry.layer,
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  );
  const feature = FeatureRuntime.layerFromSelectionWithDomains(
    {
      format: distributionDefault === undefined ? 1 : 2,
      plugins: release === undefined ? [] : [{ enabled: true, release }],
      ...(distributionDefault === undefined
        ? {}
        : { defaultThreadPolicySelection: distributionDefault }),
    },
    loader,
  ).pipe(Layer.provideMerge(infrastructure), Layer.provide(SecureRandom.layerWebCrypto));
  const settings = ServerSettings.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(database),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), home)),
    Layer.provide(SecureRandom.layerWebCrypto),
    Layer.provide(NodeServices.layer),
  );
  return Layer.unwrap(
    Effect.map(ServerSettings.ServerSettingsService, (serverSettings) =>
      ProviderReplayHarness.layerWithRegistry(
        { name: "emitted-thread-policy-defaults" },
        providerLayer,
        {
          databaseLayer: database,
          runEffectWorker: false,
          runContinuationWorker: false,
          serverSettings,
        },
      ),
    ),
  ).pipe(Layer.provideMerge(settings), Layer.provideMerge(feature));
}

const seedProject = Effect.fn("ThreadPolicyDefaultsProof.seedProject")(function* (
  workspaceRoot: string,
) {
  const sink = yield* EventSink.EventSinkV2;
  const commandId = CommandId.make("thread-policy-defaults:create-project");
  yield* sink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.create",
    acceptedAt: now,
    event: {
      eventId: EventId.make("thread-policy-defaults:project-created"),
      aggregateKind: "project",
      aggregateId: projectId,
      commandId,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      occurredAt: DateTime.formatIso(now),
      type: "project.created",
      payload: {
        projectId,
        title: "Thread policy defaults proof",
        workspaceRoot,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
      },
    },
  });
});

const threadCreateCommand = (
  name: string,
  policySelection?: ThreadPolicySelection,
): Extract<OrchestrationV2Command, { type: "thread.create" }> => {
  const threadId = id(name);
  return {
    type: "thread.create",
    commandId: CommandId.make(`${threadId}:create`),
    threadId,
    projectId,
    createdBy: "user",
    creationSource: "web",
    title: "Default policy proof",
    modelSelection: { instanceId: providerInstanceId, model: "fixture" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    ...(policySelection === undefined ? {} : { policySelection }),
  };
};

const createThread = Effect.fn("ThreadPolicyDefaultsProof.createThread")(function* (
  name: string,
  policySelection?: ThreadPolicySelection,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const command = threadCreateCommand(name, policySelection);
  yield* orchestrator.dispatch(command);
  return yield* orchestrator.getThreadPolicy({ threadId: command.threadId });
});

const inheritProject = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  yield* settings.updateSettings({
    projectSettingsOverrides: {
      [projectId]: clearProjectSettingsOverrides(yield* settings.getSettings, projectId, [
        "defaultThreadPolicySelection",
      ]),
    },
  });
});

export const checkThreadPolicyDefaultsRuntime = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-policy-defaults-" });
  const filename = path.join(home, "statev2.sqlite");
  const starts = yield* Ref.make(0);
  const provider = yield* makeControlledProvider(providerInstanceId, {
    beforeStart: () => Ref.update(starts, (count) => count + 1),
  });
  const artifact = yield* acquireThreadPolicyArtifacts(0);
  const release = threadPolicyRelease(artifact.entry);
  let remote: typeof import("@t3tools/plugin-thread-context/thread-policy-server") | undefined;
  const loader: FeatureRuntime.FeatureRemoteLoader = async (selected) => {
    const loaded = await loadNodePluginArtifact(
      {
        pluginId: selected.pluginId,
        releaseId: selected.releaseId,
        artifact: selected.artifacts.node,
      },
      featureNodeShares,
    );
    remote = loaded as typeof import("@t3tools/plugin-thread-context/thread-policy-server");
    return loaded;
  };

  const settingsPath = yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const config = yield* ServerConfig.ServerConfig;
    yield* seedProject(home);
    const baseline = yield* createThread("no-plugin");
    yield* assert("ordinary-creation-with-no-plugins", () => {
      NodeAssert.deepStrictEqual(runtime.catalog, []);
      NodeAssert.equal(remote, undefined);
      NodeAssert.deepStrictEqual(baseline.binding, BUILTIN_CHAT_POLICY_BINDING);
    });
    return config.settingsPath;
  }).pipe(
    Effect.provide(Layer.fresh(runtimeLayer(filename, home, undefined, loader, provider.layer))),
    Effect.scoped,
  );

  yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const settings = yield* ServerSettings.ServerSettingsService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* assert("emitted-kind-uses-host-public-modules", () => {
      NodeAssert.equal(runtime.catalog[0]?.available, true);
      NodeAssert.equal(
        remote?.runtimeIdentity.FeatureThreadKindDeclaration,
        FeatureThreadKindDeclaration,
      );
      NodeAssert.equal(remote?.runtimeIdentity.effectGen, Effect.gen);
      NodeAssert.equal(remote?.runtimeIdentity.schemaStruct, Schema.Struct);
    });
    yield* settings.updateSettings({ defaultThreadPolicySelection: environmentSelection });
    const environment = yield* createThread("environment");
    yield* settings.updateSettings({
      projectSettingsOverrides: { [projectId]: { defaultThreadPolicySelection: projectSelection } },
    });
    const project = yield* createThread("project");
    const explicit = yield* createThread("explicit", explicitSelection);
    const explicitBuiltin = yield* createThread("explicit-builtin", BUILTIN_CHAT_POLICY_BINDING);
    yield* settings.updateSettings({
      projectSettingsOverrides: { [projectId]: { defaultThreadPolicySelection: null } },
    });
    const projectBuiltin = yield* createThread("project-builtin");
    yield* inheritProject;
    const inherited = yield* createThread("inherited-again");
    yield* settings.updateSettings({ defaultThreadPolicySelection: laterSelection });
    const unchanged = yield* orchestrator.getThreadPolicy({ threadId: id("environment") });
    const original = yield* orchestrator.getThreadPolicy({ threadId: id("no-plugin") });
    yield* assert("defaults-have-one-time-precedence", () => {
      NodeAssert.deepStrictEqual(environment.binding, { ...environmentSelection, revision: 1 });
      NodeAssert.deepStrictEqual(project.binding, { ...projectSelection, revision: 1 });
      NodeAssert.deepStrictEqual(explicit.binding, { ...explicitSelection, revision: 1 });
      NodeAssert.deepStrictEqual(explicitBuiltin.binding, BUILTIN_CHAT_POLICY_BINDING);
      NodeAssert.deepStrictEqual(projectBuiltin.binding, BUILTIN_CHAT_POLICY_BINDING);
      NodeAssert.deepStrictEqual(inherited.binding, { ...environmentSelection, revision: 1 });
      NodeAssert.deepStrictEqual(unchanged.binding, { ...environmentSelection, revision: 1 });
      NodeAssert.equal(unchanged.history.entries.length, 1);
      NodeAssert.deepStrictEqual(original.binding, BUILTIN_CHAT_POLICY_BINDING);
    });
  }).pipe(
    Effect.provide(Layer.fresh(runtimeLayer(filename, home, release, loader, provider.layer))),
    Effect.scoped,
  );

  yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const settings = yield* ServerSettings.ServerSettingsService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* ProjectionStore.ProjectionStoreV2;
    const saved = yield* settings.getSettings;
    const existing = yield* orchestrator.getThreadPolicy({ threadId: id("project") });
    const unavailable = yield* createThread("unavailable").pipe(Effect.result);
    const absent = yield* projection.getThread(id("unavailable")).pipe(Effect.result);
    const explicitBuiltin = yield* createThread(
      "unavailable-explicit",
      BUILTIN_CHAT_POLICY_BINDING,
    );
    yield* settings.updateSettings({
      projectSettingsOverrides: { [projectId]: { defaultThreadPolicySelection: null } },
    });
    const projectBuiltin = yield* createThread("unavailable-project-builtin");
    yield* assert("reopened-default-refuses-missing-code-without-fallback", () => {
      NodeAssert.equal(runtime.catalog[0]?.available, false);
      NodeAssert.deepStrictEqual(saved.defaultThreadPolicySelection, laterSelection);
      NodeAssert.deepStrictEqual(existing.binding, { ...projectSelection, revision: 1 });
      NodeAssert.deepStrictEqual(existing.availability, {
        available: false,
        reason: "unavailable",
      });
      NodeAssert.equal(Result.isFailure(unavailable), true);
      if (Result.isFailure(unavailable)) {
        NodeAssert.equal(unavailable.failure._tag, "ThreadPolicyRefusal");
        if (unavailable.failure._tag === "ThreadPolicyRefusal")
          NodeAssert.equal(unavailable.failure.reason, "unavailable");
      }
      NodeAssert.equal(Result.isFailure(absent), true);
      NodeAssert.deepStrictEqual(explicitBuiltin.binding, BUILTIN_CHAT_POLICY_BINDING);
      NodeAssert.deepStrictEqual(projectBuiltin.binding, BUILTIN_CHAT_POLICY_BINDING);
    });
    yield* inheritProject;
  }).pipe(
    Effect.provide(
      Layer.fresh(
        runtimeLayer(
          filename,
          home,
          release,
          async () => {
            throw new Error("The proof intentionally makes the configured artifact unavailable.");
          },
          provider.layer,
        ),
      ),
    ),
    Effect.scoped,
  );

  const savedSettings = yield* fs.readFileString(settingsPath);
  yield* fs.writeFileString(settingsPath, "{invalid-json");
  yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* ProjectionStore.ProjectionStoreV2;
    const malformed = yield* createThread("malformed-settings").pipe(Effect.result);
    const absent = yield* projection.getThread(id("malformed-settings")).pipe(Effect.result);
    const existing = yield* orchestrator.getThreadPolicy({ threadId: id("environment") });
    yield* assert("malformed-persisted-settings-refuse-new-inheritance", () => {
      NodeAssert.equal(runtime.catalog[0]?.available, true);
      NodeAssert.equal(Result.isFailure(malformed), true);
      if (Result.isFailure(malformed)) {
        NodeAssert.equal(malformed.failure._tag, "ThreadPolicyRefusal");
        if (malformed.failure._tag === "ThreadPolicyRefusal")
          NodeAssert.equal(malformed.failure.reason, "unavailable");
      }
      NodeAssert.equal(Result.isFailure(absent), true);
      NodeAssert.deepStrictEqual(existing.binding, { ...environmentSelection, revision: 1 });
    });
  }).pipe(
    Effect.provide(Layer.fresh(runtimeLayer(filename, home, release, loader, provider.layer))),
    Effect.scoped,
    Effect.ensuring(fs.writeFileString(settingsPath, savedSettings).pipe(Effect.orDie)),
  );

  yield* Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const restored = yield* createThread("restored");
    const original = yield* orchestrator.getThreadPolicy({ threadId: id("environment") });
    yield* settings.updateSettings({
      defaultThreadPolicySelection: { ...laterSelection, config: { label: 12 } },
    });
    const invalid = yield* createThread("invalid-config").pipe(Effect.result);
    yield* assert("restored-artifact-validates-new-defaults-without-rebinding", () => {
      NodeAssert.deepStrictEqual(restored.binding, { ...laterSelection, revision: 1 });
      NodeAssert.deepStrictEqual(original.binding, { ...environmentSelection, revision: 1 });
      NodeAssert.equal(original.history.entries.length, 1);
      NodeAssert.equal(Result.isFailure(invalid), true);
      if (Result.isFailure(invalid)) {
        NodeAssert.equal(invalid.failure._tag, "ThreadPolicyRefusal");
        if (invalid.failure._tag === "ThreadPolicyRefusal")
          NodeAssert.equal(invalid.failure.reason, "invalid-config");
      }
    });
    yield* settings.updateSettings({ defaultThreadPolicySelection: null });
    const reset = yield* createThread("environment-builtin");
    yield* assert("explicit-environment-reset", () => {
      NodeAssert.deepStrictEqual(reset.binding, BUILTIN_CHAT_POLICY_BINDING);
    });
  }).pipe(
    Effect.provide(Layer.fresh(runtimeLayer(filename, home, release, loader, provider.layer))),
    Effect.scoped,
  );

  const distributionDefault = selection("Distribution review");
  const inheritedCommand = threadCreateCommand("distribution-selected");
  const accepted = yield* Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* settings.updateSettings({ defaultThreadPolicySelection: "distribution" });
    const receipt = yield* orchestrator.dispatch(inheritedCommand);
    const inherited = yield* orchestrator.getThreadPolicy({ threadId: inheritedCommand.threadId });
    yield* settings.updateSettings({ defaultAutoPull: true });
    yield* assert("distribution-default-resolves-through-emitted-artifact", () => {
      NodeAssert.deepStrictEqual(inherited.binding, { ...distributionDefault, revision: 1 });
      NodeAssert.equal(receipt.replayed, undefined);
    });
    return receipt;
  }).pipe(
    Effect.provide(
      Layer.fresh(
        runtimeLayer(filename, home, release, loader, provider.layer, distributionDefault),
      ),
    ),
    Effect.scoped,
  );
  const replacementDefault = selection("Updated distribution review");
  yield* Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const saved = yield* settings.getSettings;
    const inherited = yield* createThread("distribution-after-restart");
    const existing = yield* orchestrator.getThreadPolicy({ threadId: id("distribution-selected") });
    yield* assert("distribution-updates-affect-new-inherited-bindings-only", () => {
      NodeAssert.equal(saved.defaultThreadPolicySelection, "distribution");
      NodeAssert.deepStrictEqual(inherited.binding, { ...replacementDefault, revision: 1 });
      NodeAssert.deepStrictEqual(existing.binding, { ...distributionDefault, revision: 1 });
      NodeAssert.equal(existing.history.entries.length, 1);
    });
  }).pipe(
    Effect.provide(
      Layer.fresh(
        runtimeLayer(filename, home, release, loader, provider.layer, replacementDefault),
      ),
    ),
    Effect.scoped,
  );
  yield* Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const refusal = yield* createThread("distribution-unavailable").pipe(Effect.flip);
    const replay = yield* orchestrator.dispatch(inheritedCommand);
    const existing = yield* orchestrator.getThreadPolicy({ threadId: inheritedCommand.threadId });
    const explicit = yield* createThread(
      "distribution-unavailable-builtin",
      BUILTIN_CHAT_POLICY_BINDING,
    );
    const absent = yield* orchestrator.getThreadShell(id("distribution-unavailable"));
    yield* assert("missing-distribution-default-refuses-creation-and-preserves-replay", () => {
      NodeAssert.equal(refusal._tag, "ThreadPolicyRefusal");
      if (refusal._tag === "ThreadPolicyRefusal") NodeAssert.equal(refusal.reason, "unavailable");
      NodeAssert.equal(absent, null);
      NodeAssert.equal(replay.replayed, true);
      NodeAssert.equal(replay.sequence, accepted.sequence);
      NodeAssert.deepStrictEqual(existing.binding, { ...distributionDefault, revision: 1 });
      NodeAssert.deepStrictEqual(explicit.binding, BUILTIN_CHAT_POLICY_BINDING);
    });
  }).pipe(
    Effect.provide(Layer.fresh(runtimeLayer(filename, home, undefined, loader, provider.layer))),
    Effect.scoped,
  );

  const started = yield* Ref.get(starts);
  yield* assert("no-provider-dispatch", () => NodeAssert.equal(started, 0));
  yield* Console.log(
    "Emitted thread-policy defaults: no-plugin ordinary chat, persisted environment/project precedence and explicit overrides, project inheritance/reset, revision-1 binding persistence without retroactive rebinding, missing-code refusal and explicit built-in escape, malformed saved-settings refusal, restored artifact configuration validation, and opt-in distribution defaults with preserved bindings and receipts across reopened settings and SQLite passed. No provider or model call was made.",
  );
});

const command = Command.make(
  "check-thread-policy-defaults-runtime",
  {},
  () => checkThreadPolicyDefaultsRuntime,
);
if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer)),
    NodeRuntime.runMain,
  );
}
