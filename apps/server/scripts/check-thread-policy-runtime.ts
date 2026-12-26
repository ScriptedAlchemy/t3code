#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import type { ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  THREAD_POLICY_HISTORY_MAX_BYTES,
  ThreadPolicyRefusal,
  type ThreadPolicySelection,
} from "@t3tools/contracts/threadPolicy";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { FeatureThreadKindDeclaration } from "@t3tools/plugin-api/feature-thread-policy";
import {
  threadPolicyDeclaration,
  threadPolicyIdentity,
  threadPolicyRelease,
} from "@t3tools/plugin-thread-context/thread-policy-metadata";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { acquireThreadContextArtifacts } from "../../../examples/plugin-thread-context/scripts/artifacts.ts";
import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as ServerConfig from "../src/config.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";
import * as ThreadPolicyRegistry from "../src/plugins/ThreadPolicyRegistry.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";

const isThreadPolicyRefusal = Schema.is(ThreadPolicyRefusal);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const environmentId = EnvironmentId.make("policy-environment");
const projectId = ProjectId.make("policy-project");
const overridingProjectId = ProjectId.make("policy-overriding-project");
const threadId = ThreadId.make("policy-thread");
const ordinaryId = ThreadId.make("ordinary-thread");
const forkId = ThreadId.make("policy-fork");
const instanceId = ProviderInstanceId.make("policy-provider");
const selection = (label: string): ThreadPolicySelection => ({
  kind: {
    pluginId: threadPolicyIdentity.pluginId,
    localId: threadPolicyDeclaration.localId,
    contractVersion: threadPolicyDeclaration.contractVersion,
  },
  configVersion: threadPolicyDeclaration.configVersion,
  config: { label },
});
const scope = (id: ThreadId, project = projectId) => ({
  environmentId,
  projectId: project,
  threadId: id,
});
const read = [AuthOrchestrationReadScope];
const operate = [AuthOrchestrationOperateScope];
const rebind = {
  scope: scope(threadId),
  commandId: CommandId.make("change-label"),
  expectedBindingRevision: 1,
  selection: selection("Reviewed"),
};

const load = async (release: FeaturePluginRelease) => {
  const remote = (await loadNodePluginArtifact(
    { pluginId: release.pluginId, releaseId: release.releaseId, artifact: release.artifacts.node },
    featureNodeShares,
  )) as typeof import("../../../examples/plugin-thread-context/src/threadPolicyServer.ts");
  NodeAssert.equal(
    remote.runtimeIdentity.FeatureThreadKindDeclaration,
    FeatureThreadKindDeclaration,
  );
  NodeAssert.equal(remote.runtimeIdentity.effectGen, Effect.gen);
  NodeAssert.equal(remote.runtimeIdentity.schemaStruct, Schema.Struct);
  return remote;
};

interface DeclaredDefault {
  readonly policy: ThreadPolicySelection;
  /** Holds the settings file the server reads at each start. */
  readonly settingsRoot: string;
}

const settingsIn = (root: string) =>
  ServerSettings.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provide(ServerConfig.layerTest(process.cwd(), root)),
    Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    Layer.orDie,
  );

function host(
  filename: string,
  release: FeaturePluginRelease,
  loader: FeatureRuntime.FeatureRemoteLoader = load,
  declared?: DeclaredDefault,
) {
  const database = SqlitePersistence.layerFromPath(filename).pipe(
    Layer.provide(NodeServices.layer),
  );
  const activation = FeatureRuntime.layerFromSelection(
    {
      format: declared ? 2 : 1,
      plugins: [{ enabled: true, release }],
      ...(declared && { defaultThreadPolicySelection: declared.policy }),
    },
    loader,
  ).pipe(
    Layer.provide(
      Layer.mergeAll(FeatureStateStore.layer, ProjectStore.layer, ProjectionStore.layer),
    ),
    Layer.provide(database),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(SecureRandom.layerWebCrypto),
  );
  const adapters = ProviderAdapterRegistry.layerSingle({
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("Unexpected provider session"),
  });
  const orchestration = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-policy" },
    adapters,
    {
      databaseLayer: database,
      runEffectWorker: false,
      ...(declared && { serverSettings: settingsIn(declared.settingsRoot) }),
    },
  );
  return Layer.fresh(
    Layer.merge(activation, orchestration).pipe(
      Layer.provideMerge(ThreadPolicyRegistry.layer),
      Layer.provideMerge(
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
    ),
  );
}

const create = (id: ThreadId, policySelection?: ThreadPolicySelection, project = projectId) =>
  ({
    type: "thread.create",
    commandId: CommandId.make(id + ":create"),
    threadId: id,
    projectId: project,
    createdBy: "user",
    creationSource: "web",
    title: "Policy check",
    modelSelection: { instanceId, model: "offline" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    ...(policySelection && { policySelection }),
  }) satisfies OrchestrationV2Command;
const createProject = Effect.fn("createProject")(function* (id: ProjectId) {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const commandId = CommandId.make(id + ":create");
  yield* sink.commitProjectCommand({
    commandId,
    projectId: id,
    commandType: "project.create",
    acceptedAt: now,
    event: {
      eventId: EventId.make(id + ":created"),
      aggregateKind: "project",
      aggregateId: id,
      commandId,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      occurredAt: DateTime.formatIso(now),
      type: "project.created",
      payload: {
        projectId: id,
        title: "Thread policy proof",
        workspaceRoot: "/fixture",
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
      },
    },
  });
});

const verifyHistory = Effect.gen(function* () {
  const api = yield* Orchestrator.OrchestratorV2;
  const request = { scope: scope(forkId) };
  const fork = yield* api.getScopedThreadPolicy(request, read);
  NodeAssert.deepStrictEqual(
    fork.history.entries.map(({ binding }) => binding),
    [{ ...rebind.selection, revision: 1 }],
  );
  for (const revision of [2, 3, 4, 5]) {
    yield* api.rebindThreadPolicy(
      {
        ...request,
        commandId: CommandId.make("change-fork-" + revision),
        expectedBindingRevision: revision - 1,
        selection: selection("界".repeat(21840) + revision),
      },
      operate,
    );
  }
  const page = yield* api.getScopedThreadPolicy(request, read);
  NodeAssert.ok(Buffer.byteLength(encodeJson(page.history)) <= THREAD_POLICY_HISTORY_MAX_BYTES);
  NodeAssert.deepStrictEqual(
    page.history.entries.map(({ binding }) => binding.revision),
    [5, 4, 3],
  );
  NodeAssert.equal(page.history.nextBeforeRevision, 3);
  const older = yield* api.getScopedThreadPolicy({ ...request, beforeRevision: 3, limit: 1 }, read);
  NodeAssert.equal(older.history.entries.length, 1);
  NodeAssert.equal(older.history.nextBeforeRevision, 2);
  NodeAssert.equal(older.binding.revision, 5);
  NodeAssert.doesNotMatch(encodeJson(yield* api.getThreadShell(forkId)), /界/);
  NodeAssert.doesNotMatch(encodeJson(yield* api.getThreadProjection(forkId)), /界/);
});

const offline = () => Promise.reject(new Error("Fixture offline"));

/** Its first activation fails, so the host offers a retry. */
const failsOnce: FeatureRuntime.FeatureRemoteLoader = async (release) => {
  const { featurePlugin } = await load(release);
  let failed = false;
  const activate = Effect.suspend(() => {
    if (failed) return featurePlugin.activate;
    failed = true;
    return Effect.die("Fixture failure");
  });
  return { featurePlugin: { ...featurePlugin, activate } };
};

const checkDeclaredDefault = Effect.fn("checkDeclaredDefault")(function* (
  root: string,
  release: FeaturePluginRelease,
) {
  const path = yield* Path.Path;
  const filename = path.join(root, "declared-default.sqlite");
  const settingsRoot = path.join(root, "settings");
  const start = (label: string, loader?: FeatureRuntime.FeatureRemoteLoader) =>
    host(filename, release, loader, { policy: selection(label), settingsRoot });
  const first = ThreadId.make("inherits-first");
  const policyOf = (id: ThreadId, project = projectId) =>
    Orchestrator.OrchestratorV2.use((api) =>
      api.getScopedThreadPolicy({ scope: scope(id, project) }, read),
    );
  const reportsAvailable = FeatureRuntime.FeatureRuntime.use(
    (runtime) => runtime.distributionThreadPolicyDefaultAvailable,
  );
  const accepted: Array<{ id: ThreadId; project: ProjectId; label: string }> = [];
  const accepts = Effect.fn("accepts")(function* (
    command: ReturnType<typeof create>,
    label: string,
  ) {
    yield* Orchestrator.OrchestratorV2.use((api) => api.dispatch(command));
    accepted.push({ id: command.threadId, project: command.projectId, label });
    const { binding } = yield* policyOf(command.threadId, command.projectId);
    NodeAssert.deepStrictEqual(binding, { ...selection(label), revision: 1 });
  });
  const refusesUnavailable = Effect.fn("refusesUnavailable")(function* (
    command: ReturnType<typeof create>,
  ) {
    const api = yield* Orchestrator.OrchestratorV2;
    const refused = yield* api.dispatch(command).pipe(Effect.flip);
    NodeAssert.equal(refused._tag === "ThreadPolicyRefusal" && refused.reason, "unavailable");
    NodeAssert.equal(yield* api.getThreadShell(command.threadId), null);
  });
  /** Every accepted thread still has only the binding it was created with. */
  const verifyKept = Effect.fn("verifyKept")(function* (available: boolean) {
    for (const { id, project, label } of accepted) {
      const state = yield* policyOf(id, project);
      NodeAssert.deepStrictEqual(
        state.history.entries.map(({ binding }) => binding),
        [{ ...selection(label), revision: 1 }],
      );
      NodeAssert.equal(state.availability.available, available);
    }
  });
  /** One new thread for each place a policy can come from. */
  const createEach = (phase: string) => {
    const id = (source: string) => ThreadId.make(`${phase}-${source}`);
    return {
      inherited: create(id("inherited")),
      project: create(id("project"), undefined, overridingProjectId),
      explicit: create(id("explicit"), selection("Explicit"), overridingProjectId),
    };
  };
  const settingsFile = settingsIn(settingsRoot);
  const updateSettings = (patch: ServerSettingsPatch) =>
    ServerSettings.ServerSettingsService.use((settings) => settings.updateSettings(patch));

  yield* Effect.gen(function* () {
    yield* createProject(projectId);
    yield* createProject(overridingProjectId);
    yield* updateSettings({
      defaultThreadPolicySelection: "distribution",
      projectSettingsOverrides: {
        [overridingProjectId]: { defaultThreadPolicySelection: selection("Project") },
      },
    });
    NodeAssert.equal(yield* reportsAvailable, true);
    yield* accepts(create(first), "Declared");
    const { project, explicit } = createEach("declared");
    yield* accepts(project, "Project");
    yield* accepts(explicit, "Explicit");
  }).pipe(Effect.provide(Layer.merge(start("Declared"), settingsFile)), Effect.scoped);

  yield* Effect.gen(function* () {
    NodeAssert.equal(yield* reportsAvailable, false);
    yield* refusesUnavailable(create(ThreadId.make("inherits-none")));
    yield* verifyKept(false);
    const { catalogChanges, retry } = yield* FeatureRuntime.FeatureRuntime;
    const settled = (matches: (plugin: ServerFeaturePlugin) => boolean) =>
      catalogChanges.pipe(
        Stream.filter((catalog) => catalog.some(matches)),
        Stream.runHead,
      );
    yield* settled(({ startup }) => startup?.canRetry === true);
    NodeAssert.equal(yield* retry(release.pluginId), "started");
    yield* settled(({ available }) => available);
    NodeAssert.equal(yield* reportsAvailable, true);
    yield* accepts(create(ThreadId.make("inherits-retried")), "Declared");
    yield* verifyKept(true);
  }).pipe(Effect.provide(start("Declared", failsOnce)), Effect.scoped);

  yield* Effect.gen(function* () {
    const changed = createEach("changed");
    yield* accepts(changed.inherited, "Changed");
    yield* accepts(changed.project, "Project");
    yield* accepts(changed.explicit, "Explicit");
    yield* updateSettings({ defaultThreadPolicySelection: selection("Environment") });
    const environment = createEach("environment");
    yield* accepts(environment.inherited, "Environment");
    yield* accepts(environment.project, "Project");
    yield* accepts(environment.explicit, "Explicit");
    yield* verifyKept(true);
  }).pipe(Effect.provide(Layer.merge(start("Changed"), settingsFile)), Effect.scoped);

  const interrupted = createEach("interrupted");
  yield* Effect.gen(function* () {
    NodeAssert.equal(yield* reportsAvailable, false);
    yield* verifyKept(false);
    yield* Effect.forEach(Object.values(interrupted), refusesUnavailable);
  }).pipe(Effect.provide(start("Changed", offline)), Effect.scoped);

  yield* Effect.gen(function* () {
    NodeAssert.equal(yield* reportsAvailable, true);
    yield* verifyKept(true);
    yield* accepts(interrupted.inherited, "Environment");
    yield* accepts(interrupted.project, "Project");
    yield* accepts(interrupted.explicit, "Explicit");
  }).pipe(Effect.provide(start("Changed")), Effect.scoped);
});

export const checkThreadPolicyRuntime = Effect.gen(function* () {
  const { entry } = yield* acquireThreadContextArtifacts(0, "thread-policy-node");
  const release = threadPolicyRelease(entry);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-policy-" });
  const filename = path.join(root, "statev2.sqlite");
  const { retired, accepted, history } = yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const registry = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
    const api = yield* Orchestrator.OrchestratorV2;
    NodeAssert.equal(runtime.catalog[0]?.available, true);
    NodeAssert.deepStrictEqual(runtime.catalog[0]?.threadKinds, [threadPolicyDeclaration]);
    yield* createProject(projectId);
    yield* api.dispatch(create(ordinaryId));
    const ordinary = yield* api.getScopedThreadPolicy({ scope: scope(ordinaryId) }, read);
    NodeAssert.deepStrictEqual(ordinary.binding, BUILTIN_CHAT_POLICY_BINDING);
    const initial = selection("Review");
    yield* api.dispatch(create(threadId, initial));
    const invalid = yield* api
      .dispatch(
        create(ThreadId.make("invalid"), {
          ...initial,
          config: { label: 4 },
        }),
      )
      .pipe(Effect.flip);
    NodeAssert.equal(invalid._tag === "ThreadPolicyRefusal" && invalid.reason, "invalid-config");
    const incompatible = yield* api
      .dispatch(create(ThreadId.make("incompatible"), { ...initial, configVersion: 2 }))
      .pipe(Effect.flip);
    NodeAssert.equal(
      incompatible._tag === "ThreadPolicyRefusal" && incompatible.reason,
      "incompatible",
    );
    const accepted = yield* api.rebindThreadPolicy(rebind, operate);
    NodeAssert.deepStrictEqual(accepted.binding, { ...rebind.selection, revision: 2 });
    const stale = yield* api
      .rebindThreadPolicy(
        {
          ...rebind,
          commandId: CommandId.make("stale-revision"),
        },
        operate,
      )
      .pipe(Effect.flip);
    NodeAssert.equal(stale.refusal?.reason, "stale-binding");
    yield* api.dispatch({
      type: "thread.fork",
      sourceThreadId: threadId,
      targetThreadId: forkId,
      sourcePoint: { type: "latest_stable" },
      sideChat: true,
      commandId: CommandId.make("fork-review"),
      createdBy: "user",
      creationSource: "web",
    });
    yield* verifyHistory;
    const state = yield* api.getScopedThreadPolicy({ scope: rebind.scope }, read);
    NodeAssert.deepStrictEqual(
      state.history.entries.map(({ binding }) => binding),
      [accepted.binding, { ...initial, revision: 1 }],
    );
    const retired = yield* registry.resolve(state.binding);
    NodeAssert.equal(retired.generation, runtime.catalog[0]?.generation);
    return { retired, accepted, history: state.history };
  }).pipe(Effect.provide(host(filename, release)), Effect.scoped);

  NodeAssert.equal(retired.isCurrent(), false);
  yield* Effect.gen(function* () {
    const api = yield* Orchestrator.OrchestratorV2;
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    NodeAssert.equal(runtime.catalog[0]?.available, false);
    NodeAssert.deepStrictEqual(runtime.catalog[0]?.threadKinds, [threadPolicyDeclaration]);
    const state = yield* api.getScopedThreadPolicy({ scope: rebind.scope }, read);
    NodeAssert.deepStrictEqual(state.availability, { available: false, reason: "unavailable" });
    NodeAssert.deepStrictEqual(state.history, history);
    NodeAssert.deepStrictEqual(state.binding, accepted.binding);
    NodeAssert.deepStrictEqual(yield* api.rebindThreadPolicy(rebind, operate), {
      ...accepted,
      replayed: true,
    });
    const refused = yield* api
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("missing-policy"),
        threadId,
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make("missing-policy-message"),
        text: "Review the changes",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      })
      .pipe(Effect.flip);
    NodeAssert.equal(refused._tag === "ThreadPolicyRefusal" && refused.reason, "unavailable");
    NodeAssert.equal((yield* api.getThreadProjection(threadId)).messages.length, 0);
  }).pipe(Effect.provide(host(filename, release, offline)), Effect.scoped);

  yield* Effect.gen(function* () {
    const api = yield* Orchestrator.OrchestratorV2;
    const registry = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
    const state = yield* api.getScopedThreadPolicy({ scope: rebind.scope }, read);
    NodeAssert.deepStrictEqual(state.availability, { available: true });
    NodeAssert.deepStrictEqual(state.history, history);
    const restored = yield* registry.resolve(state.binding);
    NodeAssert.notEqual(restored.generation, retired.generation);
    NodeAssert.equal(restored.isCurrent(), true);
    NodeAssert.deepStrictEqual(restored.binding, retired.binding);
    const sink = yield* EventSink.EventSinkV2;
    const before = yield* sink.latestSequence({ threadId });
    const stale = yield* sink
      .writeWithEffects({
        threadPolicyPins: [{ threadId, pin: retired }],
        events: [
          {
            id: EventId.make("retired-generation"),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: yield* DateTime.now,
            payload: { ...(yield* api.getThreadProjection(threadId)).thread, title: "Retired" },
          },
        ],
        effects: [],
      })
      .pipe(Effect.flip);
    NodeAssert.ok(isThreadPolicyRefusal(stale.cause));
    NodeAssert.equal(stale.cause.reason, "unavailable");
    NodeAssert.equal(yield* sink.latestSequence({ threadId }), before);
    const changed = yield* api.rebindThreadPolicy(
      {
        ...rebind,
        expectedBindingRevision: 2,
        commandId: CommandId.make("restored"),
        selection: selection("Reopened"),
      },
      operate,
    );
    NodeAssert.equal(changed.binding.revision, 3);
  }).pipe(Effect.provide(host(filename, release)), Effect.scoped);

  yield* checkDeclaredDefault(root, release);

  yield* Console.log(
    "Thread policy passed. Verified emitted SDK identity, binding, fork, history, replay without code, restored activation, and explicit, project, environment and declared defaults across restart, a missing artifact and its return.",
  );
});

if (import.meta.main) {
  Command.run(
    Command.make("check-thread-policy-runtime", {}, () => checkThreadPolicyRuntime),
    {
      version: "0.0.0",
    },
  ).pipe(Effect.scoped, Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
