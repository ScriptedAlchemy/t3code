import * as NodeServices from "@effect/platform-node/NodeServices";
import { vi } from "vite-plus/test";
import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  EventId,
  MessageId,
  TurnItemId,
  RunId,
  RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import type { FeatureThreadRoutingInput } from "@t3tools/plugin-api/feature-thread-policy";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import { makeSqlStatementCounter } from "../../benchmarks/SqlStatementCounter.integration.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ThreadPolicyRegistry from "../plugins/ThreadPolicyRegistry.ts";
import * as DomainStore from "../plugins/DomainStore.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PolicyApproval from "./PolicyApproval.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadPolicyApprovalWorker from "./ThreadPolicyApprovalWorker.ts";
import { buildBoundedThreadStreamSnapshot } from "./ThreadStream.ts";
import { makeControlledProvider } from "../../testkit/ControlledProvider.ts";
import {
  activate,
  awaitProviderTurn,
  awaitRunStatus,
  create,
  createProject,
  decodeState,
  identity,
  layerRuntime,
  plan,
  providerInstanceId,
  send,
} from "../../testkit/ThreadPolicyChildWorkFixture.ts";

const routeReplacement = (input: FeatureThreadRoutingInput) => {
  const prepared = plan(decodeState(input.snapshot.state).count + 1, [
    {
      type: "related-work.create",
      key: "review",
      initialExecutionKey: "initial",
      task: "Review the captured prompt",
    },
  ]);
  return input.command.text === "Review before starting"
    ? {
        type: "needs-approval" as const,
        replacement: true as const,
        summary: "Start the review child",
        plan: prepared,
      }
    : { type: "replace" as const, plan: prepared };
};

const makeSource = (id: string, request = "Review this change") => {
  const { initialMessage: _draft, ...parent } = create(id);
  const source = {
    ...send(parent.threadId, id + ":source", request),
    dispatchMode: { type: "start_immediately" as const },
  };
  return { parent, source };
};

const getOwnedExecution = Effect.fn("ReplacementTest.getOwnedExecution")(function* (
  threadId: ThreadId,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const parent = yield* orchestrator.getThreadProjection(threadId);
  assert.lengthOf(parent.runs, 1);
  assert.lengthOf(parent.subagents, 1);
  const run = parent.runs[0]!;
  const task = parent.subagents[0]!;
  assert.strictEqual(task.runId, run.id);
  if (!task.childThreadId || !task.policyOwnership)
    return yield* Effect.die("Expected one policy-owned child");
  const child = yield* orchestrator.getThreadProjection(task.childThreadId);
  assert.lengthOf(child.runs, 1);
  const childRun = child.runs[0]!;
  assert.deepEqual(run.routingCoordinator, {
    owner: task.policyOwnership,
    taskId: task.id,
    childThreadId: task.childThreadId,
    childRunId: childRun.id,
  });
  assert.strictEqual(childRun.policyWork?.key, "initial");
  assert.strictEqual(childRun.policyWork?.parentRunId, run.id);
  assert.isEmpty(parent.providerTurns);
  return { run, childId: task.childThreadId, childRunId: childRun.id };
});

it.effect.each(["completed", "failed"] as const)(
  "reopens an accepted coordinator and delivers exactly one child %s without starting the source provider",
  (status) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-replacement-" });
      const database = path.join(root, "state.sqlite");
      const starts: Array<{ threadId: ThreadId; runId: RunId }> = [];
      const provider = yield* makeControlledProvider(providerInstanceId, {
        beforeStart: ({ threadId, runId, message }) =>
          Effect.sync(() => {
            starts.push({ threadId, runId });
            if (starts.length === 2)
              assert.include(message.text, "Apply the fixture recommendation.");
          }),
      });
      const { parent, source } = makeSource("replace-" + status);
      const runtime = () =>
        layerRuntime("replacement-restart", undefined, provider.layer, database);
      const accepted = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* activate(routeReplacement, undefined, 21);
        yield* createProject(root);
        yield* orchestrator.dispatch(parent);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TRIGGER reject_replacement_receipt BEFORE INSERT ON orchestration_command_receipts
        WHEN NEW.command_id IN ('replace-completed:source', 'replace-failed:source') BEGIN SELECT RAISE(ABORT, 'reject receipt'); END`;
        assert.isTrue(Result.isFailure(yield* orchestrator.dispatch(source).pipe(Effect.result)));
        assert.isEmpty((yield* orchestrator.getThreadProjection(parent.threadId)).runs);
        assert.isEmpty((yield* orchestrator.getThreadProjection(parent.threadId)).subagents);
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const domains = yield* DomainStore.DomainStore;
        assert.isEmpty(yield* outbox.listByCommandId(source.commandId));
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(source.commandId)));
        assert.isNull(yield* domains.inspect(identity(parent.threadId)));
        yield* sql`DROP TRIGGER reject_replacement_receipt`;
        const receipt = yield* orchestrator.dispatch(source);
        const projection = yield* orchestrator.getThreadProjection(parent.threadId);
        assert.deepEqual(
          projection.messages.map(({ id, text }) => ({ id, text })),
          [{ id: source.messageId, text: source.text }],
        );
        const ids = yield* getOwnedExecution(parent.threadId);
        assert.strictEqual(ids.run.status, "running");
        assert.strictEqual(ids.run.userMessageId, source.messageId);
        return { ...ids, sequence: receipt.sequence };
      }).pipe(Effect.provide(runtime()), Effect.scoped);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const registry = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
        yield* registry.configure({ format: 1, plugins: [] });
        yield* registry.finish;
        yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService.use((service) =>
          service.reconcile("startup"),
        ).pipe(
          Effect.provide(
            ProviderRuntimeRecovery.layer.pipe(
              Layer.provide(Layer.merge(IdAllocator.layer, ServerSettings.layerTest())),
              Layer.provide(SecureRandom.layerWebCrypto),
            ),
          ),
        );
        assert.strictEqual((yield* getOwnedExecution(parent.threadId)).run.status, "running");
        const replay = yield* orchestrator.dispatch(source);
        assert.isTrue(replay.replayed);
        assert.strictEqual(replay.sequence, accepted.sequence);
        yield* worker.drain();
        assert.isEmpty(starts);
        const held = yield* orchestrator.getThreadProjection(accepted.childId);
        assert.strictEqual(held.runs[0]?.status, "starting");
        const downgraded = yield* activate(routeReplacement, undefined, 11);
        yield* TestClock.adjust("31 seconds");
        yield* worker.drain();
        assert.isEmpty(starts, "Format 11 cannot start a format-12 initial execution");
        const stillHeld = yield* orchestrator.getThreadProjection(accepted.childId);
        assert.strictEqual(stillHeld.runs[0]?.status, "starting");
        assert.deepEqual(stillHeld.runs[0]?.policyWork, held.runs[0]?.policyWork);
        yield* Scope.close(downgraded, Exit.void);
        yield* activate(routeReplacement, undefined, 21);
        yield* TestClock.adjust("31 seconds");
        yield* worker.drain();
        yield* awaitProviderTurn(accepted.childId, accepted.childRunId);
        if (status === "completed") {
          const sink = yield* EventSink.EventSinkV2;
          const now = yield* DateTime.now;
          yield* sink.write({
            events: [
              {
                id: EventId.make("replacement-answer-event"),
                type: "turn-item.updated",
                threadId: accepted.childId,
                runId: accepted.childRunId,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make("replacement-answer"),
                  type: "assistant_message",
                  threadId: accepted.childId,
                  runId: accepted.childRunId,
                  ordinal: 100,
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  status: "completed",
                  title: null,
                  messageId: MessageId.make("replacement-answer"),
                  text: "Apply the fixture recommendation.",
                  streaming: false,
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ],
          });
        }
        yield* provider.finish(accepted.childRunId, status);
        yield* awaitRunStatus(parent.threadId, accepted.run.id, status, 0);
        yield* worker.drain();
        const settled = (yield* getOwnedExecution(parent.threadId)).run;
        assert.strictEqual(settled.status, status);
        const child = yield* orchestrator.getThreadProjection(accepted.childId);
        const terminal = child.runs.find((run) => run.id === accepted.childRunId)!;
        const sink = yield* EventSink.EventSinkV2;
        const result = yield* sink
          .stream({
            threadId: parent.threadId,
            afterSequence: 0,
            eventType: "context-transfer.created",
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "context-transfer.created" &&
                event.payload.type === "subagent_result" &&
                event.payload.sourceThreadId === accepted.childId &&
                event.payload.sourcePoint.runId === accepted.childRunId &&
                event.payload.targetThreadId === parent.threadId &&
                event.payload.targetRunId === accepted.run.id,
            ),
            Stream.runHead,
          );
        assert.isTrue(Option.isSome(result));
        yield* sink.writeWithEffects({
          commandId: CommandId.make("late-child-result-" + status),
          events: [
            {
              id: EventId.make("late-child-result-" + status),
              threadId: accepted.childId,
              runId: accepted.childRunId,
              type: "run.updated",
              occurredAt: yield* DateTime.now,
              payload: terminal,
            },
          ],
          effects: [],
        });
        yield* worker.drain();
        assert.deepEqual((yield* getOwnedExecution(parent.threadId)).run, settled);
      }).pipe(Effect.provide(runtime()), Effect.scoped);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const registry = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
        yield* registry.finish;
        assert.isTrue((yield* orchestrator.dispatch(source)).replayed);
        yield* worker.drain();
        const owner = yield* getOwnedExecution(parent.threadId);
        assert.strictEqual(owner.run.status, status);
        const finalParent = yield* orchestrator.getThreadProjection(parent.threadId);
        const results = finalParent.contextTransfers.filter(
          (item) => item.type === "subagent_result",
        );
        assert.deepEqual(
          results.map((item) => [item.sourceThreadId, item.sourcePoint.runId, item.targetRunId]),
          [[accepted.childId, accepted.childRunId, accepted.run.id]],
        );
        assert.strictEqual(finalParent.subagents[0]?.status, status);
        assert.deepEqual(starts, [{ threadId: accepted.childId, runId: accepted.childRunId }]);
        if (status === "completed") {
          yield* activate(() => ({ type: "augment", plan: plan(2, []) }), undefined, 21);
          const request = send(
            parent.threadId,
            "after-replacement",
            "Implement the recommendations.",
          );
          yield* orchestrator.dispatch(request);
          yield* worker.drain();
          assert.strictEqual(starts[1]?.threadId, parent.threadId);
          assert.lengthOf(starts, 2);
        }
      }).pipe(Effect.provide(runtime()), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.each(["approve", "decline", "stop"] as const)(
  "applies a replacement approval exactly once on %s",
  (decision) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { parent, source } = makeSource("approval-" + decision, "Review before starting");
      let decisions = 0;
      yield* activate(
        (input) => {
          decisions++;
          return routeReplacement(input);
        },
        undefined,
        21,
      );
      yield* createProject();
      yield* orchestrator.dispatch(parent);
      const principal = "coordinator-test-session";
      yield* orchestrator
        .dispatch(source)
        .pipe(Effect.provideService(PolicyApproval.RequestPrincipal, principal));
      const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
      const scope = identity(parent.threadId).scope;
      const proposals = yield* orchestrator.listThreadPolicyApprovals({ scope }, scopes);
      assert.lengthOf(proposals, 1);
      const proposal = proposals[0]!;
      assert.strictEqual(proposal.status, "pending");
      assert.strictEqual(proposal.sourceCommandId, source.commandId);
      const before = yield* orchestrator.getThreadProjection(parent.threadId);
      assert.isEmpty(before.runs);
      assert.isEmpty(before.messages);
      assert.isEmpty(before.subagents);
      if (decision === "stop") {
        const stop = {
          type: "thread.stop" as const,
          threadId: parent.threadId,
          commandId: CommandId.make("stop-pending-proposal"),
        };
        yield* orchestrator.dispatch(stop);
        assert.isTrue((yield* orchestrator.dispatch(stop)).replayed);
      }
      const response = {
        scope,
        proposalId: proposal.id,
        digest: proposal.digest,
        decision: decision === "stop" ? ("approve" as const) : decision,
        commandId: CommandId.make("replacement-response-" + decision),
      };
      const outcome = yield* orchestrator.respondThreadPolicyApproval(response, scopes, principal);
      assert.deepEqual(
        yield* orchestrator.respondThreadPolicyApproval(response, scopes, principal),
        outcome,
      );
      assert.strictEqual(decisions, 1);
      const projection = yield* orchestrator.getThreadProjection(parent.threadId);
      if (decision === "approve") {
        assert.strictEqual(outcome.approval.status, "approved");
        assert.strictEqual(
          (yield* getOwnedExecution(parent.threadId)).run.userMessageId,
          source.messageId,
        );
        assert.lengthOf(projection.messages, 1);
      } else {
        assert.strictEqual(outcome.approval.status, decision === "stop" ? "cancelled" : "declined");
        assert.isEmpty(projection.messages);
        assert.isEmpty(projection.runs);
        assert.isEmpty(projection.subagents);
      }
    }).pipe(Effect.provide(layerRuntime("replacement-approval-" + decision)), Effect.scoped),
);

it.effect.each(["Stop", "its deadline"] as const)(
  "keeps an unresolved approval actionable beyond the reconnect window only until %s",
  (end) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const { parent, source } = makeSource("reconnect-approval", "Review before starting");
      const { threadId } = parent;
      yield* activate(routeReplacement, undefined, 21);
      yield* createProject();
      yield* orchestrator.dispatch(parent);
      yield* orchestrator
        .dispatch(source)
        .pipe(Effect.provideService(PolicyApproval.RequestPrincipal, "reviewer"));
      const [notice] = (yield* orchestrator.getThreadProjection(threadId)).turnItems;
      if (notice?.type !== "system_notice" || notice.policyApproval?.status !== "pending")
        return yield* Effect.die("Expected a pending approval");
      const { policyApproval: _approval, ...next } = notice;
      yield* sink.write({
        events: [
          {
            type: "turn-item.updated",
            id: EventId.make("after-approval"),
            threadId,
            occurredAt: yield* DateTime.now,
            payload: {
              ...next,
              id: TurnItemId.make("later-notice"),
              ordinal: notice.ordinal + 1,
              message: "Later notice",
            },
          },
        ],
      });
      const snapshot = yield* orchestrator.getThreadSnapshotWindow(threadId, { rowLimit: 1 });
      assert.isFalse(
        snapshot.projection.visibleTurnItems.some((row) => row.sourceItemId === notice.id),
      );
      const bounded = buildBoundedThreadStreamSnapshot(snapshot);
      const restored = bounded.projection.visibleTurnItems.filter(
        (row) => row.sourceItemId === notice.id,
      );
      assert.deepEqual(
        bounded.projection.visibleTurnItems.map((row) => row.sourceItemId),
        [notice.id, "later-notice"],
      );
      assert.lengthOf(restored, 1);
      assert.isTrue(restored[0]?.outsideHistoryWindow);
      assert.isTrue(bounded.projection.turnItems.some((item) => item.id === notice.id));
      if (end === "Stop") {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          threadId,
          commandId: CommandId.make("stop-reconnected"),
        });
      } else {
        const sweep = yield* ThreadPolicyApprovalWorker.makeSweep;
        yield* sweep();
        yield* TestClock.adjust("24 hours");
        yield* sweep();
      }
      const after = yield* orchestrator.getThreadSnapshotWindow(threadId, { rowLimit: 1 });
      assert.isUndefined(after.pendingPolicyApprovalItems);
      const loaded = yield* orchestrator.getThreadSnapshotWindow(threadId, { rowLimit: 10 });
      const card = loaded.projection.turnItems.find((item) => item.id === notice.id);
      assert.strictEqual(
        card?.type === "system_notice" ? card.policyApproval?.status : undefined,
        end === "Stop" ? "cancelled" : "expired",
      );
    }).pipe(
      Effect.provide(Layer.merge(layerRuntime("reconnect-approval"), ThreadCommandExecutor.layer)),
      Effect.scoped,
    ),
);

it.effect.each(["parent", "child"] as const)(
  "rejects a delayed promotion without explicit ownership after %s Stop",
  (stop) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      yield* activate(undefined, undefined, 10);
      yield* createProject();
      const parent = create("stop-fence");
      yield* orchestrator.dispatch(parent);
      const [task] = (yield* orchestrator.getThreadProjection(parent.threadId)).subagents;
      if (!task?.childThreadId) return yield* Effect.die("Expected an owned child");
      const threadId = task.childThreadId;
      yield* orchestrator.dispatch(send(parent.threadId, "stop-fence:enqueue", "enqueue"));
      const execution = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.policyWork?.key === "follow-up",
      );
      if (execution?.status !== "queued") return yield* Effect.die("Expected a queued execution");
      const { policyWork: _owner, ...stale } = execution;
      yield* orchestrator.dispatch({
        type: "thread.stop",
        threadId: stop === "parent" ? parent.threadId : threadId,
        commandId: CommandId.make("stop-fence:stop"),
      });
      const before = yield* orchestrator.getThreadProjection(threadId);
      const error = yield* sink
        .write({
          events: [
            {
              id: EventId.make("stop-fence:delayed"),
              type: "run.updated",
              threadId,
              runId: execution.id,
              occurredAt: yield* DateTime.now,
              payload: { ...stale, status: "starting" },
            },
          ],
        })
        .pipe(Effect.flip);
      assert.include(error.cause, { _tag: "ThreadPolicyRefusal", reason: "stale-decision" });
      assert.deepEqual(yield* orchestrator.getThreadProjection(threadId), before);
    }).pipe(Effect.provide(layerRuntime("stop-fence")), Effect.scoped),
);

it.effect.each(["starting", "queued"] as const)(
  "keeps the ownership of a run created as %s through its batch after Stop",
  (created) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      yield* activate(undefined, undefined, 10);
      yield* createProject();
      const parent = create("batch-fence");
      yield* orchestrator.dispatch(parent);
      const [task] = (yield* orchestrator.getThreadProjection(parent.threadId)).subagents;
      if (!task?.childThreadId) return yield* Effect.die("Expected an owned child");
      const threadId = task.childThreadId;
      yield* orchestrator.dispatch(send(parent.threadId, "batch-fence:enqueue", "enqueue"));
      const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (run) => run.policyWork?.key === "follow-up",
      );
      if (!queued?.policyWork) return yield* Effect.die("Expected a queued execution");
      const { policyWork, ...ownerless } = queued;
      const occurredAt = yield* DateTime.now;
      const createAndStart = (key: string, ordinal: number) => {
        const run = {
          ...ownerless,
          id: RunId.make(key),
          userMessageId: MessageId.make(`${key}:message`),
          ordinal,
        };
        const event = { threadId, runId: run.id, occurredAt };
        return sink.write({
          events: [
            {
              ...event,
              id: EventId.make(`${key}:created`),
              type: "run.created",
              payload: { ...run, status: created, policyWork: { ...policyWork, key } },
            },
            {
              ...event,
              id: EventId.make(`${key}:started`),
              type: "run.updated",
              payload: { ...run, status: "starting" },
            },
          ],
        });
      };
      const runs = orchestrator
        .getThreadProjection(threadId)
        .pipe(Effect.map((child) => new Map(child.runs.map((run) => [String(run.id), run]))));

      yield* createAndStart("before-stop", 50);
      const live = (yield* runs).get("before-stop");
      assert.strictEqual(live?.status, "starting");
      assert.strictEqual(live?.policyWork?.key, "before-stop");

      yield* orchestrator.dispatch({
        type: "thread.stop",
        threadId,
        commandId: CommandId.make("batch-fence:stop"),
      });
      const error = yield* createAndStart("after-stop", 51).pipe(Effect.flip);
      assert.include(error.cause, { _tag: "ThreadPolicyRefusal", reason: "stale-decision" });
      assert.isFalse((yield* runs).has("after-stop"));

      // An explicit release hands the run to the user, so the Stop no longer holds it.
      const event = { threadId, runId: queued.id, occurredAt };
      yield* sink.write({
        events: [
          {
            ...event,
            id: EventId.make("batch-fence:released"),
            type: "run.policy-released",
            payload: { runId: queued.id },
          },
          {
            ...event,
            id: EventId.make("batch-fence:user-start"),
            type: "run.updated",
            payload: { ...ownerless, status: "starting" },
          },
        ],
      });
      const released = (yield* runs).get(queued.id);
      assert.strictEqual(released?.status, "starting");
      assert.isUndefined(released?.policyWork);
    }).pipe(Effect.provide(layerRuntime("batch-fence")), Effect.scoped),
);

it.effect("returns busy for a settled policy execution while its child task remains open", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const domains = yield* DomainStore.DomainStore;
    yield* activate(undefined, undefined, 10);
    yield* createProject();
    const parent = create("settled-queued-policy-work");
    yield* orchestrator.dispatch(parent);
    const [task] = (yield* orchestrator.getThreadProjection(parent.threadId)).subagents;
    if (task?.childThreadId == null || task.runId === null || task.policyOwnership === undefined)
      return yield* Effect.die("Expected an owned child");
    const childId = task.childThreadId;
    const user = send(childId, "settled-queued-policy-work:user", "Keep this user request");
    yield* orchestrator.dispatch(user);
    const enqueue = send(parent.threadId, "settled-queued-policy-work:enqueue", "enqueue");
    const queued = yield* orchestrator.dispatch(enqueue);
    const before = yield* orchestrator.getThreadProjection(childId);
    const execution = before.runs.find((run) => run.policyWork?.key === "follow-up");
    assert.strictEqual(execution?.status, "queued");
    if (execution === undefined) return yield* Effect.die("Expected a queued policy execution");
    assert.deepEqual(execution.policyWork, {
      parentThreadId: parent.threadId,
      parentRunId: task.runId,
      taskId: task.id,
      owner: task.policyOwnership,
      key: "follow-up",
      commandId: enqueue.commandId,
      queuedOrdinal: execution.ordinal,
    });
    assert.strictEqual((yield* orchestrator.dispatch(enqueue)).sequence, queued.sequence);

    const cancel = send(parent.threadId, "settled-queued-policy-work:cancel", "cancel");
    const cancelled = yield* orchestrator.dispatch(cancel);
    const after = yield* orchestrator.getThreadProjection(childId);
    assert.strictEqual(after.runs.find((run) => run.id === execution.id)?.status, "cancelled");
    assert.deepEqual(
      after.runs.filter((run) => run.id !== execution.id),
      before.runs.filter((run) => run.id !== execution.id),
    );
    assert.strictEqual((yield* orchestrator.dispatch(cancel)).sequence, cancelled.sequence);

    const next = send(parent.threadId, "settled-queued-policy-work:cancel-again", "cancel");
    const refusal = yield* orchestrator.dispatch(next).pipe(Effect.flip);
    assert.strictEqual(refusal._tag, "ThreadPolicyRefusal");
    if (refusal._tag === "ThreadPolicyRefusal") assert.strictEqual(refusal.reason, "busy");
    assert.deepEqual(yield* orchestrator.getThreadProjection(childId), after);
    assert.deepEqual((yield* domains.inspect(identity(parent.threadId)))?.state, { count: 3 });
    assert.isTrue(Option.isNone(yield* receipts.getByCommandId(next.commandId)));
  }).pipe(Effect.provide(layerRuntime("settled-queued-policy-work")), Effect.scoped),
);

it.effect("Stop interrupts only the captured child after its routing plugin disappears", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-replacement-stop-" });
    const provider = yield* makeControlledProvider(providerInstanceId);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const registration = yield* activate(routeReplacement, undefined, 21);
      yield* createProject(root);
      const { parent, source } = makeSource("replacement-stop");
      yield* orchestrator.dispatch(parent);
      yield* orchestrator.dispatch(source);
      const owner = yield* getOwnedExecution(parent.threadId);
      yield* worker.drain();
      yield* awaitProviderTurn(owner.childId, owner.childRunId);
      const user = send(owner.childId, "replacement-stop:later", "Retain this request");
      yield* orchestrator.dispatch(user);
      yield* Scope.close(registration, Exit.void);
      const stop = {
        type: "thread.stop" as const,
        commandId: CommandId.make("replacement-stop:stop"),
        threadId: parent.threadId,
      };
      yield* orchestrator.dispatch(stop);
      assert.isTrue((yield* orchestrator.dispatch(stop)).replayed);
      yield* worker.drain();
      const child = yield* orchestrator.getThreadProjection(owner.childId);
      const later = child.runs.find((r) => r.userMessageId === user.messageId);
      assert.exists(later);
      assert.notInclude(["cancelled", "interrupted", "failed"], later!.status);
      const exact = yield* Ref.get(provider.exactCalls);
      assert.deepEqual(
        exact.map(({ threadId, runId }) => ({ threadId, runId })),
        [{ threadId: owner.childId, runId: owner.childRunId }],
      );
      assert.isEmpty(yield* Ref.get(provider.genericCalls));
      const finalParent = yield* orchestrator.getThreadProjection(parent.threadId);
      assert.lengthOf(finalParent.runs, 1);
      assert.include(["cancelled", "interrupted"], finalParent.runs[0]!.status);
      assert.isEmpty(finalParent.providerTurns);
    }).pipe(Effect.provide(layerRuntime("replacement-stop", undefined, provider.layer)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.each(["child-first", "stop-first"] as const)(
  "preserves the first coordinator terminal when a planned Stop overlaps child completion (%s)",
  (order) =>
    Effect.gen(function* () {
      const stopPlanned = yield* Deferred.make<void>();
      const commitStop = yield* Deferred.make<void>();
      const stopId = CommandId.make("overlapping-stop:" + order);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const commit = sink.commitCommand;
        using _pauseStop = vi
          .spyOn(sink, "commitCommand")
          .mockImplementation((input) =>
            input.commandId === stopId
              ? Deferred.succeed(stopPlanned, undefined).pipe(
                  Effect.andThen(Deferred.await(commitStop)),
                  Effect.andThen(commit(input)),
                )
              : commit(input),
          );
        const { parent, source } = makeSource("coordinator-overlap-" + order);
        yield* activate(routeReplacement, undefined, 21);
        yield* createProject();
        yield* orchestrator.dispatch(parent);
        yield* orchestrator.dispatch(source);
        const { run, childId, childRunId } = yield* getOwnedExecution(parent.threadId);
        const child = yield* orchestrator.getThreadProjection(childId);
        const started = child.runs.find((r) => r.id === childRunId)!;
        const completedAt = yield* DateTime.now;
        const childCompletion = sink.write({
          events: [
            {
              type: "run.updated",
              id: EventId.make("overlapping-child:" + order),
              occurredAt: completedAt,
              threadId: childId,
              runId: childRunId,
              payload: { ...started, status: "completed", completedAt },
            },
          ],
        });
        const stop = { type: "thread.stop" as const, threadId: parent.threadId, commandId: stopId };
        const stopping = yield* orchestrator.dispatch(stop).pipe(Effect.forkScoped);
        yield* Deferred.await(stopPlanned);
        if (order === "child-first") yield* childCompletion;
        yield* Deferred.succeed(commitStop, undefined);
        yield* Fiber.join(stopping);
        if (order === "stop-first") yield* childCompletion;
        assert.isTrue((yield* orchestrator.dispatch(stop)).replayed);
        const after = yield* orchestrator.getThreadProjection(parent.threadId);
        const retained = after.runs.find((r) => r.id === run.id)!;
        assert.strictEqual(retained.status, order === "child-first" ? "completed" : "interrupted");
        assert.deepEqual(retained.routingCoordinator, run.routingCoordinator);
        assert.strictEqual(
          after.nodes.find((n) => n.id === run.rootNodeId)?.status,
          retained.status,
        );
        assert.strictEqual(
          after.attempts.find((a) => a.id === run.activeAttemptId)?.status,
          retained.status,
        );
        assert.isEmpty(after.providerTurns);
      }).pipe(Effect.provide(layerRuntime("race-" + order)));
    }).pipe(Effect.scoped),
);

it.effect(
  "expires an unconsumed replacement approval without creating work or recalling its plugin",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const domains = yield* DomainStore.DomainStore;
      const { parent, source } = makeSource("replacement-expiry", "Review before starting");
      const principal = "coordinator-expiry-session";
      const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
      const scope = identity(parent.threadId).scope;
      let calls = 0;
      const registration = yield* activate(
        (input) => {
          calls++;
          return routeReplacement(input);
        },
        undefined,
        21,
      );
      yield* createProject();
      yield* orchestrator.dispatch(parent);
      yield* orchestrator
        .dispatch(source)
        .pipe(Effect.provideService(PolicyApproval.RequestPrincipal, principal));
      const [proposal] = yield* orchestrator.listThreadPolicyApprovals({ scope }, scopes);
      assert.strictEqual(proposal?.status, "pending");
      yield* Scope.close(registration, Exit.void);
      yield* TestClock.adjust("24 hours");
      const [expired] = yield* orchestrator.listThreadPolicyApprovals({ scope }, scopes);
      assert.strictEqual(expired?.status, "expired");
      const response = {
        scope,
        proposalId: proposal!.id,
        digest: proposal!.digest,
        decision: "approve" as const,
        commandId: CommandId.make("late-replacement-approval"),
      };
      const outcome = yield* orchestrator.respondThreadPolicyApproval(response, scopes, principal);
      assert.strictEqual(outcome.approval.status, "expired");
      assert.deepEqual(
        yield* orchestrator.respondThreadPolicyApproval(response, scopes, principal),
        outcome,
      );
      assert.deepEqual(
        yield* orchestrator.recoverThreadPolicyApproval(response, scopes, principal),
        { status: "committed", ...outcome },
      );
      assert.strictEqual(calls, 1);
      const projection = yield* orchestrator.getThreadProjection(parent.threadId);
      assert.isEmpty(projection.runs);
      assert.isEmpty(projection.messages);
      assert.isEmpty(projection.subagents);
      assert.isEmpty(projection.providerTurns);
      assert.isNull(yield* domains.inspect(identity(parent.threadId)));
    }).pipe(Effect.provide(layerRuntime("replacement-expiry")), Effect.scoped),
);

it.effect.each([
  { name: "at the deadline, before the server records it", early: false, answerFirst: true },
  { name: "at the deadline, after the server records it", early: false, answerFirst: false },
  { name: "just before the deadline", early: true, answerFirst: true },
])("gives an approval sent $name exactly one outcome", ({ early, answerFirst }) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    const { parent, source } = makeSource("deadline-answer", "Review before starting");
    const { threadId } = parent;
    const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
    yield* activate(routeReplacement, undefined, 21);
    yield* createProject();
    yield* orchestrator.dispatch(parent);
    yield* orchestrator
      .dispatch(source)
      .pipe(Effect.provideService(PolicyApproval.RequestPrincipal, "reviewer"));
    const [proposal] = yield* orchestrator.listThreadPolicyApprovals(
      { scope: identity(threadId).scope },
      scopes,
    );
    if (proposal === undefined) return yield* Effect.die("Expected a pending approval");
    const sweep = yield* ThreadPolicyApprovalWorker.makeSweep;
    const answer = orchestrator
      .respondThreadPolicyApproval(
        {
          scope: proposal.scope,
          proposalId: proposal.id,
          digest: proposal.digest,
          decision: "approve",
          commandId: CommandId.make("deadline-answer"),
        },
        scopes,
        "reviewer",
      )
      .pipe(Effect.map(({ approval }) => approval.status));
    yield* TestClock.adjust("23 hours");
    yield* TestClock.adjust(early ? "3599999 millis" : "1 hour");
    const [answered] = answerFirst
      ? yield* Effect.all([answer, sweep()], { concurrency: "unbounded" })
      : (yield* Effect.all([sweep(), answer], { concurrency: "unbounded" })).toReversed();
    yield* TestClock.adjust("11 minutes");
    yield* sweep();

    const status = early ? "approved" : "expired";
    assert.strictEqual(answered, status);
    const [stored] = yield* orchestrator.listThreadPolicyApprovals(
      { scope: proposal.scope },
      scopes,
    );
    assert.strictEqual(stored?.status, status);
    const settled = yield* sql<{ readonly status: string }>`
      SELECT json_extract(payload_json, '$.policyApproval.status') AS status
      FROM orchestration_events
      WHERE stream_id = ${threadId} AND event_type = 'turn-item.updated'
        AND json_extract(payload_json, '$.policyApproval.status') != 'pending'
    `;
    assert.deepEqual(settled, [{ status }]);
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    assert.lengthOf(runs, early ? 1 : 0);
  }).pipe(
    Effect.provide(Layer.merge(layerRuntime("deadline-answer"), ThreadCommandExecutor.layer)),
    Effect.scoped,
  ),
);

it.effect.each(["approve", "decline", "stop", "expire", "stale"] as const)(
  "marks the thread summary as waiting for approval until %s",
  (end) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { parent, source } = makeSource("summary-" + end, "Review before starting");
      const { threadId } = parent;
      const principal = "summary-session";
      const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
      yield* activate(routeReplacement, undefined, 21);
      yield* createProject();
      yield* orchestrator.dispatch(parent);
      const readSummaries = Effect.gen(function* () {
        const shell = yield* projections.getThreadShell(threadId);
        const { threads } = yield* projections.getShellSnapshot();
        const awareness = yield* projections.getAgentAwarenessSnapshot(undefined, {
          completedAfter: DateTime.formatIso(yield* DateTime.now),
        });
        const [indexed] = yield* projections.listActiveShellIndex();
        const pending = shell?.pendingRuntimeRequest ?? null;
        assert.deepEqual(threads[0]?.pendingRuntimeRequest, pending);
        return {
          pending,
          notified: awareness.threads.map((thread) => thread.pendingRuntimeRequest),
          mayBeLive: indexed?.mayBeLive,
          autoSettles: (yield* projections.getSettlementCandidates(threadId)).length === 1,
        };
      });
      const idle = { pending: null, notified: [], mayBeLive: false, autoSettles: true };
      assert.deepEqual(yield* readSummaries, idle);
      const snooze = (id: string) =>
        Effect.gen(function* () {
          return yield* orchestrator.dispatch({
            type: "thread.snooze",
            threadId,
            commandId: CommandId.make(id),
            snoozedUntil: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 })),
          });
        });
      const settle = (id: string) =>
        orchestrator.dispatch({ type: "thread.settle", threadId, commandId: CommandId.make(id) });
      yield* settle("settle-idle");

      yield* orchestrator
        .dispatch(source)
        .pipe(Effect.provideService(PolicyApproval.RequestPrincipal, principal));
      const [proposal] = yield* orchestrator.listThreadPolicyApprovals(
        { scope: identity(threadId).scope },
        scopes,
      );
      if (proposal === undefined) return yield* Effect.die("Expected a pending approval");
      // The whole request, so nothing from the proposal can reach a thread list unnoticed.
      const request = {
        id: RuntimeRequestId.make(ProjectionStore.policyApprovalNoticeId(proposal.id)),
        kind: "permission" as const,
        createdAt: DateTime.makeUnsafe(proposal.requestedAt),
        blocking: false,
        userOnly: true,
      };
      assert.deepEqual(yield* readSummaries, {
        pending: request,
        notified: [request],
        mayBeLive: true,
        autoSettles: false,
      });
      assert.isNull((yield* projections.getThread(threadId)).settledOverride);
      assert.isTrue(Result.isFailure(yield* snooze("snooze-waiting").pipe(Effect.result)));
      assert.isTrue(Result.isFailure(yield* settle("settle-waiting").pipe(Effect.result)));

      if (end === "stop") {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          threadId,
          commandId: CommandId.make("stop-summary"),
        });
      } else if (end === "expire") {
        yield* TestClock.adjust("24 hours");
      } else {
        if (end === "stale")
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            threadId,
            commandId: CommandId.make("change-mode"),
            runtimeMode: "approval-required",
          });
        const outcome = yield* orchestrator.respondThreadPolicyApproval(
          {
            scope: proposal.scope,
            proposalId: proposal.id,
            digest: proposal.digest,
            decision: end === "decline" ? "decline" : "approve",
            commandId: CommandId.make("respond-summary"),
          },
          scopes,
          principal,
        );
        assert.strictEqual(
          outcome.approval.status,
          end === "approve" ? "approved" : end === "decline" ? "declined" : "stale",
        );
      }
      assert.isNull((yield* readSummaries).pending);
      if (end !== "approve") {
        yield* snooze("snooze-after");
        yield* settle("settle-after");
      }
    }).pipe(Effect.provide(layerRuntime("summary-" + end)), Effect.scoped),
);

it.effect("publishes a waiting approval once after an upgrade and expires it while offline", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-approval-summary-" });
    const { parent, source } = makeSource("summary-restart", "Review before starting");
    const { threadId } = parent;
    const restarted = <A, E, R>(use: Effect.Effect<A, E, R>) =>
      use.pipe(
        Effect.provide(
          Layer.merge(
            layerRuntime("summary-restart", undefined, undefined, path.join(root, "state.sqlite")),
            ThreadCommandExecutor.layer,
          ),
        ),
        Effect.scoped,
      );
    const read = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const [latest] = yield* sql<{ readonly sequence: number }>`
        SELECT MAX(sequence) AS sequence FROM orchestration_events WHERE stream_id = ${threadId}
      `;
      const items = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId}
      `;
      const shell = yield* projections.getThreadShell(threadId);
      return { sequence: latest!.sequence, items, shell };
    });

    // A server without the worker leaves the request pending behind every client's cursor.
    const before = yield* restarted(
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* activate(routeReplacement, undefined, 21);
        yield* createProject(root);
        yield* orchestrator.dispatch(parent);
        yield* orchestrator
          .dispatch(source)
          .pipe(Effect.provideService(PolicyApproval.RequestPrincipal, "reviewer"));
        return yield* read;
      }),
    );
    const upgraded = yield* restarted(
      Effect.gen(function* () {
        const sweep = yield* ThreadPolicyApprovalWorker.makeSweep;
        yield* sweep();
        const first = yield* read;
        yield* TestClock.adjust("11 minutes");
        yield* sweep();
        assert.deepEqual(yield* read, first);
        return first;
      }),
    );
    assert.strictEqual(upgraded.sequence, before.sequence + 1);
    assert.deepEqual({ ...upgraded, sequence: before.sequence }, before);
    assert.strictEqual(upgraded.shell?.pendingRuntimeRequest?.kind, "permission");

    yield* restarted(
      Effect.gen(function* () {
        yield* (yield* ThreadPolicyApprovalWorker.makeSweep)();
        assert.deepEqual(yield* read, upgraded);
      }),
    );
    yield* TestClock.adjust("24 hours");
    yield* restarted(
      Effect.gen(function* () {
        const offline = yield* read;
        assert.strictEqual(offline.sequence, upgraded.sequence);
        assert.isNull(offline.shell?.pendingRuntimeRequest);
        yield* (yield* ThreadPolicyApprovalWorker.makeSweep)();
        const expired = yield* read;
        assert.strictEqual(expired.sequence, upgraded.sequence + 1);
        assert.include(expired.items[0]?.payload_json, '"status":"expired"');
        assert.isNull(expired.shell?.pendingRuntimeRequest);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("bounds database work for ordinary and routed message dispatch", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    let routed = 0;
    yield* activate((input) => {
      routed += 1;
      return { type: "augment", plan: plan(decodeState(input.snapshot.state).count + 1, []) };
    });
    yield* createProject();
    const { parent: selected, source: selectedSend } = makeSource("performance-policy");
    const { parent: ordinary, source: ordinarySend } = makeSource("performance-chat");
    const { policySelection: _selection, ...builtin } = ordinary;
    yield* orchestrator.dispatch(builtin);
    yield* orchestrator.dispatch(selected);
    const counter = makeSqlStatementCounter();
    const measure = (source: typeof selectedSend) =>
      Effect.gen(function* () {
        const start = counter.count();
        yield* orchestrator.dispatch(source).pipe(Effect.withTracer(counter.tracer));
        return counter.count() - start;
      });
    const chatStatements = yield* measure(ordinarySend);
    assert.equal(routed, 0);
    const policyStatements = yield* measure(selectedSend);
    assert.equal(routed, 1);
    assert.lengthOf((yield* orchestrator.getThreadProjection(ordinary.threadId)).messages, 1);
    assert.lengthOf((yield* orchestrator.getThreadProjection(selected.threadId)).messages, 1);
    assert.isAbove(chatStatements, 0);
    assert.isAtMost(chatStatements, 36);
    assert.isAtMost(policyStatements - chatStatements, 35);
  }).pipe(Effect.provide(layerRuntime("policy-dispatch-budget"))),
);
