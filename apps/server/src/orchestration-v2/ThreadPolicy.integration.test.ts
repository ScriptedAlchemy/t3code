import { assert, it } from "@effect/vitest";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type ThreadPolicySelection,
  type ThreadPolicyRebindRequest,
} from "@t3tools/contracts";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import type { FeatureThreadKindDeclaration } from "@t3tools/plugin-api/feature-thread-policy";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ThreadPolicyRegistry from "../plugins/ThreadPolicyRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const declaration: FeatureThreadKindDeclaration = {
  localId: "review",
  contractVersion: "1",
  configVersion: 1,
  routing: { type: "builtin", localId: "chat", contractVersion: "1" },
  continuation: { type: "builtin", localId: "chat", contractVersion: "1" },
};
const otherDeclaration = { ...declaration, localId: "other-review" };
const release: FeaturePluginRelease = {
  format: 7,
  pluginId: "example/thread-policy-integration",
  releaseId: "policy-v1",
  hostApiVersion: "1",
  effectVersion: "4.1.6",
  reactVersion: "19.3.0",
  operations: [],
  contributions: [],
  threadKinds: [declaration, otherDeclaration],
  artifacts: { node: { entry: "https://example.com/mf-manifest.json", expose: "./feature" } },
};
const selection: ThreadPolicySelection = {
  kind: { pluginId: release.pluginId, localId: declaration.localId, contractVersion: "1" },
  configVersion: 1,
  config: { label: "Review" },
};
const providerInstanceId = ProviderInstanceId.make("policy-test-provider");
const modelSelection = { instanceId: providerInstanceId, model: "policy-test-model" };
const providerLayer = ProviderAdapterRegistry.layerFromAdaptersEffect(
  Effect.map(ProviderAdapter.ProviderAdapterV2, (adapter) => [adapter]),
).pipe(
  Layer.provide(
    Layer.mock(ProviderAdapter.ProviderAdapterV2)({
      instanceId: providerInstanceId,
      driver: ProviderDriverKind.make("codex"),
      getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    }),
  ),
);
const layerRuntime = (name: string) =>
  ProviderReplayHarness.layerWithRegistry({ name }, providerLayer, { runEffectWorker: false }).pipe(
    Layer.provideMerge(ThreadPolicyRegistry.layer),
  );

const policyEnvironmentId = EnvironmentId.make("scoped-thread-policy-environment");
const policyScopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
const layerScopedRuntime = (name: string) => {
  const database = Layer.fresh(SqlitePersistence.layerMemory);
  return ProviderReplayHarness.layerWithRegistry({ name }, providerLayer, {
    runEffectWorker: false,
    databaseLayer: database,
  }).pipe(
    Layer.provideMerge(ThreadPolicyRegistry.layer),
    Layer.provideMerge(database),
    Layer.provideMerge(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(policyEnvironmentId),
      }),
    ),
  );
};

const createPolicyProject = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const projectId = ProjectId.make("thread-policy-project");
  const commandId = CommandId.make("scoped-policy:project");
  yield* sink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.create",
    acceptedAt: now,
    event: {
      eventId: EventId.make("scoped-policy:project"),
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
        title: "Scoped policy",
        workspaceRoot: "/fixture",
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
      },
    },
  });
});

const register = Effect.fn("ThreadPolicy.integration.register")(function* (
  kind: FeatureThreadKindDeclaration,
) {
  const registry = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
  const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
    Scope.close(owned, Exit.void),
  );
  yield* registry
    .register({
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      generation: "generation-1",
      implementation: { declaration: kind, config: Schema.Struct({ label: Schema.String }) },
      isCurrent: () => true,
    })
    .pipe(Scope.provide(scope));
  return scope;
});

const activate = Effect.fn("ThreadPolicy.integration.activate")(function* () {
  const registry = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
  yield* registry.configure({ format: 1, plugins: [{ enabled: true, release }] });
  const scope = yield* register(declaration);
  yield* registry.finish;
  return scope;
});

const create = (
  id: string,
  policySelection?: ThreadPolicySelection,
): Extract<OrchestrationV2Command, { type: "thread.create" }> => ({
  type: "thread.create",
  commandId: CommandId.make(`${id}:create`),
  threadId: ThreadId.make(id),
  projectId: ProjectId.make("thread-policy-project"),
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

it.effect(
  "distribution defaults require explicit inheritance and preserve accepted thread bindings",
  () =>
    Effect.gen(function* () {
      const registry = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const distributionSelection = { ...selection, config: { label: "Distribution review" } };
      yield* registry.configure({
        format: 2,
        plugins: [{ enabled: true, release }],
        defaultThreadPolicySelection: distributionSelection,
      });
      const scope = yield* register(declaration);
      yield* registry.finish;
      const ordinary = create("distribution-not-selected");
      yield* orchestrator.dispatch(ordinary);
      assert.deepEqual(
        (yield* orchestrator.getThreadPolicy({ threadId: ordinary.threadId })).binding,
        BUILTIN_CHAT_POLICY_BINDING,
      );

      yield* settings.updateSettings({ defaultThreadPolicySelection: "distribution" });
      const inherited = create("distribution-selected");
      const accepted = yield* orchestrator.dispatch(inherited);
      assert.deepEqual(
        (yield* orchestrator.getThreadPolicy({ threadId: inherited.threadId })).binding,
        { ...distributionSelection, revision: 1 },
      );
      const explicit = create("distribution-explicit", selection);
      yield* orchestrator.dispatch(explicit);
      assert.deepEqual(
        (yield* orchestrator.getThreadPolicy({ threadId: explicit.threadId })).binding,
        { ...selection, revision: 1 },
      );

      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [inherited.projectId]: { defaultThreadPolicySelection: null },
        },
      });
      const optedOut = create("distribution-project-builtin");
      yield* orchestrator.dispatch(optedOut);
      assert.deepEqual(
        (yield* orchestrator.getThreadPolicy({ threadId: optedOut.threadId })).binding,
        BUILTIN_CHAT_POLICY_BINDING,
      );
      yield* settings.updateSettings({
        defaultThreadPolicySelection: null,
        projectSettingsOverrides: {
          [inherited.projectId]: { defaultThreadPolicySelection: "distribution" },
        },
      });
      const project = create("distribution-project-inherits");
      yield* orchestrator.dispatch(project);
      assert.deepEqual(
        (yield* orchestrator.getThreadPolicy({ threadId: project.threadId })).binding,
        { ...distributionSelection, revision: 1 },
      );

      yield* Scope.close(scope, Exit.void);
      const unavailable = yield* orchestrator
        .dispatch(create("distribution-code-missing"))
        .pipe(Effect.result);
      assert.isTrue(unavailable._tag === "Failure");
      const replay = yield* orchestrator.dispatch(inherited);
      assert.isTrue(replay.replayed);
      assert.strictEqual(replay.sequence, accepted.sequence);
      assert.deepEqual(
        (yield* orchestrator.getThreadPolicy({ threadId: inherited.threadId })).binding,
        { ...distributionSelection, revision: 1 },
      );
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("distribution-selected:stop"),
        threadId: inherited.threadId,
      });
    }).pipe(Effect.provide(layerRuntime("thread-policy-distribution-defaults")), Effect.scoped),
);

it.effect(
  "thread policy defaults preserve precedence, persisted bindings and accepted replay",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const scope = yield* activate();
      const original = create("defaults-original");
      yield* orchestrator.dispatch(original);
      yield* settings.updateSettings({ defaultThreadPolicySelection: selection });
      const inherited = create("defaults-environment");
      const accepted = yield* orchestrator.dispatch(inherited);
      assert.deepEqual(
        (yield* orchestrator.getThreadPolicy({ threadId: inherited.threadId })).binding,
        { ...selection, revision: 1 },
      );

      const projectSelection = { ...selection, config: { label: "Project review" } };
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [inherited.projectId]: { defaultThreadPolicySelection: projectSelection },
        },
      });
      const projectThread = create("defaults-project");
      yield* orchestrator.dispatch({ ...projectThread, creationSource: "mobile" });
      assert.deepEqual(
        (yield* orchestrator.getThreadPolicy({ threadId: projectThread.threadId })).binding,
        { ...projectSelection, revision: 1 },
      );
      const explicit = create("defaults-explicit", BUILTIN_CHAT_POLICY_BINDING);
      yield* orchestrator.dispatch(explicit);
      assert.deepEqual(
        (yield* orchestrator.getThreadPolicy({ threadId: explicit.threadId })).binding,
        BUILTIN_CHAT_POLICY_BINDING,
      );
      const otherProject = {
        ...create("defaults-other-project"),
        projectId: ProjectId.make("another-policy-project"),
      };
      yield* orchestrator.dispatch(otherProject);
      assert.deepEqual(
        (yield* orchestrator.getThreadPolicy({ threadId: otherProject.threadId })).binding,
        { ...selection, revision: 1 },
      );

      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [inherited.projectId]: { defaultThreadPolicySelection: null },
        },
      });
      const optedOut = create("defaults-project-builtin");
      yield* orchestrator.dispatch(optedOut);
      assert.deepEqual(
        (yield* orchestrator.getThreadPolicy({ threadId: optedOut.threadId })).binding,
        BUILTIN_CHAT_POLICY_BINDING,
      );
      yield* settings.updateSettings({
        projectSettingsOverrides: { [inherited.projectId]: null },
      });
      const restored = create("defaults-inherited-again");
      yield* orchestrator.dispatch(restored);
      assert.deepEqual(
        (yield* orchestrator.getThreadPolicy({ threadId: restored.threadId })).binding,
        { ...selection, revision: 1 },
      );

      yield* settings.updateSettings({ defaultThreadPolicySelection: null });
      for (const [threadId, binding] of [
        [original.threadId, BUILTIN_CHAT_POLICY_BINDING],
        [inherited.threadId, { ...selection, revision: 1 }],
        [projectThread.threadId, { ...projectSelection, revision: 1 }],
      ] as const) {
        const policy = yield* orchestrator.getThreadPolicy({ threadId });
        assert.deepEqual(policy.binding, binding);
        assert.lengthOf(policy.history.entries, 1);
      }
      yield* Scope.close(scope, Exit.void);
      const replay = yield* orchestrator.dispatch(inherited);
      assert.isTrue(replay.replayed);
      assert.strictEqual(replay.sequence, accepted.sequence);
      assert.deepEqual(
        (yield* orchestrator.getThreadPolicy({ threadId: inherited.threadId })).binding,
        { ...selection, revision: 1 },
      );
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("defaults-environment:stop"),
        threadId: inherited.threadId,
      });
    }).pipe(Effect.provide(layerRuntime("thread-policy-default-precedence")), Effect.scoped),
);

it.effect(
  "thread policy defaults refuse invalid or unavailable selections before creating work",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const sql = yield* SqlClient.SqlClient;
      yield* activate();
      const candidates = [
        { selection: { ...selection, config: { label: 4 } }, reason: "invalid-config" },
        { selection: { ...selection, configVersion: 2 }, reason: "incompatible" },
        {
          selection: { ...selection, kind: { ...selection.kind, localId: "missing" } },
          reason: "unavailable",
        },
      ] as const;
      for (const [index, candidate] of candidates.entries()) {
        yield* settings.updateSettings({ defaultThreadPolicySelection: candidate.selection });
        const command = {
          ...create(`defaults-invalid-${index}`),
          initialMessage: {
            messageId: MessageId.make(`defaults-invalid-${index}:message`),
            text: "This must remain uncommitted",
            attachments: [],
          },
        };
        const refusal = yield* orchestrator.dispatch(command).pipe(Effect.flip);
        assert.strictEqual(refusal._tag, "ThreadPolicyRefusal");
        if (refusal._tag === "ThreadPolicyRefusal")
          assert.strictEqual(refusal.reason, candidate.reason);
        assert.isNull(yield* orchestrator.getThreadShell(command.threadId));
        assert.isEmpty(
          yield* sql`SELECT command_id FROM orchestration_command_receipts
          WHERE command_id = ${command.commandId}`,
        );
        assert.isEmpty(
          yield* sql`SELECT thread_id FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${command.threadId}`,
        );
        yield* settings.updateSettings({ defaultThreadPolicySelection: selection });
        yield* orchestrator.dispatch(command);
        const projection = yield* orchestrator.getThreadProjection(command.threadId);
        assert.deepEqual(projection.thread.policyBinding, { ...selection, revision: 1 });
        assert.lengthOf(projection.messages, 1);
        assert.lengthOf(projection.runs, 1);
      }
    }).pipe(Effect.provide(layerScopedRuntime("thread-policy-default-refusal")), Effect.scoped),
);

it.effect(
  "thread policy defaults apply to ordinary linked creation and preserve specialized owners",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* activate();
      yield* settings.updateSettings({ defaultThreadPolicySelection: selection });
      const linkOrigin = { sessionId: "linked-default-session", label: "Linked environment" };
      const linked = {
        ...create("defaults-linked"),
        createdBy: "agent" as const,
        creationSource: "mcp" as const,
        linkOrigin,
      };
      yield* orchestrator.dispatch(linked);
      assert.deepEqual(
        (yield* orchestrator.getThreadPolicy({ threadId: linked.threadId })).binding,
        { ...selection, revision: 1 },
      );
      const delegatedFrom = {
        environmentId: EnvironmentId.make("linked-default-environment"),
        threadId: ThreadId.make("linked-default-parent"),
        title: "Parent",
      };
      const unowned = { ...create("defaults-without-link"), delegatedFrom };
      yield* orchestrator.dispatch(unowned);
      const unownedThread = yield* orchestrator.getThreadShell(unowned.threadId);
      assert.isUndefined(unownedThread?.delegatedFrom);
      assert.deepEqual(
        (yield* orchestrator.getThreadPolicy({ threadId: unowned.threadId })).binding,
        { ...selection, revision: 1 },
      );
      // These sources own their execution lifecycle and must not inherit an unrelated policy.
      const specialized = [
        {
          ...create("defaults-imported"),
          importedNativeThread: {
            ref: {
              driver: ProviderDriverKind.make("codex"),
              nativeId: "native-default-import",
              strength: "strong" as const,
            },
          },
        },
        {
          ...create("defaults-delegated"),
          linkOrigin,
          delegatedFrom,
        },
        {
          ...create("defaults-workflow"),
          workflowRun: {
            environmentId: policyEnvironmentId,
            runId: "workflow-default-run",
            workflow: "Review",
            step: "Inspect",
          },
        },
      ];
      yield* settings.updateSettings({
        defaultThreadPolicySelection: { ...selection, configVersion: 2 },
      });
      for (const command of specialized) {
        yield* orchestrator.dispatch(command);
        assert.deepEqual(
          (yield* orchestrator.getThreadPolicy({ threadId: command.threadId })).binding,
          BUILTIN_CHAT_POLICY_BINDING,
        );
      }
      const explicit = create("defaults-invalid-explicit", selection);
      yield* orchestrator.dispatch(explicit);
      assert.deepEqual(
        (yield* orchestrator.getThreadPolicy({ threadId: explicit.threadId })).binding,
        { ...selection, revision: 1 },
      );
    }).pipe(Effect.provide(layerRuntime("thread-policy-default-sources")), Effect.scoped),
);

it.effect("thread policy defaults capture one selection before a concurrent settings change", () =>
  Effect.gen(function* () {
    const ready = yield* Deferred.make<void>();
    const releaseCommit = yield* Deferred.make<void>();
    const command = create("defaults-racing-settings");
    const runtime = ProviderReplayHarness.layerWithRegistry(
      { name: "thread-policy-default-snapshot" },
      providerLayer,
      {
        runEffectWorker: false,
        wrapEventSink: (sink) => ({
          ...sink,
          commitCommand: (input) =>
            input.commandId === command.commandId
              ? Deferred.succeed(ready, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseCommit)),
                  Effect.andThen(sink.commitCommand(input)),
                )
              : sink.commitCommand(input),
        }),
      },
    ).pipe(Layer.provideMerge(ThreadPolicyRegistry.layer));
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* activate();
      yield* settings.updateSettings({ defaultThreadPolicySelection: selection });
      const pending = yield* orchestrator.dispatch(command).pipe(Effect.forkScoped);
      yield* Deferred.await(ready);
      const laterSelection = { ...selection, config: { label: "Later default" } };
      yield* settings.updateSettings({ defaultThreadPolicySelection: laterSelection });
      yield* Deferred.succeed(releaseCommit, undefined);
      yield* Fiber.join(pending);
      assert.deepEqual(
        (yield* orchestrator.getThreadPolicy({ threadId: command.threadId })).binding,
        { ...selection, revision: 1 },
      );
      const next = create("defaults-after-settings-change");
      yield* orchestrator.dispatch(next);
      assert.deepEqual((yield* orchestrator.getThreadPolicy({ threadId: next.threadId })).binding, {
        ...laterSelection,
        revision: 1,
      });
    }).pipe(Effect.provide(runtime));
  }).pipe(Effect.scoped),
);

it.effect(
  "scoped controls recover the original command after later rebinding, compaction and plugin unload",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const pluginScope = yield* activate();
      yield* createPolicyProject;
      const created = create("policy-scoped");
      yield* orchestrator.dispatch(created);
      const request: ThreadPolicyRebindRequest = {
        scope: {
          environmentId: policyEnvironmentId,
          projectId: created.projectId,
          threadId: created.threadId,
        },
        commandId: CommandId.make("policy-scoped:rebind"),
        expectedBindingRevision: 1,
        selection,
      };
      assert.deepEqual(yield* orchestrator.recoverThreadPolicy(request, policyScopes), {
        status: "missing",
        commandId: request.commandId,
      });
      const first = yield* orchestrator.rebindThreadPolicy(request, policyScopes);
      assert.isFalse(first.replayed);
      yield* orchestrator.rebindThreadPolicy(
        {
          ...request,
          commandId: CommandId.make("policy-scoped:later"),
          expectedBindingRevision: 2,
          selection: { ...selection, config: { label: "Later" } },
        },
        policyScopes,
      );
      yield* sql`DELETE FROM orchestration_events WHERE command_id = ${request.commandId}`;
      yield* Scope.close(pluginScope, Exit.void);
      const read = yield* orchestrator.getScopedThreadPolicy(
        { scope: request.scope, limit: 2 },
        policyScopes,
      );
      assert.strictEqual(read.binding.revision, 3);
      assert.deepEqual(read.availability, { available: false, reason: "unavailable" });
      assert.deepEqual(
        read.history.entries.map((entry) => entry.binding.revision),
        [3, 2],
      );
      assert.strictEqual(read.history.nextBeforeRevision, 2);
      const recovered = yield* orchestrator.recoverThreadPolicy(request, policyScopes);
      assert.deepEqual(recovered, {
        status: "committed",
        commandId: request.commandId,
        binding: first.binding,
        sequence: first.sequence,
      });
      assert.deepEqual(yield* orchestrator.rebindThreadPolicy(request, policyScopes), {
        ...first,
        replayed: true,
      });
      const changed = {
        ...request,
        selection: { ...selection, config: { label: "Changed request" } },
      };
      assert.strictEqual(
        (yield* orchestrator.recoverThreadPolicy(changed, policyScopes).pipe(Effect.flip)).code,
        "command-conflict",
      );
      assert.strictEqual(
        (yield* orchestrator.rebindThreadPolicy(changed, policyScopes).pipe(Effect.flip)).code,
        "command-conflict",
      );
      assert.strictEqual(
        (yield* orchestrator
          .recoverThreadPolicy({ ...request, commandId: created.commandId }, policyScopes)
          .pipe(Effect.flip)).code,
        "command-conflict",
      );
      const raw = yield* orchestrator
        .dispatch({
          type: "thread.policy.rebind",
          threadId: created.threadId,
          commandId: request.commandId,
          expectedBindingRevision: 1,
          selection: changed.selection,
        })
        .pipe(Effect.flip);
      assert.strictEqual(raw._tag, "ThreadPolicyOperationError");
    }).pipe(Effect.provide(layerScopedRuntime("thread-policy-scoped-recovery")), Effect.scoped),
);

it.effect(
  "scoped controls enforce authority and persist exact terminal refusals without retrying",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* activate();
      yield* createPolicyProject;
      const created = create("policy-scoped-refusal");
      yield* orchestrator.dispatch(created);
      const request: ThreadPolicyRebindRequest = {
        scope: {
          environmentId: policyEnvironmentId,
          projectId: created.projectId,
          threadId: created.threadId,
        },
        commandId: CommandId.make("policy-scoped-refusal:rebind"),
        expectedBindingRevision: 2,
        selection,
      };
      assert.strictEqual(
        (yield* orchestrator.getScopedThreadPolicy({ scope: request.scope }, []).pipe(Effect.flip))
          .code,
        "forbidden",
      );
      assert.strictEqual(
        (yield* orchestrator
          .rebindThreadPolicy(request, [AuthOrchestrationReadScope])
          .pipe(Effect.flip)).code,
        "forbidden",
      );
      assert.strictEqual(
        (yield* orchestrator
          .recoverThreadPolicy(request, [AuthOrchestrationReadScope])
          .pipe(Effect.flip)).code,
        "forbidden",
      );
      for (const scope of [
        { ...request.scope, environmentId: EnvironmentId.make("other-environment") },
        { ...request.scope, projectId: ProjectId.make("other-project") },
        { ...request.scope, threadId: ThreadId.make("missing-thread") },
      ]) {
        assert.strictEqual(
          (yield* orchestrator.getScopedThreadPolicy({ scope }, policyScopes).pipe(Effect.flip))
            .code,
          "invalid-scope",
        );
        assert.strictEqual(
          (yield* orchestrator
            .rebindThreadPolicy({ ...request, scope }, policyScopes)
            .pipe(Effect.flip)).code,
          "invalid-scope",
        );
        assert.strictEqual(
          (yield* orchestrator
            .recoverThreadPolicy({ ...request, scope }, policyScopes)
            .pipe(Effect.flip)).code,
          "invalid-scope",
        );
      }
      const error = yield* orchestrator.rebindThreadPolicy(request, policyScopes).pipe(Effect.flip);
      assert.strictEqual(error.code, "refused");
      assert.strictEqual(error.refusal?.reason, "stale-binding");
      const recovered = yield* orchestrator.recoverThreadPolicy(request, policyScopes);
      assert.strictEqual(recovered.status, "rejected");
      if (recovered.status === "rejected")
        assert.strictEqual(recovered.refusal?.reason, "stale-binding");
      assert.strictEqual(
        (yield* orchestrator.rebindThreadPolicy(request, policyScopes).pipe(Effect.flip)).code,
        "refused",
      );
      assert.strictEqual(
        (yield* orchestrator
          .rebindThreadPolicy({ ...request, expectedBindingRevision: 1 }, policyScopes)
          .pipe(Effect.flip)).code,
        "command-conflict",
      );
      assert.strictEqual(
        (yield* orchestrator.getScopedThreadPolicy({ scope: request.scope }, policyScopes)).binding
          .revision,
        1,
      );
    }).pipe(Effect.provide(layerScopedRuntime("thread-policy-scoped-refusal")), Effect.scoped),
);

it.effect(
  "keeps selected kinds stable and retains replay, history and Stop when their code unloads",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const scope = yield* activate();
      const ordinary = create("policy-ordinary");
      const custom = create("policy-custom", selection);
      yield* orchestrator.dispatch(ordinary);
      yield* orchestrator.dispatch(custom);
      assert.deepEqual(
        (yield* orchestrator.getThreadPolicy({ threadId: ordinary.threadId })).binding,
        BUILTIN_CHAT_POLICY_BINDING,
      );
      assert.deepEqual(
        (yield* orchestrator.getThreadPolicy({ threadId: custom.threadId })).binding,
        { ...selection, revision: 1 },
      );

      const rebind = {
        type: "thread.policy.rebind",
        commandId: CommandId.make("policy-ordinary:rebind"),
        threadId: ordinary.threadId,
        expectedBindingRevision: 1,
        selection,
      } satisfies OrchestrationV2Command;
      yield* orchestrator.dispatch(rebind);
      yield* register(otherDeclaration);
      const bound = yield* orchestrator.getThreadPolicy({ threadId: ordinary.threadId });
      assert.deepEqual(bound.binding, { ...selection, revision: 2 });
      assert.deepEqual(
        bound.history.entries.map((entry) => entry.binding.revision),
        [2, 1],
      );
      const stale = yield* orchestrator
        .dispatch({
          ...rebind,
          commandId: CommandId.make("policy-ordinary:stale-rebind"),
          selection: BUILTIN_CHAT_POLICY_BINDING,
        })
        .pipe(Effect.flip);
      assert.strictEqual(stale._tag, "ThreadPolicyRefusal");
      if (stale._tag === "ThreadPolicyRefusal") assert.strictEqual(stale.reason, "stale-binding");
      const invalid = yield* orchestrator
        .dispatch({
          ...rebind,
          commandId: CommandId.make("policy-ordinary:invalid-config"),
          expectedBindingRevision: 2,
          selection: { ...selection, config: { label: 4 } },
        })
        .pipe(Effect.flip);
      assert.strictEqual(invalid._tag, "ThreadPolicyRefusal");
      if (invalid._tag === "ThreadPolicyRefusal")
        assert.strictEqual(invalid.reason, "invalid-config");

      yield* Scope.close(scope, Exit.void);
      const unavailable = yield* orchestrator.getThreadPolicy({ threadId: ordinary.threadId });
      assert.deepEqual(unavailable.binding, bound.binding);
      assert.deepEqual(unavailable.availability, { available: false, reason: "unavailable" });
      assert.deepEqual(unavailable.history, bound.history);
      assert.isTrue((yield* orchestrator.dispatch(rebind)).replayed);
      const send = yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("policy-ordinary:unavailable-send"),
          threadId: ordinary.threadId,
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("policy-ordinary:message"),
          text: "Must wait for the selected policy",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        })
        .pipe(Effect.flip);
      assert.strictEqual(send._tag, "ThreadPolicyRefusal");
      if (send._tag === "ThreadPolicyRefusal") assert.strictEqual(send.reason, "unavailable");
      assert.isEmpty((yield* orchestrator.getThreadProjection(ordinary.threadId)).messages);
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("policy-ordinary:stop"),
        threadId: ordinary.threadId,
      });
      assert.deepEqual(
        (yield* orchestrator.getThreadPolicy({ threadId: ordinary.threadId })).binding,
        bound.binding,
      );
    }).pipe(Effect.provide(layerRuntime("thread-policy-selection")), Effect.scoped),
);

it.effect(
  "refuses busy rebinding and retains Stop and queued cancellation after policy unload",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const scope = yield* activate();
      const command = create("policy-queue", selection);
      const threadId = command.threadId;
      yield* orchestrator.dispatch(command);
      const firstMessage = {
        type: "message.dispatch",
        commandId: CommandId.make("policy-queue:first"),
        threadId,
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make("policy-queue:first"),
        text: "Prepare the first turn",
        attachments: [],
        dispatchMode: { type: "defer_start" },
      } satisfies OrchestrationV2Command;
      yield* orchestrator.dispatch(firstMessage);
      yield* orchestrator.dispatch({
        ...firstMessage,
        commandId: CommandId.make("policy-queue:second"),
        messageId: MessageId.make("policy-queue:second"),
        text: "Then run the queued turn",
        dispatchMode: { type: "queue_after_active" },
      });
      const before = yield* orchestrator.getThreadProjection(threadId);
      const first = before.runs.find((run) => run.status === "preparing");
      const queued = before.runs.find((run) => run.status === "queued");
      assert.isDefined(first);
      assert.isDefined(queued);
      if (first === undefined || queued === undefined) return;
      const busy = yield* orchestrator
        .dispatch({
          type: "thread.policy.rebind",
          commandId: CommandId.make("policy-queue:busy-rebind"),
          threadId,
          expectedBindingRevision: 1,
          selection: BUILTIN_CHAT_POLICY_BINDING,
        })
        .pipe(Effect.flip);
      assert.strictEqual(busy._tag, "ThreadPolicyRefusal");
      if (busy._tag === "ThreadPolicyRefusal") assert.strictEqual(busy.reason, "busy");

      yield* Scope.close(scope, Exit.void);
      const releaseRun = yield* orchestrator
        .dispatch({
          type: "prepared-run.release",
          commandId: CommandId.make("policy-queue:release"),
          threadId,
          runId: first.id,
        })
        .pipe(Effect.flip);
      assert.strictEqual(releaseRun._tag, "ThreadPolicyRefusal");
      yield* sink.write({
        events: [
          {
            id: EventId.make("policy-queue:first-cancelled"),
            type: "run.updated",
            threadId,
            runId: first.id,
            occurredAt: first.requestedAt,
            payload: { ...first, status: "cancelled", completedAt: first.requestedAt },
          },
        ],
      });
      yield* orchestrator.resumeQueuedRuns;
      const parked = yield* orchestrator.getThreadProjection(threadId);
      assert.strictEqual(parked.runs.find((run) => run.id === queued.id)?.status, "queued");
      assert.deepEqual(parked.attempts, before.attempts);
      const resume = yield* orchestrator
        .dispatch({
          type: "queue.resume",
          commandId: CommandId.make("policy-queue:resume"),
          threadId,
        })
        .pipe(Effect.flip);
      assert.strictEqual(resume._tag, "ThreadPolicyRefusal");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("policy-queue:stop"),
        threadId,
      });
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      const held = stopped.runs.find((run) => run.id === queued.id);
      assert.strictEqual(held?.status, "queued");
      assert.isTrue(held?.queueHeld);
      assert.deepEqual(stopped.attempts, before.attempts);
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("policy-queue:cancel"),
        threadId,
        runId: queued.id,
      });
      assert.strictEqual(
        (yield* orchestrator.getThreadProjection(threadId)).runs.find((run) => run.id === queued.id)
          ?.status,
        "cancelled",
      );
      const policy = yield* orchestrator.getThreadPolicy({ threadId });
      assert.deepEqual(policy.binding, { ...selection, revision: 1 });
      assert.deepEqual(policy.availability, { available: false, reason: "unavailable" });
    }).pipe(Effect.provide(layerRuntime("thread-policy-queue")), Effect.scoped),
);
const liveTurnAdapter = (
  events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>,
  cwd: string,
) => {
  const driver = ProviderDriverKind.make("codex");
  return {
    instanceId: providerInstanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.map(DateTime.now, (now) => ({
        instanceId: providerInstanceId,
        driver,
        providerSessionId: input.providerSessionId,
        providerSession: {
          id: input.providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd,
          model: modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.fromQueue(events),
        ensureThread: ({ threadId }) =>
          Effect.succeed({
            id: ProviderThreadId.make(`provider-thread:${threadId}`),
            driver,
            providerInstanceId,
            providerSessionId: input.providerSessionId,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          }),
        resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
        startTurn: (turn) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: { driver, nativeId: `native:${turn.attemptId}`, strength: "strong" },
                ordinal: turn.providerTurnOrdinal,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            });
          }),
        steerTurn: () => Effect.die("A refused steer must never reach the provider."),
        interruptTurn: () => Effect.void,
        respondToRuntimeRequest: () => Effect.die("unused"),
        readThreadSnapshot: () => Effect.die("unused"),
        rollbackThread: () => Effect.die("unused"),
        forkThread: () => Effect.die("unused"),
      })),
  } satisfies ProviderAdapter.ProviderAdapterV2["Service"];
};

it.effect("Stop interrupts a live turn behind a steer its policy refused", () =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    const cwd = yield* checkpointWorkspace("thread-policy-steer-stop");
    const layerRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "thread-policy-steer-stop" },
      ProviderAdapterRegistry.layerSingle(liveTurnAdapter(events, cwd)),
      { runEffectWorker: false },
    ).pipe(Layer.provideMerge(ThreadPolicyRegistry.layer));
    return yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const scope = yield* activate();
      const threadId = create("policy-steer-stop", selection).threadId;
      yield* orchestrator.dispatch(create("policy-steer-stop", selection));
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      const turnRunning = yield* watch(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("policy-steer-stop:first"),
        threadId,
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make("policy-steer-stop:first"),
        text: "Start the first turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* worker.drain();
      yield* Fiber.join(turnRunning);
      const running = yield* orchestrator.getThreadProjection(threadId);
      const liveRun = running.runs.find((run) => run.status === "running");
      assert.isDefined(liveRun);
      if (liveRun === undefined) return;

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("policy-steer-stop:steer"),
        threadId,
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make("policy-steer-stop:steer"),
        text: "Steer the running turn",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: liveRun.id },
      });
      // The plugin unloads before the worker claims the steer, so its policy can no
      // longer be resolved and the worker parks the effect instead of running it.
      yield* Scope.close(scope, Exit.void);
      yield* worker.drain();
      const steerEffectId = `effect:policy-steer-stop:steer:provider-turn.steer:${running.providerTurns[0]?.id}`;
      const parked = yield* outbox.get(steerEffectId);
      assert.isTrue(Option.exists(parked, (effect) => effect.status === "pending"));

      const stop = {
        type: "thread.stop",
        commandId: CommandId.make("policy-steer-stop:stop"),
        threadId,
      } satisfies OrchestrationV2Command;
      yield* orchestrator.dispatch(stop);
      // This provider never confirms Stop, so the interrupt gives up waiting at its bound.
      const drained = yield* Effect.forkChild(worker.drain());
      yield* TestClock.adjust("2 seconds");
      yield* Fiber.join(drained);
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      assert.strictEqual(stopped.runs.find((run) => run.id === liveRun.id)?.status, "interrupted");
      assert.strictEqual(Option.getOrThrow(yield* outbox.get(steerEffectId)).status, "cancelled");

      yield* activate();
      const nextTurnRunning = yield* watch(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("policy-steer-stop:later"),
        threadId,
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make("policy-steer-stop:later"),
        text: "Start later user work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* worker.drain();
      yield* Fiber.join(nextTurnRunning);
      const later = yield* orchestrator.getThreadProjection(threadId);
      const laterRun = later.runs.find((run) => run.status === "running");
      assert.isDefined(laterRun);
      if (laterRun === undefined) return;
      const laterTurn = later.providerTurns.find(
        (turn) => turn.runAttemptId === laterRun.activeAttemptId,
      );
      assert.isDefined(laterTurn);
      if (laterTurn === undefined) return;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("policy-steer-stop:later-steer"),
        threadId,
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make("policy-steer-stop:later-steer"),
        text: "Steer later user work",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: laterRun.id },
      });
      const laterSteerId = `effect:policy-steer-stop:later-steer:provider-turn.steer:${laterTurn.id}`;
      assert.strictEqual(Option.getOrThrow(yield* outbox.get(laterSteerId)).status, "pending");
      assert.isTrue((yield* orchestrator.dispatch(stop)).replayed);
      const stale = yield* orchestrator
        .dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("policy-steer-stop:stale-interrupt"),
          threadId,
          runId: liveRun.id,
        })
        .pipe(Effect.flip);
      assert.strictEqual(stale._tag, "OrchestratorDispatchError");
      assert.strictEqual(Option.getOrThrow(yield* outbox.get(laterSteerId)).status, "pending");
      assert.strictEqual(
        (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.id === laterRun.id,
        )?.status,
        "running",
      );
    }).pipe(Effect.provide(layerRuntime));
  }),
);
