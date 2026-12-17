import { assert, it } from "@effect/vitest";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  type OrchestrationV2Command,
  type ThreadPolicySelection,
} from "@t3tools/contracts";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import type { FeatureThreadKindDeclaration } from "@t3tools/plugin-api/feature-thread-policy";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadPolicyRegistry from "../plugins/ThreadPolicyRegistry.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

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
  Effect.map(Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>(), (events) => [
    liveTurnAdapter(events, "/fixture", [], []),
  ]),
);
const layerRuntime = (name: string) =>
  ProviderReplayHarness.layerWithRegistry({ name }, providerLayer, { runEffectWorker: false }).pipe(
    Layer.provideMerge(ThreadPolicyRegistry.layer),
  );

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
      yield* orchestrator.dispatch({
        type: "prepared-run.fail",
        commandId: CommandId.make("policy-queue:preparation-failed"),
        threadId,
        runId: first.id,
        failure: {
          class: "validation_error",
          message: "Workspace preparation failed",
          code: null,
          retryable: false,
        },
      });
      yield* orchestrator.resumeQueuedRuns;
      const parked = yield* orchestrator.getThreadProjection(threadId);
      assert.strictEqual(parked.runs.find((run) => run.id === queued.id)?.status, "queued");
      assert.strictEqual(parked.runs.find((run) => run.id === first.id)?.status, "failed");
      assert.deepEqual(
        parked.attempts.map((attempt) => attempt.id),
        before.attempts.map((attempt) => attempt.id),
      );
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
      assert.deepEqual(stopped.attempts, parked.attempts);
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

it.effect("a delegated child starts its own binding history at revision 1", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const scope = yield* activate();
    const parent = create("policy-delegated-parent", selection);
    yield* orchestrator.dispatch(parent);
    yield* orchestrator.dispatch({
      type: "thread.policy.rebind",
      commandId: CommandId.make("policy-delegated-parent:rebind"),
      threadId: parent.threadId,
      expectedBindingRevision: 1,
      selection: BUILTIN_CHAT_POLICY_BINDING,
    });
    yield* orchestrator.dispatch({
      type: "thread.policy.rebind",
      commandId: CommandId.make("policy-delegated-parent:rebind-again"),
      threadId: parent.threadId,
      expectedBindingRevision: 2,
      selection,
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("policy-delegated-parent:message"),
      threadId: parent.threadId,
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make("policy-delegated-parent:message"),
      text: "Review the change with a helper",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
    const parentRun = (yield* orchestrator.getThreadProjection(parent.threadId)).runs.at(-1)!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("policy-delegated-parent:delegate"),
      parentThreadId: parent.threadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Review the helper change",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const childThreadId = (yield* orchestrator.getThreadProjection(parent.threadId)).subagents[0]!
      .childThreadId!;
    assert.deepEqual((yield* orchestrator.getThreadPolicy({ threadId: parent.threadId })).binding, {
      ...selection,
      revision: 3,
    });
    assert.deepEqual((yield* orchestrator.getThreadPolicy({ threadId: childThreadId })).binding, {
      ...selection,
      revision: 1,
    });
    yield* Scope.close(scope, Exit.void);
  }).pipe(Effect.provide(layerRuntime("thread-policy-delegated")), Effect.scoped),
);
const liveTurnAdapter = (
  events: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>,
  cwd: string,
  steers: MessageId[],
  interrupts: ProviderTurnId[],
) => {
  const driver = ProviderDriverKind.make("codex");
  return {
    instanceId: providerInstanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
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
          capabilities: CodexProviderCapabilities,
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
        steerTurn: ({ message }) => Effect.sync(() => void steers.push(message.messageId)),
        interruptTurn: ({ providerTurnId }) =>
          Effect.sync(() => void interrupts.push(providerTurnId)),
        respondToRuntimeRequest: () => Effect.die("unused"),
        readThreadSnapshot: () => Effect.die("unused"),
        rollbackThread: () => Effect.die("unused"),
        forkThread: () => Effect.die("unused"),
      })),
  } satisfies ProviderAdapter.ProviderAdapter["Service"];
};

it.effect.each(["thread.stop", "thread.delete"] as const)(
  "%s clears a policy-deferred steer even after its retry time",
  (action) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
      const cwd = yield* checkpointWorkspace("thread-policy-steer-stop");
      const steers: MessageId[] = [];
      const interrupts: ProviderTurnId[] = [];
      const layerRuntime = ProviderReplayHarness.layerWithRegistry(
        { name: "thread-policy-steer-stop" },
        ProviderAdapterRegistry.layerSingle(liveTurnAdapter(events, cwd, steers, interrupts)),
        { runEffectWorker: false },
      ).pipe(Layer.provideMerge(ThreadPolicyRegistry.layer));
      return yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const scope = yield* activate();
        const threadId = create("policy-steer-stop", selection).threadId;
        yield* orchestrator.dispatch(create("policy-steer-stop", selection));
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
        yield* orchestrator.streamStoredEvents.pipe(
          Stream.filter(
            ({ event }) =>
              event.threadId === threadId &&
              event.type === "provider-turn.updated" &&
              event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        const running = yield* orchestrator.getThreadProjection(threadId);
        const liveRun = Option.getOrThrow(
          Option.fromUndefinedOr(running.runs.find((run) => run.status === "running")),
        );
        const turn = Option.getOrThrow(
          Option.fromUndefinedOr(running.providerTurns.find((turn) => turn.status === "running")),
        );

        const steer = (id: string) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(id),
            threadId,
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make(id),
            text: "Steer the running turn",
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId: liveRun.id },
          });
        yield* steer("policy-steer-stop:accepted");
        yield* worker.drain();
        assert.deepEqual(steers, [MessageId.make("policy-steer-stop:accepted")]);

        yield* steer("policy-steer-stop:refused");
        yield* Scope.close(scope, Exit.void);
        yield* worker.drain();
        assert.deepEqual(steers, [MessageId.make("policy-steer-stop:accepted")]);
        assert.deepEqual(interrupts, []);

        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const deferred = outbox.get(
          `effect:policy-steer-stop:refused:provider-turn.steer:${turn.id}`,
        );
        assert.strictEqual(Option.getOrThrow(yield* deferred).status, "pending");
        yield* TestClock.adjust("31 seconds");
        const command = {
          type: action,
          commandId: CommandId.make("policy-steer-stop:stop"),
          threadId,
        };
        yield* orchestrator.dispatch(command);
        assert.strictEqual(Option.getOrThrow(yield* deferred).status, "cancelled");
        assert.isTrue((yield* orchestrator.dispatch(command)).replayed);
        if (action === "thread.delete") return;
        const drained = yield* Effect.forkChild(worker.drain());
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(drained);
        assert.deepEqual(interrupts, [turn.id]);
        const stopped = yield* orchestrator.getThreadProjection(threadId);
        assert.strictEqual(
          stopped.runs.find((run) => run.id === liveRun.id)?.status,
          "interrupted",
        );
        yield* register(declaration);
        yield* TestClock.adjust("30 seconds");
        yield* worker.drain();
        assert.deepEqual(steers, [MessageId.make("policy-steer-stop:accepted")]);
      }).pipe(Effect.provide(layerRuntime));
    }),
);
