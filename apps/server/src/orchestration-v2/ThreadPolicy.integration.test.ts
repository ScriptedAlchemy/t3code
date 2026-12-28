import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunAttemptId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  type ThreadPolicyRebindRequest,
  type ThreadPolicySelection,
} from "@t3tools/contracts/threadPolicy";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import type {
  FeatureThreadDelegationInput,
  FeatureThreadDelegationRequest,
  FeatureThreadKindDeclaration,
} from "@t3tools/plugin-api/feature-thread-policy";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ContextCoordinator from "../plugins/ContextCoordinator.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import { makeControlledProvider } from "../../testkit/ControlledProvider.ts";
import { awaitProviderTurn, awaitRunStatus } from "../../testkit/ThreadPolicyChildWorkFixture.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ThreadPolicyRegistry from "../plugins/ThreadPolicyRegistry.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const builtin = { type: "builtin", localId: "chat", contractVersion: "1" } as const;
const declaration: FeatureThreadKindDeclaration = {
  localId: "review",
  contractVersion: "1",
  configVersion: 1,
  routing: builtin,
  continuation: builtin,
};
const budgetDeclaration: FeatureThreadKindDeclaration = {
  localId: "budget",
  contractVersion: "1",
  configVersion: 1,
  routing: builtin,
  continuation: builtin,
  delegation: { type: "plugin" },
};
const release = {
  format: 29,
  pluginId: "example/thread-policy-integration",
  releaseId: "policy-v1",
  hostApiVersion: "1",
  effectVersion: "4.1.6",
  reactVersion: "19.3.0",
  operations: [],
  contributions: [],
  threadKinds: [declaration, budgetDeclaration],
  artifacts: { node: { entry: "https://example.com/mf-manifest.json", expose: "./feature" } },
} satisfies FeaturePluginRelease;
const selection: ThreadPolicySelection = {
  kind: { pluginId: release.pluginId, localId: declaration.localId, contractVersion: "1" },
  configVersion: 1,
  config: { label: "Review" },
};
const budgetSelection: ThreadPolicySelection = {
  kind: { pluginId: release.pluginId, localId: budgetDeclaration.localId, contractVersion: "1" },
  configVersion: 1,
  config: { model: "worker-model", effort: "low" },
};
const BudgetConfig = Schema.Struct({ model: Schema.String, effort: Schema.String });
const decodeBudgetConfig = Schema.decodeUnknownSync(BudgetConfig);
// The same worker model on either account passes; anything else is refused, even if inherited.
const delegationsSeen: Array<FeatureThreadDelegationInput> = [];
const budgetPolicy = (input: FeatureThreadDelegationInput) => {
  delegationsSeen.push(input);
  const { model, effort } = decodeBudgetConfig(input.binding.config);
  const resolvedEffort = input.resolved.options.find((option) => option.id === "reasoningEffort");
  return input.resolved.model === model && resolvedEffort?.value === effort
    ? ({ type: "allow" } as const)
    : ({ type: "deny", reason: `Use ${model} at ${effort} effort.` } as const);
};
const environmentId = EnvironmentId.make("thread-policy-test-environment");
const projectId = ProjectId.make("thread-policy-project");
const modelSelection = {
  instanceId: ProviderInstanceId.make("policy-test-provider"),
  model: "policy-test-model",
};
const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process is started in these tests"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerRuntime = (
  name: string,
  settings?: ProviderReplayHarness.ProviderReplayLayerOptions["settings"],
  providers = ProviderAdapterRegistry.layerFromAdapters([adapter]),
  database: typeof SqlitePersistence.layerMemory = SqlitePersistence.layerMemory,
) =>
  ProviderReplayHarness.layerWithRegistry({ name }, providers, {
    databaseLayer: database,
    runEffectWorker: false,
    ...(settings && { settings }),
  }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        ThreadPolicyRegistry.layer,
        database,
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
    ),
  );

const createProject = Effect.fn("ThreadPolicy.integration.createProject")(function* (
  projectId: ProjectId,
) {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const occurredAt = DateTime.formatIso(now);
  const commandId = CommandId.make(projectId + ":create");
  yield* sink.commitProjectCommand({
    commandId,
    commandType: "project.create",
    projectId,
    acceptedAt: now,
    event: {
      eventId: EventId.make(projectId + ":created"),
      aggregateKind: "project",
      aggregateId: projectId,
      commandId,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      occurredAt,
      type: "project.created",
      payload: {
        projectId,
        title: projectId,
        workspaceRoot: "/fixture/" + projectId,
        defaultModelSelection: null,
        scripts: [],
        createdAt: occurredAt,
        updatedAt: occurredAt,
      },
    },
  });
});

const policyRead = (threadId: ThreadId, inProject = projectId) => ({
  scope: { environmentId, projectId: inProject, threadId },
});
const readScopes = [AuthOrchestrationReadScope];
const operateScopes = [AuthOrchestrationOperateScope];

/** Configures the selection and registers the kind as a feature activation would. */
const activate = Effect.fn("ThreadPolicy.integration.activate")(function* (
  defaultThreadPolicySelection?: ThreadPolicySelection,
) {
  const registry = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
  yield* registry.configure({
    format: 2,
    plugins: [{ enabled: true, release }],
    ...(defaultThreadPolicySelection && { defaultThreadPolicySelection }),
  });
  const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
    Scope.close(owned, Exit.void),
  );
  yield* registry
    .register({
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      generation: "generation-1",
      implementation: {
        declaration,
        config: Schema.NullOr(Schema.Struct({ label: Schema.String })),
      },
      isCurrent: () => true,
    })
    .pipe(Scope.provide(scope));
  yield* registry
    .register({
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      generation: "generation-1",
      implementation: {
        declaration: budgetDeclaration,
        config: BudgetConfig,
        delegation: budgetPolicy,
      },
      isCurrent: () => true,
    })
    .pipe(Scope.provide(scope));
  yield* registry.finish;
  return scope;
});

const create = (
  id: string,
  policySelection?: ThreadPolicySelection,
  inProject = projectId,
): Extract<OrchestrationV2Command, { type: "thread.create" }> => ({
  type: "thread.create",
  commandId: CommandId.make(`${id}:create`),
  threadId: ThreadId.make(id),
  projectId: inProject,
  createdBy: "user",
  creationSource: "web",
  title: "Thread policy integration",
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  ...(policySelection === undefined ? {} : { policySelection }),
});

const send = (
  threadId: ThreadId,
  id: string,
  dispatchMode: { readonly type: "defer_start" | "start_immediately" },
) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make(`${id}:send`),
    threadId,
    createdBy: "user",
    creationSource: "web",
    messageId: MessageId.make(`${id}:message`),
    text: "Run under the selected policy",
    attachments: [],
    dispatchMode,
  }) satisfies OrchestrationV2Command;

const refusalOf = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) =>
      error._tag === "ThreadPolicyRefusal" && "reason" in error ? error.reason : error._tag,
    ),
  );

it.effect("binds, rebinds and keeps history readable when the policy's plugin unloads", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const scope = yield* activate();
    yield* createProject(projectId);
    const ordinary = create("policy-ordinary");
    const custom = create("policy-custom", selection);
    yield* orchestrator.dispatch(ordinary);
    yield* orchestrator.dispatch(custom);
    assert.deepEqual((yield* orchestrator.getThreadProjection(custom.threadId)).thread.policy, {
      kind: selection.kind,
      configVersion: selection.configVersion,
      revision: 1,
    });
    assert.deepEqual(
      (yield* orchestrator.getScopedThreadPolicy(policyRead(custom.threadId), readScopes)).binding,
      {
        ...selection,
        revision: 1,
      },
    );
    assert.deepEqual(
      (yield* orchestrator.getScopedThreadPolicy(policyRead(ordinary.threadId), readScopes))
        .binding,
      BUILTIN_CHAT_POLICY_BINDING,
    );
    assert.equal(
      yield* refusalOf(
        orchestrator.dispatch(create("policy-invalid", { ...selection, config: { label: 4 } })),
      ),
      "invalid-config",
    );

    const missingGrant = yield* orchestrator
      .getScopedThreadPolicy(policyRead(custom.threadId), [])
      .pipe(Effect.flip);
    assert.equal(missingGrant.code, "forbidden");
    const wrongProject = yield* orchestrator
      .getScopedThreadPolicy(policyRead(custom.threadId, chatProject), readScopes)
      .pipe(Effect.flip);
    assert.equal(wrongProject.code, "invalid-scope");

    const rebind = {
      ...policyRead(ordinary.threadId),
      commandId: CommandId.make("policy-ordinary:rebind"),
      expectedBindingRevision: 1,
      selection: { ...selection, config: null },
    } satisfies ThreadPolicyRebindRequest;
    const denied = yield* orchestrator.rebindThreadPolicy(rebind, readScopes).pipe(Effect.flip);
    assert.equal(denied.code, "forbidden");
    const committed = yield* orchestrator.rebindThreadPolicy(rebind, operateScopes);
    assert.deepEqual(committed.binding, { ...rebind.selection, revision: 2 });
    const bound = yield* orchestrator.getScopedThreadPolicy(
      policyRead(ordinary.threadId),
      readScopes,
    );
    assert.deepEqual(bound.binding, committed.binding);
    assert.deepEqual(
      bound.history.entries.map((entry) => entry.binding.revision),
      [2, 1],
    );
    const stale = yield* orchestrator
      .rebindThreadPolicy(
        {
          ...rebind,
          commandId: CommandId.make("policy-ordinary:stale"),
          selection: BUILTIN_CHAT_POLICY_BINDING,
        },
        operateScopes,
      )
      .pipe(Effect.flip);
    assert.equal(stale.refusal?.reason, "stale-binding");

    yield* Scope.close(scope, Exit.void);
    const sql = yield* SqlClient.SqlClient;
    const [retained] = yield* sql<{ sequence: number }>`
      UPDATE orchestration_events SET event_type = 'thread.policy-bound',
        payload_json = ${JSON.stringify({
          previousBinding: BUILTIN_CHAT_POLICY_BINDING,
          binding: committed.binding,
        })}
      WHERE stream_id = ${ordinary.threadId} AND event_type = 'thread.policy-summary-bound'
      RETURNING sequence`;
    assert.isDefined(retained);
    const records = yield* orchestrator
      .streamDomainEventsFrom(retained!.sequence - 1)
      .pipe(Stream.take(1), Stream.runCollect);
    const [record] = records;
    assert.equal(record?.type, "thread.policy-summary-bound");
    if (record?.type !== "thread.policy-summary-bound")
      return yield* Effect.die("Missing retained event");
    assert.isNull(record.payload.config);
    const unavailable = yield* orchestrator.getScopedThreadPolicy(
      policyRead(ordinary.threadId),
      readScopes,
    );
    assert.deepEqual(unavailable.availability, { available: false, reason: "unavailable" });
    assert.deepEqual(unavailable.history, bound.history);
    assert.deepEqual(yield* orchestrator.rebindThreadPolicy(rebind, operateScopes), {
      ...committed,
      replayed: true,
    });
    assert.equal(
      yield* refusalOf(
        orchestrator.dispatch(
          send(ordinary.threadId, "policy-ordinary", { type: "start_immediately" }),
        ),
      ),
      "unavailable",
    );
    assert.isEmpty((yield* orchestrator.getThreadProjection(ordinary.threadId)).messages);

    yield* orchestrator.rebindThreadPolicy(
      {
        ...rebind,
        commandId: CommandId.make("policy-ordinary:to-chat"),
        expectedBindingRevision: 2,
        selection: BUILTIN_CHAT_POLICY_BINDING,
      },
      operateScopes,
    );
    const restored = yield* orchestrator.getScopedThreadPolicy(
      policyRead(ordinary.threadId),
      readScopes,
    );
    assert.deepEqual(restored.binding, { ...BUILTIN_CHAT_POLICY_BINDING, revision: 3 });
    assert.deepEqual(restored.availability, { available: true });
  }).pipe(Effect.provide(layerRuntime("thread-policy-selection")), Effect.scoped),
);

it.effect.each(["custom", "builtin"] as const)(
  "gives a delegated child independent history after the parent selects %s",
  (kind) =>
    Effect.gen(function* () {
      const api = yield* Orchestrator.OrchestratorV2;
      yield* activate();
      yield* createProject(projectId);
      const parent = create(
        "delegating-parent",
        kind === "custom" ? BUILTIN_CHAT_POLICY_BINDING : selection,
      );
      yield* api.dispatch(parent);
      const selected = kind === "custom" ? selection : BUILTIN_CHAT_POLICY_BINDING;
      const rebound = yield* api.rebindThreadPolicy(
        {
          ...policyRead(parent.threadId),
          commandId: CommandId.make("parent-rebind"),
          expectedBindingRevision: 1,
          selection: selected,
        },
        operateScopes,
      );
      yield* api.dispatch(send(parent.threadId, "parent", { type: "start_immediately" }));
      const run = (yield* api.getThreadProjection(parent.threadId)).runs[0]!;
      yield* api.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate"),
        parentThreadId: parent.threadId,
        parentRunId: run.id,
        parentNodeId: run.rootNodeId!,
        task: "Review this change",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const childId = (yield* api.getThreadProjection(parent.threadId)).subagents[0]!
        .childThreadId!;
      const child = yield* api.getScopedThreadPolicy(policyRead(childId), readScopes);
      assert.deepEqual(child.binding, { ...selected, revision: 1 });
      assert.deepEqual(
        child.history.entries.map((entry) => entry.binding),
        [child.binding],
      );
      assert.deepEqual((yield* api.getThreadProjection(childId)).thread.policy, {
        kind: selected.kind,
        configVersion: selected.configVersion,
        revision: 1,
      });
      const unchanged = yield* api.getScopedThreadPolicy(policyRead(parent.threadId), readScopes);
      assert.deepEqual(unchanged.binding, rebound.binding);
      assert.lengthOf(unchanged.history.entries, 2);
    }).pipe(
      Effect.provide(layerRuntime("delegated-policy", { defaultThreadPolicySelection: selection })),
      Effect.scoped,
    ),
);

it.effect("refuses a rebind while the thread has unfinished work", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const active = yield* activate();
    yield* createProject(projectId);
    const command = create("policy-busy", selection);
    yield* orchestrator.dispatch(command);
    yield* orchestrator.dispatch(send(command.threadId, "policy-busy", { type: "defer_start" }));
    yield* orchestrator.dispatch({
      ...send(command.threadId, "policy-queued", { type: "defer_start" }),
      dispatchMode: { type: "queue_after_active" },
    });
    const busy = yield* orchestrator
      .rebindThreadPolicy(
        {
          ...policyRead(command.threadId),
          commandId: CommandId.make("policy-busy:rebind"),
          expectedBindingRevision: 1,
          selection: BUILTIN_CHAT_POLICY_BINDING,
        },
        operateScopes,
      )
      .pipe(Effect.flip);
    assert.equal(busy.refusal?.reason, "busy");
    yield* Scope.close(active, Exit.void);
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-while-unavailable"),
      threadId: command.threadId,
    });
    const stopped = yield* orchestrator.getThreadProjection(command.threadId);
    const queued = stopped.runs.find((run) => run.status === "queued");
    assert.isTrue(queued?.queueHeld);
    yield* orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make("cancel-while-unavailable"),
      threadId: command.threadId,
      runId: queued!.id,
    });
    assert.isFalse(
      (yield* orchestrator.getThreadProjection(command.threadId)).runs.some(
        (run) => run.status === "queued",
      ),
    );
  }).pipe(Effect.provide(layerRuntime("thread-policy-busy")), Effect.scoped),
);

const chatProject = ProjectId.make("thread-policy-chat-project");
const distributionProject = ProjectId.make("thread-policy-distribution-project");

it.effect("captures project, environment and distribution defaults at creation", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* activate({ ...selection, config: { label: "Distribution" } });
    yield* createProject(projectId);
    yield* createProject(chatProject);
    yield* createProject(distributionProject);
    const bindingOf = (id: string, inProject = projectId) =>
      orchestrator
        .getScopedThreadPolicy(policyRead(ThreadId.make(id), inProject), readScopes)
        .pipe(Effect.map(({ binding }) => binding));

    yield* orchestrator.dispatch(create("policy-environment"));
    yield* orchestrator.dispatch(create("policy-project", undefined, chatProject));
    yield* orchestrator.dispatch(create("policy-distribution", undefined, distributionProject));
    // An explicit choice wins over every default.
    yield* orchestrator.dispatch(create("policy-explicit", BUILTIN_CHAT_POLICY_BINDING));

    assert.deepEqual(yield* bindingOf("policy-environment"), { ...selection, revision: 1 });
    assert.deepEqual(yield* bindingOf("policy-project", chatProject), BUILTIN_CHAT_POLICY_BINDING);
    assert.deepEqual(yield* bindingOf("policy-distribution", distributionProject), {
      ...selection,
      config: { label: "Distribution" },
      revision: 1,
    });
    assert.deepEqual(yield* bindingOf("policy-explicit"), BUILTIN_CHAT_POLICY_BINDING);
  }).pipe(
    Effect.provide(
      layerRuntime("thread-policy-defaults", {
        defaultThreadPolicySelection: selection,
        projectSettingsOverrides: {
          [chatProject]: { defaultThreadPolicySelection: null },
          [distributionProject]: { defaultThreadPolicySelection: "distribution" },
        },
      }),
    ),
    Effect.scoped,
  ),
);

/** A server started over the caller's settings, and over a saved database when it names one. */
const layerOver = (
  name: string,
  serverSettings: ServerSettings.ServerSettingsService["Service"],
  database: typeof SqlitePersistence.layerMemory = SqlitePersistence.layerMemory,
) =>
  ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: database,
      runEffectWorker: false,
      serverSettings: Layer.succeed(ServerSettings.ServerSettingsService, serverSettings),
    },
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        ThreadPolicyRegistry.layer,
        database,
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
    ),
  );

const layerSettingsFile = ServerSettings.layer.pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(Layer.fresh(SqlitePersistence.layerMemory)),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-policy-defaults-" })),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const withFirstMessage = (command: ReturnType<typeof create>) => ({
  ...command,
  initialMessage: {
    messageId: MessageId.make(`${command.threadId}:message`),
    text: "Only runs under the chosen policy",
    attachments: [],
  },
});

it.effect("a rejected settings file blocks new threads only when it hides the policy choice", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const fs = yield* FileSystem.FileSystem;
    const { settingsPath } = yield* ServerConfig.ServerConfig;
    const reject = Effect.fn("reject")(function* (contents: string) {
      yield* fs.writeFileString(settingsPath, contents);
      const rejected = yield* settings.updateSettings({ defaultAutoPull: true }).pipe(Effect.flip);
      assert.equal(rejected.operation, "read-file");
    });
    const saved = JSON.stringify({
      defaultThreadPolicySelection: selection,
      projectSettingsOverrides: { [projectId]: { defaultThreadPolicySelection: budgetSelection } },
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* activate();
      yield* createProject(projectId);
      const command = withFirstMessage(create("policy-unreadable"));
      const incoming = orchestrator.admitDelegation({
        policy: { type: "project-default", projectId },
        request: delegationRequest(ThreadId.make("linked-sender"), "premium-model", "low"),
      });
      const bindingOf = (threadId: ThreadId) =>
        orchestrator
          .getScopedThreadPolicy(policyRead(threadId), readScopes)
          .pipe(Effect.map(({ binding }) => binding));

      yield* fs.writeFileString(settingsPath, saved);
      const existing = create("policy-existing");
      yield* orchestrator.dispatch(existing);

      for (const [contents, fault] of [
        [saved.slice(0, -1), "it is not a valid JSON object"],
        [
          JSON.stringify({
            defaultThreadPolicySelection: selection,
            projectSettingsOverrides: {
              [projectId]: {
                defaultThreadPolicySelection: { ...budgetSelection, configVersion: "s3cret" },
              },
            },
          }),
          `projectSettingsOverrides.${projectId}.defaultThreadPolicySelection is not valid`,
        ],
      ] as const) {
        yield* reject(contents);
        const refusal = yield* orchestrator.dispatch(command).pipe(Effect.flip);
        const denial = yield* incoming.pipe(Effect.flip);
        assert.equal(refusal._tag, "ThreadPolicyRefusal");
        assert.equal(denial.reason, "unavailable");
        for (const { message } of [refusal, denial]) {
          assert.include(message, `settings.json was rejected because ${fault}`);
          assert.notMatch(message, /plugin|s3cret|worker-model/);
        }
        assert.isNull(yield* orchestrator.getThreadShell(command.threadId));
        assert.equal(yield* fs.readFileString(settingsPath), contents);
      }
      yield* orchestrator.dispatch(create("policy-unreadable-explicit", selection));

      // A thread already bound to a policy stays usable under it.
      yield* orchestrator.dispatch(
        send(existing.threadId, "policy-existing", { type: "defer_start" }),
      );
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("policy-existing:stop"),
        threadId: existing.threadId,
      });
      const kept = yield* orchestrator.getThreadProjection(existing.threadId);
      assert.lengthOf(kept.messages, 1);
      assert.notInclude(["queued", "running"], kept.runs[0]?.status);
      assert.deepEqual(yield* bindingOf(existing.threadId), { ...budgetSelection, revision: 1 });

      const project = (value: unknown) => ({
        projectSettingsOverrides: { [projectId]: { defaultThreadPolicySelection: value } },
      });
      for (const [name, choice, binding, delegation] of [
        ["none", {}, BUILTIN_CHAT_POLICY_BINDING, "admitted"],
        [
          "environment",
          { defaultThreadPolicySelection: budgetSelection },
          { ...budgetSelection, revision: 1 },
          "denied",
        ],
        ["project", project(budgetSelection), { ...budgetSelection, revision: 1 }, "denied"],
        [
          "project-chat",
          { defaultThreadPolicySelection: budgetSelection, ...project(null) },
          BUILTIN_CHAT_POLICY_BINDING,
          "admitted",
        ],
      ] as const) {
        const contents = JSON.stringify({ enableProviderUpdateChecks: "yes", ...choice });
        yield* reject(contents);
        const inherited = create(`policy-unrelated-${name}`);
        yield* orchestrator.dispatch(inherited);
        assert.deepEqual(yield* bindingOf(inherited.threadId), binding, name);
        const admission = yield* incoming.pipe(
          Effect.as("admitted"),
          Effect.catch(({ reason }) => Effect.succeed(reason)),
        );
        assert.equal(admission, delegation, name);
        assert.equal(yield* fs.readFileString(settingsPath), contents);
      }

      // No watcher runs here, so the repair is seen only by reading the file.
      yield* fs.writeFileString(settingsPath, saved);
      yield* orchestrator.dispatch(command);
      assert.deepEqual(yield* bindingOf(command.threadId), { ...budgetSelection, revision: 1 });
      assert.equal((yield* incoming.pipe(Effect.flip)).reason, "denied");
    }).pipe(Effect.provide(layerOver("thread-policy-unreadable", settings)), Effect.scoped);
  }).pipe(Effect.provide(layerSettingsFile), Effect.scoped),
);

it.effect(
  "a thread keeps the default it was created with through later changes and a restart",
  () =>
    Effect.gen(function* () {
      const base = yield* ServerSettings.ServerSettingsService;
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-policy-restart-" });
      const database = SqlitePersistence.layerFromPath(`${directory}/state.sqlite`).pipe(
        Layer.provide(NodeServices.layer),
        Layer.orDie,
      );
      const projectSelection = { ...selection, config: { label: "Project" } };
      const setProject = (defaultThreadPolicySelection?: ThreadPolicySelection | null) =>
        base.updateSettings({
          projectSettingsOverrides: {
            [projectId]:
              defaultThreadPolicySelection === undefined ? null : { defaultThreadPolicySelection },
          },
        });
      // The default changes again right after creation reads it.
      let afterRead: Effect.Effect<unknown, never> = Effect.void;
      const settings = {
        ...base,
        getThreadPolicyDefault: (id: ProjectId | null) =>
          base.getThreadPolicyDefault(id).pipe(Effect.tap(() => afterRead)),
      };
      const bindings = Effect.fn("bindings")(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        return yield* Effect.forEach(
          ["policy-before", "policy-inherits", "policy-overridden", "policy-chat", "policy-reset"],
          (id) =>
            orchestrator
              .getScopedThreadPolicy(policyRead(ThreadId.make(id)), readScopes)
              .pipe(Effect.map(({ history }) => history.entries.map((entry) => entry.binding))),
        );
      });
      const expected = [
        [BUILTIN_CHAT_POLICY_BINDING],
        [{ ...selection, revision: 1 }],
        [{ ...projectSelection, revision: 1 }],
        [BUILTIN_CHAT_POLICY_BINDING],
        [{ ...selection, revision: 1 }],
      ];

      const accepted = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* activate();
        yield* createProject(projectId);
        yield* orchestrator.dispatch(create("policy-before"));
        yield* base.updateSettings({ defaultThreadPolicySelection: selection });
        afterRead = base
          .updateSettings({ defaultThreadPolicySelection: budgetSelection })
          .pipe(Effect.orDie);
        const first = yield* orchestrator.dispatch(withFirstMessage(create("policy-inherits")));
        afterRead = Effect.void;
        yield* base.updateSettings({ defaultThreadPolicySelection: selection });
        yield* setProject(projectSelection);
        yield* orchestrator.dispatch(create("policy-overridden"));
        yield* setProject(null);
        yield* orchestrator.dispatch(create("policy-chat"));
        yield* setProject();
        yield* orchestrator.dispatch(create("policy-reset"));
        yield* base.updateSettings({ defaultThreadPolicySelection: null });
        assert.deepEqual(yield* bindings(), expected);
        return first;
      }).pipe(Effect.provide(layerOver("thread-policy-kept", settings, database)), Effect.scoped);

      yield* base.updateSettings({ defaultThreadPolicySelection: budgetSelection });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        // The plugin did not come back, so resolving either policy would refuse.
        yield* (yield* ThreadPolicyRegistry.ThreadPolicyRegistry).finish;
        afterRead = Effect.die("A replay must not read the default");
        const replay = yield* orchestrator.dispatch(withFirstMessage(create("policy-inherits")));
        assert.isTrue(replay.replayed);
        assert.equal(replay.sequence, accepted.sequence);
        assert.deepEqual(yield* bindings(), expected);
      }).pipe(Effect.provide(layerOver("thread-policy-kept", settings, database)), Effect.scoped);
    }).pipe(
      Effect.provide(Layer.merge(ServerSettings.layerTest(), NodeServices.layer)),
      Effect.scoped,
    ),
);

it.effect(
  "an unusable default refuses before any work, and the same command works once fixed",
  () =>
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* activate();
        yield* createProject(projectId);
        const candidates = {
          "invalid-config": { ...selection, config: { label: 4 } },
          incompatible: { ...selection, configVersion: 2 },
          unavailable: { ...selection, kind: { ...selection.kind, localId: "missing" } },
        };
        for (const [reason, unusable] of Object.entries(candidates)) {
          yield* settings.updateSettings({ defaultThreadPolicySelection: unusable });
          const command = withFirstMessage(create(`policy-default-${reason}`));
          assert.equal(yield* refusalOf(orchestrator.dispatch(command)), reason);
          assert.isNull(yield* orchestrator.getThreadShell(command.threadId));
          yield* settings.updateSettings({ defaultThreadPolicySelection: selection });
          yield* orchestrator.dispatch(command);
          const projection = yield* orchestrator.getThreadProjection(command.threadId);
          assert.lengthOf(projection.messages, 1);
          assert.lengthOf(projection.runs, 1);
        }
      }).pipe(Effect.provide(layerOver("thread-policy-unusable", settings)), Effect.scoped);
    }).pipe(Effect.provide(ServerSettings.layerTest())),
);

it.effect("mobile and linked threads inherit the default; work with its own owner does not", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* activate();
    yield* createProject(projectId);
    const linkOrigin = { sessionId: "linked-session", label: "Linked environment" };
    const delegatedFrom = {
      environmentId: EnvironmentId.make("linked-environment"),
      threadId: ThreadId.make("linked-parent"),
      title: "Parent",
    };
    const inherits = [
      { ...create("policy-mobile"), creationSource: "mobile" as const },
      { ...create("policy-linked"), linkOrigin },
      // Without a link, a claimed parent cannot opt the thread out.
      { ...create("policy-claimed-parent"), delegatedFrom },
    ];
    const owned = [
      {
        ...create("policy-imported"),
        importedNativeThread: {
          ref: {
            driver: ProviderDriverKind.make("codex"),
            nativeId: "native-import",
            strength: "strong" as const,
          },
        },
      },
      { ...create("policy-delegated"), linkOrigin, delegatedFrom },
      {
        ...create("policy-workflow"),
        workflowRun: { environmentId, runId: "run", workflow: "Review", step: "Inspect" },
      },
    ];
    for (const [commands, binding] of [
      [inherits, { ...selection, revision: 1 }],
      [owned, BUILTIN_CHAT_POLICY_BINDING],
    ] as const)
      for (const command of commands) {
        yield* orchestrator.dispatch(command);
        const policy = yield* orchestrator.getScopedThreadPolicy(
          policyRead(command.threadId),
          readScopes,
        );
        assert.deepEqual(policy.binding, binding, command.threadId);
      }
  }).pipe(
    Effect.provide(
      layerRuntime("thread-policy-owners", { defaultThreadPolicySelection: selection }),
    ),
    Effect.scoped,
  ),
);

const delegationRequest = (
  callerThreadId: ThreadId,
  model: string,
  effort: string,
  instance = "account-a",
): FeatureThreadDelegationRequest => ({
  phase: "before-delegation",
  route: "local",
  caller: { environmentId, threadId: callerThreadId, projectId },
  project: { environmentId, projectId },
  requested: { model },
  resolved: {
    providerInstanceId: ProviderInstanceId.make(instance),
    model,
    options: [{ id: "reasoningEffort", value: effort }],
  },
});

it.effect("a bound thread's delegation hook decides who starts which worker", () =>
  Effect.gen(function* () {
    delegationsSeen.length = 0;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const scope = yield* activate();
    yield* createProject(projectId);
    const coordinator = create("policy-coordinator", budgetSelection);
    const ordinary = create("policy-unbound");
    yield* orchestrator.dispatch(coordinator);
    yield* orchestrator.dispatch(ordinary);
    const coordinatorThread = (yield* orchestrator.getThreadProjection(coordinator.threadId))
      .thread;
    const admit = (request: FeatureThreadDelegationRequest, thread = coordinatorThread) =>
      orchestrator.admitDelegation({ policy: { type: "thread", thread }, request });

    yield* admit(delegationRequest(coordinator.threadId, "worker-model", "low"));
    yield* admit(delegationRequest(coordinator.threadId, "worker-model", "low", "account-b"));
    const higherEffort = yield* admit(
      delegationRequest(coordinator.threadId, "worker-model", "high"),
    ).pipe(Effect.flip);
    assert.equal(higherEffort.reason, "denied");
    assert.equal(
      higherEffort.message,
      `Thread policy ${release.pluginId}/budget denied this delegated task: Use worker-model at low effort. No task was created.`,
    );
    const premium = yield* admit(
      delegationRequest(coordinator.threadId, "premium-model", "low"),
    ).pipe(Effect.flip);
    assert.equal(premium.reason, "denied");
    assert.deepEqual(delegationsSeen[0], {
      ...delegationRequest(coordinator.threadId, "worker-model", "low"),
      binding: { ...budgetSelection, revision: 1 },
    });

    // A thread without the hook keeps today's behavior and never reaches the plugin.
    const unbound = (yield* orchestrator.getThreadProjection(ordinary.threadId)).thread;
    yield* admit(delegationRequest(ordinary.threadId, "premium-model", "high"), unbound);
    assert.equal(delegationsSeen.length, 4);

    // Without its plugin, the policy cannot be asked, so nothing starts.
    yield* Scope.close(scope, Exit.void);
    const unavailable = yield* admit(
      delegationRequest(coordinator.threadId, "worker-model", "low"),
    ).pipe(Effect.flip);
    assert.equal(unavailable.reason, "unavailable");
    assert.equal(delegationsSeen.length, 4);
  }).pipe(Effect.provide(layerRuntime("thread-policy-delegation")), Effect.scoped),
);

it.effect("work delegated here answers to the receiving project's default policy", () =>
  Effect.gen(function* () {
    delegationsSeen.length = 0;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* activate();
    const sender = ThreadId.make("linked-sender-thread");
    const incoming = (inProject: ProjectId, model: string) =>
      orchestrator.admitDelegation({
        policy: { type: "project-default", projectId: inProject },
        request: {
          ...delegationRequest(sender, model, "low"),
          route: "incoming",
          caller: { environmentId: EnvironmentId.make("linked-environment"), threadId: sender },
          project: { environmentId, projectId: inProject },
        },
      });

    const refused = yield* incoming(projectId, "premium-model").pipe(Effect.flip);
    assert.equal(refused.reason, "denied");
    yield* incoming(projectId, "worker-model");
    yield* incoming(chatProject, "premium-model");
    assert.deepEqual(
      delegationsSeen.map((input) => [input.route, input.resolved.model]),
      [
        ["incoming", "premium-model"],
        ["incoming", "worker-model"],
      ],
    );
  }).pipe(
    Effect.provide(
      layerRuntime("thread-policy-incoming-delegation", {
        defaultThreadPolicySelection: budgetSelection,
        projectSettingsOverrides: { [chatProject]: { defaultThreadPolicySelection: null } },
      }),
    ),
    Effect.scoped,
  ),
);

it.effect.each([
  [0, "retire"],
  [4, "retire"],
  [4, "stop"],
  [4, "replacement"],
  [4, "unavailable"],
  [4, "required-context-retired"],
  [4, "unrelated-context-failure"],
] as const)(
  "handles policy retirement without sending after %i attempts (%s)",
  ([attempts, scenario]) =>
    Effect.gen(function* () {
      const starts: string[] = [];
      const provider = yield* makeControlledProvider(modelSelection.instanceId, {
        beforeStart: ({ attemptId }) => Effect.sync(() => void starts.push(attemptId)),
      });
      let retire: Effect.Effect<void, ContextCoordinator.ContextPreparationError> = Effect.void;
      const coordinator = Layer.succeed(ContextCoordinator.ContextCoordinator, {
        hasHandoffSummaries: Effect.succeed(false),
        summarizeHandoff: () => Effect.succeed([]),
        hasSessionTransitions: Effect.succeed(false),
        prepareSessionTransition: () => Effect.succeedNone,
        hasContributors: () => Effect.succeed(true),
        checkReplay: () => Effect.void,
        deliver: (_input, send) => retire.pipe(Effect.andThen(() => send(""))),
        dropped: () => Effect.void,
      });
      yield* Effect.gen(function* () {
        const api = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sql = yield* SqlClient.SqlClient;
        const active = yield* activate();
        retire = Scope.close(active, Exit.void);
        yield* createProject(projectId);
        const command = create("policy-start", selection);
        const { threadId } = command;
        yield* api.dispatch(command);
        const message = send(threadId, "policy-start", { type: "start_immediately" });
        yield* api.dispatch(message);
        if (scenario === "unavailable") yield* retire;
        if (scenario === "required-context-retired" || scenario === "unrelated-context-failure") {
          const failed = Effect.fail(
            new ContextCoordinator.ContextPreparationError({ reason: "stale" }),
          );
          retire =
            scenario === "required-context-retired" ? Effect.andThen(retire, failed) : failed;
        }
        if (scenario === "stop")
          retire = retire.pipe(
            Effect.andThen(
              api.dispatch({
                type: "thread.stop",
                threadId,
                commandId: CommandId.make("stop-before-prompt"),
              }),
            ),
            Effect.orDie,
            Effect.asVoid,
          );
        const effect = outbox
          .listByCommandId(message.commandId)
          .pipe(
            Effect.map((rows) => rows.find((row) => row.request.type === "provider-turn.start")!),
          );
        const before = yield* api.getThreadProjection(threadId);
        const run = before.runs[0]!;
        assert.isNotNull(run.activeAttemptId);
        const replacement = RunAttemptId.make("replacement");
        if (scenario === "replacement") {
          const sink = yield* EventSink.EventSinkV2;
          retire = retire.pipe(
            Effect.andThen(
              Effect.gen(function* () {
                const current = (yield* api.getThreadProjection(threadId)).runs[0]!;
                assert.equal(current.status, "running");
                yield* sink.write({
                  events: [
                    {
                      id: EventId.make("replacement-attempt"),
                      type: "run.updated",
                      threadId,
                      runId: run.id,
                      occurredAt: yield* DateTime.now,
                      payload: { ...current, activeAttemptId: replacement },
                    },
                  ],
                });
              }),
            ),
            Effect.orDie,
          );
        }
        yield* sql`UPDATE orchestration_v2_effect_outbox SET attempt_count = ${attempts} WHERE effect_id = ${(yield* effect).id}`;
        yield* worker.drain();
        assert.isEmpty(starts);
        const parked = yield* api.getThreadProjection(threadId);
        if (scenario === "unrelated-context-failure") {
          assert.equal(parked.runs[0]?.status, "failed");
          assert.deepInclude(yield* effect, { status: "succeeded", attemptCount: attempts + 1 });
          return;
        }
        if (scenario === "replacement") {
          assert.equal(parked.runs[0]?.activeAttemptId, replacement);
          assert.equal(parked.runs[0]?.status, "running");
          assert.equal((yield* effect).status, "succeeded");
          return;
        }
        if (scenario === "stop") {
          assert.equal(parked.runs[0]?.status, "interrupted");
          assert.equal(parked.attempts[0]?.status, "interrupted");
          assert.notEqual((yield* effect).status, "pending");
          return;
        }
        assert.equal(parked.runs[0]?.status, "starting");
        assert.equal(parked.runs[0]?.activeAttemptId, run.activeAttemptId);
        assert.equal(parked.attempts[0]?.status, before.attempts[0]?.status);
        assert.equal(parked.nodes[0]?.status, before.nodes[0]?.status);
        assert.deepInclude(yield* effect, { status: "pending", attemptCount: attempts });
        retire = Effect.void;
        yield* activate();
        yield* TestClock.adjust("31 seconds");
        yield* worker.drain();
        assert.deepEqual(starts, [run.activeAttemptId]);
        assert.deepInclude(yield* effect, { status: "succeeded", attemptCount: attempts + 1 });
        yield* awaitProviderTurn(threadId, run.id);
        yield* provider.finish(run.id, "completed");
        yield* awaitRunStatus(threadId, run.id, "completed", 0);
      }).pipe(
        Effect.provide(
          layerRuntime("policy-start", undefined, provider.layer).pipe(Layer.provide(coordinator)),
        ),
        Effect.scoped,
      );
    }),
);

it.effect.each(["reactivate", "thread.stop", "thread.delete"] as const)(
  "handles %s after parking a fresh steer without replaying accepted sends",
  (action) =>
    Effect.gen(function* () {
      const steers: MessageId[] = [];
      const provider = yield* makeControlledProvider(modelSelection.instanceId, {
        onSteer: ({ message }) => Effect.sync(() => void steers.push(message.messageId)),
      });
      yield* Effect.gen(function* () {
        const api = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const active = yield* activate();
        yield* createProject(projectId);
        const command = create("policy-steer", selection);
        const { threadId } = command;
        yield* api.dispatch(command);
        yield* api.dispatch(send(threadId, "start", { type: "start_immediately" }));
        yield* worker.drain();
        const run = (yield* api.getThreadProjection(threadId)).runs[0]!;
        yield* awaitProviderTurn(threadId, run.id);
        const steer = {
          ...send(threadId, "steer", { type: "start_immediately" }),
          dispatchMode: { type: "steer_active" as const, targetRunId: run.id },
        };
        yield* api.dispatch(steer);
        yield* Scope.close(active, Exit.void);
        yield* worker.drain();
        const effect = outbox
          .listByCommandId(steer.commandId)
          .pipe(
            Effect.map((rows) => rows.find((row) => row.request.type === "provider-turn.steer")!),
          );
        assert.deepInclude(yield* effect, { status: "pending", attemptCount: 0 });
        assert.isEmpty(steers);
        yield* TestClock.adjust("31 seconds");
        if (action !== "reactivate") {
          const stop = { type: action, commandId: CommandId.make(action), threadId };
          yield* api.dispatch(stop);
          assert.equal((yield* effect).status, "cancelled");
          assert.isTrue((yield* api.dispatch(stop)).replayed);
          yield* activate();
          yield* worker.drain();
          assert.isEmpty(steers);
          return;
        }
        yield* activate();
        yield* worker.drain();
        assert.deepInclude(yield* effect, { status: "succeeded", attemptCount: 1 });
        assert.isTrue((yield* api.dispatch(steer)).replayed);
        yield* worker.drain();
        assert.deepEqual(steers, [steer.messageId]);
        yield* provider.finish(run.id, "completed");
        yield* awaitRunStatus(threadId, run.id, "completed", 0);
      }).pipe(
        Effect.provide(layerRuntime("policy-steer", undefined, provider.layer)),
        Effect.scoped,
      );
    }),
);

it.effect.each([
  { plugin: "late", stop: false },
  { plugin: "unavailable", stop: false },
  { plugin: "late", stop: true },
] as const)(
  "a crash keeps an unread steer in the held queue with its plugin $plugin (stopped: $stop)",
  ({ plugin, stop }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const database = SqlitePersistence.layerFromPath(
        `${yield* fs.makeTempDirectoryScoped()}/state.sqlite`,
      ).pipe(Layer.provide(NodeServices.layer), Layer.orDie);
      const starts: string[] = [];
      const provider = yield* makeControlledProvider(modelSelection.instanceId, {
        beforeStart: ({ message }) => Effect.sync(() => void starts.push(message.messageId)),
        onSteer: () => Effect.void,
        leavesSteersUnread: true,
      });
      const command = create("policy-unread-steer", selection);
      const { threadId } = command;
      const steer = MessageId.make("steer:message");
      /** Each call is a server of its own on the same database. */
      const server = <A, E, R>(use: Effect.Effect<A, E, R>) =>
        use.pipe(
          Effect.provide(layerRuntime("policy-unread-steer", undefined, provider.layer, database)),
          Effect.scoped,
        );
      yield* server(
        Effect.gen(function* () {
          const api = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* activate();
          yield* createProject(projectId);
          yield* api.dispatch(command);
          yield* api.dispatch(send(threadId, "first", { type: "start_immediately" }));
          yield* worker.drain();
          const run = (yield* api.getThreadProjection(threadId)).runs[0]!;
          yield* awaitProviderTurn(threadId, run.id);
          yield* api.dispatch({
            ...send(threadId, "steer", { type: "start_immediately" }),
            dispatchMode: { type: "steer_active", targetRunId: run.id },
          });
          if (stop)
            yield* api.dispatch({
              type: "thread.stop",
              threadId,
              commandId: CommandId.make("stop-before-crash"),
            });
        }),
      );
      yield* server(
        Effect.gen(function* () {
          const api = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
          yield* Scope.close(yield* activate(), Exit.void);
          const steers = api
            .getThreadProjection(threadId)
            .pipe(
              Effect.map(({ runs }) =>
                runs
                  .filter((run) => run.userMessageId === steer && run.ordinal > 1)
                  .map((run) => [run.status, run.queueHeld === true]),
              ),
            );
          const resume = (id: string) =>
            api.dispatch({ type: "queue.resume", threadId, commandId: CommandId.make(id) });
          const held = stop ? [] : [["queued", true]];
          yield* recovery.recover;
          yield* api.recoverDelegatedTasks;
          yield* worker.drain();
          assert.deepEqual(yield* steers, held);
          if (plugin === "unavailable") {
            assert.equal(yield* refusalOf(resume("resume-unavailable")), "unavailable");
            assert.deepEqual(yield* steers, held);
          }
          if (plugin === "late") yield* activate();
          // Neither the plugin's return nor another recovery pass sends it or queues it again.
          yield* api.recoverDelegatedTasks;
          yield* worker.drain();
          assert.deepEqual(yield* steers, held);
          assert.deepEqual(starts, ["first:message"]);
          if (plugin === "unavailable" || stop) return;
          yield* resume("resume");
          yield* worker.drain();
          assert.isTrue((yield* resume("resume")).replayed);
          yield* worker.drain();
          assert.deepEqual(starts, ["first:message", steer]);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
