import * as NodeServices from "@effect/platform-node/NodeServices";
import { rs } from "@rstest/core";
import { assert, it } from "effect-rstest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  TurnItemId,
  RunId,
  RuntimeRequestId,
  type ThreadId,
  ProviderTurnId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { BUILTIN_CHAT_POLICY_BINDING } from "@t3tools/contracts/threadPolicy";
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
import * as Logger from "effect/Logger";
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
import * as ThreadPolicyApprovalStore from "../plugins/ThreadPolicyApprovalStore.ts";
import * as ThreadPolicyRegistry from "../plugins/ThreadPolicyRegistry.ts";
import * as DomainStore from "../plugins/DomainStore.ts";
import * as ThreadPolicyContinuationStore from "../plugins/ThreadPolicyContinuationStore.ts";
import {
  applyThreadStreamItem,
  initialThreadStreamState,
} from "../../../../packages/client-runtime/src/state/threadStream.ts";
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
import { buildBoundedThreadProjection, THREAD_HISTORY_PAGE_POLICY } from "./threadHistoryPaging.ts";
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

it.effect.each(["approve", "decline", "stop", "reset"] as const)(
  "applies a replacement approval exactly once and keeps its message readable on %s",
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
      const accepted = yield* orchestrator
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
      const held = { scope, proposalId: proposal.id };
      const heldMessage = { createdBy: "user" as const, text: source.text, attachments: [] };
      const readers = [AuthOrchestrationReadScope];
      assert.deepEqual(
        yield* orchestrator.getThreadPolicyApprovalMessage(held, readers),
        heldMessage,
      );
      for (const unauthorized of [[], [AuthOrchestrationOperateScope]])
        assert.include(
          yield* orchestrator.getThreadPolicyApprovalMessage(held, unauthorized).pipe(Effect.flip),
          { _tag: "ThreadPolicyOperationError", code: "forbidden" },
        );
      const { parent: other } = makeSource("approval-other-" + decision);
      yield* orchestrator.dispatch(other);
      assert.include(
        yield* orchestrator
          .getThreadPolicyApprovalMessage(
            { ...held, scope: identity(other.threadId).scope },
            readers,
          )
          .pipe(Effect.flip),
        { _tag: "ThreadPolicyOperationError", code: "invalid-scope" },
      );
      // Everything streamed to other readers names the approval without the text it holds.
      const streamed = JSON.stringify([
        accepted.storedEvents,
        before,
        yield* orchestrator.getThreadSnapshotWindow(parent.threadId, { rowLimit: 1 }),
        proposals,
      ]);
      assert.include(streamed, proposal.summary);
      assert.notInclude(streamed, source.text);
      if (decision === "reset")
        yield* orchestrator.rebindThreadPolicy(
          {
            scope,
            commandId: CommandId.make("reset-pending-proposal"),
            expectedBindingRevision: 1,
            selection: BUILTIN_CHAT_POLICY_BINDING,
          },
          scopes,
        );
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
        decision: decision === "decline" ? decision : ("approve" as const),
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
        assert.strictEqual(
          outcome.approval.status,
          { stop: "cancelled", decline: "declined", reset: "stale" }[decision],
        );
        assert.deepEqual(
          yield* orchestrator.getThreadPolicyApprovalMessage(held, readers),
          heldMessage,
        );
        assert.isEmpty(projection.messages);
        assert.isEmpty(projection.runs);
        assert.isEmpty(projection.subagents);
      }
    }).pipe(Effect.provide(layerRuntime("replacement-approval-" + decision)), Effect.scoped),
);

it.effect.each([
  { createdBy: "user", end: "declined" },
  { createdBy: "agent", end: "declined" },
  { createdBy: "user", end: "expired" },
] as const)(
  "returns the sender ($createdBy), context and attachments of a message whose approval $end",
  ({ createdBy, end }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { parent, source: request } = makeSource("approval-attachments", "Read these notes");
      const attachments = [
        {
          type: "file" as const,
          id: ChatAttachmentId.make("held-notes"),
          name: "private-notes.txt",
          mimeType: "text/plain",
          sizeBytes: 5,
        },
      ];
      const context = {
        version: 1 as const,
        records: [
          {
            version: 1 as const,
            kind: "file" as const,
            contextId: ComposerContextId.make("held-file"),
            label: "private-notes.txt",
            attachmentId: "held-notes",
            name: "private-notes.txt",
            mimeType: "text/plain",
            sizeBytes: 5,
          },
        ],
      };
      const source = { ...request, createdBy, attachments, context };
      yield* activate(
        (input) => ({
          type: "needs-approval" as const,
          summary: "Send the message",
          plan: plan(decodeState(input.snapshot.state).count + 1, []),
        }),
        undefined,
        21,
      );
      yield* createProject();
      yield* orchestrator.dispatch(parent);
      const principal = "coordinator-test-session";
      const accepted = yield* orchestrator
        .dispatch(source)
        .pipe(Effect.provideService(PolicyApproval.RequestPrincipal, principal));
      const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
      const { scope } = identity(parent.threadId);
      const [proposal] = yield* orchestrator.listThreadPolicyApprovals({ scope }, scopes);
      if (!proposal) return yield* Effect.die("Expected a pending approval");
      const streamed = JSON.stringify([
        accepted.storedEvents,
        yield* orchestrator.getThreadProjection(parent.threadId),
        proposal,
      ]);
      assert.include(streamed, proposal.summary);
      for (const secret of [source.text, "held-notes", "private-notes.txt"])
        assert.notInclude(streamed, secret);
      if (end === "expired") {
        const sweep = yield* ThreadPolicyApprovalWorker.makeSweep;
        yield* sweep();
        yield* TestClock.adjust("24 hours");
        yield* sweep();
      }
      // After the server recorded the expiry, a late answer sends nothing and changes nothing.
      const { approval } = yield* orchestrator.respondThreadPolicyApproval(
        {
          scope,
          proposalId: proposal.id,
          digest: proposal.digest,
          decision: end === "expired" ? "approve" : "decline",
          commandId: CommandId.make("answer-attachments"),
        },
        scopes,
        principal,
      );
      assert.strictEqual(approval.status, end);
      const { runs, messages } = yield* orchestrator.getThreadProjection(parent.threadId);
      assert.isEmpty(runs);
      assert.isEmpty(messages);
      const approvals = yield* ThreadPolicyApprovalStore.ThreadPolicyApprovalStore;
      assert.deepEqual(yield* approvals.getThreadAttachmentIds(parent.threadId), [
        attachments[0]!.id,
      ]);
      assert.deepEqual(
        yield* orchestrator.getThreadPolicyApprovalMessage({ scope, proposalId: proposal.id }, [
          AuthOrchestrationReadScope,
        ]),
        { createdBy, text: source.text, context, attachments },
      );
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerRuntime(`approval-attachments-${createdBy}-${end}`),
          ThreadCommandExecutor.layer,
        ),
      ),
      Effect.scoped,
    ),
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
      yield* orchestrator.rebindThreadPolicy(
        {
          scope: identity(threadId).scope,
          commandId: CommandId.make("reset-to-chat"),
          expectedBindingRevision: 1,
          selection: BUILTIN_CHAT_POLICY_BINDING,
        },
        [AuthOrchestrationOperateScope],
      );
      const reset = yield* orchestrator.getThreadSnapshotWindow(threadId, { rowLimit: 1 });
      assert.deepEqual(
        reset.pendingPolicyApprovalItems?.map((item) => item.id),
        [notice.id],
      );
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

it.effect("shows each later approval after the history an open client already holds", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const continuations = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
    const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
    const { initialMessage: _message, ...parent } = create("later-approval");
    const { threadId } = parent;
    const { scope } = identity(threadId);
    yield* activate(
      ({ command, snapshot }) => {
        const next = plan(decodeState(snapshot.state).count + 1, []);
        return command.text === "review"
          ? { type: "needs-approval", summary: "Review the request", plan: next }
          : { type: "augment", plan: next };
      },
      ({ snapshot }) => ({
        type: "needs-approval",
        summary: "Review the follow-up",
        decision: { type: "complete", plan: plan(decodeState(snapshot.state).count + 1, []) },
      }),
    );
    yield* createProject();
    yield* orchestrator.dispatch(parent);
    const settle = Effect.fn("LaterApproval.settle")(function* (threadId: ThreadId, id: string) {
      yield* orchestrator.dispatch(send(threadId, id, id));
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            type: "run.updated",
            id: EventId.make(`${id}:settled`),
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });
      return run.id;
    });
    const { initialMessage: _otherMessage, ...other } = create("busier-thread");
    yield* orchestrator.dispatch(other);
    for (const id of ["other-1", "other-2", "other-3"]) yield* settle(other.threadId, id);
    yield* settle(threadId, "first");
    const latestRunId = yield* settle(threadId, "second");

    const window = yield* orchestrator.getThreadSnapshotWindow(threadId, { rowLimit: 10 });
    const bounded = buildBoundedThreadProjection({
      ...window,
      policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: 1 },
    });
    assert.isTrue(bounded.hasMoreHistory);
    let client = applyThreadStreamItem(initialThreadStreamState, {
      kind: "snapshot",
      snapshotSequence: window.snapshotSequence,
      ...bounded,
    });
    const receive = Effect.gen(function* () {
      const latest = yield* sink.latestSequence({ threadId });
      if (latest <= client.sequence) return;
      const events = yield* sink.stream({ threadId, afterSequence: client.sequence }).pipe(
        Stream.takeUntil(({ sequence }) => sequence >= latest),
        Stream.runCollect,
      );
      for (const { sequence, event } of events)
        client = applyThreadStreamItem(client, { kind: "event", sequence, event });
    });
    const rows = () =>
      client.projection!.visibleTurnItems.map(({ sourceItemId, item }) =>
        item.type === "system_notice" && item.policyApproval
          ? [sourceItemId, item.ordinal, item.policyApproval.status]
          : [sourceItemId, item.ordinal],
      );
    const expectCard = Effect.fn("LaterApproval.expectCard")(function* (summary: string) {
      const before = rows();
      yield* receive;
      const after = rows();
      const item = client.projection!.visibleTurnItems.at(-1)?.item;
      assert(item?.type === "system_notice" && item.policyApproval !== undefined);
      assert.strictEqual(item.message, summary);
      assert.deepEqual(after.slice(0, -1), before);
      assert.strictEqual(item.ordinal, Number(before.at(-1)?.[1]) + 1);
      assert.strictEqual(after.at(-1)?.[2], "pending");
      return { approval: item.policyApproval, row: [item.id, item.ordinal], before };
    });

    const { observation } = (yield* continuations.findByRun(threadId, latestRunId))!;
    const claim = yield* continuations.claim({
      observationId: observation.observationId,
      workerId: "later-approval",
    });
    yield* orchestrator.processThreadContinuation(claim!);
    const continued = yield* expectCard("Review the follow-up");
    yield* orchestrator.dispatch(send(threadId, "later-approval:review", "review"));
    const routed = yield* expectCard("Review the request");
    const decline = {
      scope,
      proposalId: continued.approval.id,
      digest: continued.approval.digest,
      decision: "decline" as const,
      commandId: CommandId.make("later-approval:decline"),
    };
    for (let answer = 0; answer < 2; answer++) {
      yield* orchestrator.respondThreadPolicyApproval(decline, scopes, "reviewer");
      yield* receive;
      assert.deepEqual(rows(), [
        ...continued.before,
        [...continued.row, "declined"],
        [...routed.row, "pending"],
      ]);
    }
    yield* orchestrator.dispatch({
      type: "thread.stop",
      threadId,
      commandId: CommandId.make("later-approval:stop"),
    });
    yield* receive;
    // Stop adds its own marker after the card.
    assert.deepEqual(rows().slice(0, -1), [
      ...continued.before,
      [...continued.row, "declined"],
      [...routed.row, "cancelled"],
    ]);
  }).pipe(Effect.provide(layerRuntime("later-approval")), Effect.scoped),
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
      // Parent Stop cancels queued child work asynchronously after the command commits.
      if (stop === "parent") yield* awaitRunStatus(threadId, execution.id, "cancelled", 0);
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

it.effect.each([true, false])(
  "Stop leaves later child work alone after its routing plugin disappears (exact: %s)",
  (supportsExact) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-replacement-stop-" });
      const provider = yield* makeControlledProvider(providerInstanceId, { supportsExact });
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
          supportsExact ? [{ threadId: owner.childId, runId: owner.childRunId }] : [],
        );
        const owned = child.runs.find((r) => r.id === owner.childRunId);
        assert.strictEqual(owned?.status, "interrupted");
        assert.deepEqual(
          (yield* Ref.get(provider.genericCalls)).map(({ providerTurnId }) => providerTurnId),
          supportsExact ? [] : [ProviderTurnId.make(`child-work:turn:${owned!.activeAttemptId}`)],
        );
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
        using _pauseStop = rs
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
      assert.strictEqual(
        (yield* orchestrator.getThreadPolicyApprovalMessage(
          { scope, proposalId: proposal!.id },
          scopes,
        ))?.text,
        source.text,
      );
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

const askFirst = Effect.fn(function* (id: string, overrides: { worktreePath?: string } = {}) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { parent, source } = makeSource(id, "Review before starting");
  yield* orchestrator.dispatch({ ...parent, ...overrides });
  yield* orchestrator
    .dispatch(source)
    .pipe(Effect.provideService(PolicyApproval.RequestPrincipal, "reviewer"));
  return parent.threadId;
});
const cardStatuses = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cards = yield* sql<{ readonly id: string; readonly status: string }>`
    SELECT thread_id AS id, json_extract(payload_json, '$.policyApproval.status') AS status
    FROM orchestration_v2_projection_turn_items
    WHERE json_extract(payload_json, '$.policyApproval.status') IS NOT NULL
  `;
  return Object.fromEntries(cards.map(({ id, status }) => [id, status]));
});

it.effect(
  "expires the other cards when one cannot be written, and retries that one less often",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* activate(routeReplacement, undefined, 21);
      yield* createProject();
      for (const id of ["card-a", "card-b", "card-c"]) yield* askFirst(id);
      const sweep = yield* ThreadPolicyApprovalWorker.makeSweep;
      yield* sweep();
      yield* sql`CREATE TRIGGER bad BEFORE UPDATE ON plugin_thread_policy_approvals
      WHEN NEW.thread_id = 'card-a' BEGIN SELECT RAISE(ABORT, 'bad'); END`;
      yield* TestClock.adjust("24 hours");
      let warnings = 0;
      const counted = Logger.make(({ message }) => {
        if (String(message).includes("Thread policy approval could not be updated")) warnings++;
      });
      const tick = sweep().pipe(Effect.provide(Logger.layer([counted])));
      yield* tick;
      const others = { "card-b": "expired", "card-c": "expired" };
      assert.deepEqual(yield* cardStatuses, { "card-a": "pending", ...others });
      // An hour of ticks, five seconds apart.
      for (let count = 0; count < 720; count++) {
        yield* TestClock.adjust("5 seconds");
        yield* tick;
      }
      assert.isAtLeast(warnings, 4);
      assert.isAtMost(warnings, 13);

      yield* sql`DROP TRIGGER bad`;
      yield* TestClock.adjust("1 hour");
      yield* tick;
      assert.deepEqual(yield* cardStatuses, { "card-a": "expired", ...others });
    }).pipe(
      Effect.provide(Layer.merge(layerRuntime("bad-card"), ThreadCommandExecutor.layer)),
      Effect.scoped,
    ),
);

it.effect.each(["asks first", "was moved by an earlier version"] as const)(
  "turning a thread that %s into a project leaves no card waiting and keeps its message",
  (move) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      yield* activate(routeReplacement, undefined, 21);
      yield* createProject();
      const threadId = yield* askFirst("moving", { worktreePath: "/fixture-moved" });
      const { scope } = identity(threadId);
      const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
      const [proposal] = yield* orchestrator.listThreadPolicyApprovals({ scope }, scopes);
      if (proposal === undefined) return yield* Effect.die("Expected a pending approval");
      const now = yield* DateTime.now;
      const occurredAt = DateTime.formatIso(now);
      const projectId = ProjectId.make("moved-project");
      const commandId = CommandId.make("moved-project:create");
      yield* sink.commitProjectCommand({
        commandId,
        projectId,
        commandType: "project.create",
        acceptedAt: now,
        event: {
          eventId: EventId.make("moved-project:created"),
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
            title: "Moved",
            workspaceRoot: "/fixture-moved",
            defaultModelSelection: null,
            scripts: [],
            createdAt: occurredAt,
            updatedAt: occurredAt,
          },
        },
      });
      const adopt = (id: string) =>
        orchestrator.dispatch({
          type: "thread.project.adopt-folder",
          threadId,
          projectId,
          commandId: CommandId.make(id),
        });
      const sweep = yield* ThreadPolicyApprovalWorker.makeSweep;
      yield* sweep();
      if (move === "asks first") {
        const refused = yield* adopt("adopt-waiting").pipe(Effect.flip);
        assert.include(
          String("cause" in refused ? refused.cause : refused),
          "is waiting for your approval. Approve or decline it first.",
        );
      } else {
        yield* sql`UPDATE orchestration_v2_projection_threads
          SET project_id = ${projectId} WHERE thread_id = ${threadId}`;
      }
      yield* TestClock.adjust("24 hours");
      yield* sweep();
      assert.deepEqual(yield* cardStatuses, { [threadId]: "expired" });
      if (move === "asks first") yield* adopt("adopt-expired");
      const held = yield* orchestrator.getThreadPolicyApprovalMessage(
        { scope, proposalId: proposal.id },
        scopes,
      );
      assert.strictEqual(held?.text, "Review before starting");
    }).pipe(
      Effect.provide(Layer.merge(layerRuntime("moved-card"), ThreadCommandExecutor.layer)),
      Effect.scoped,
    ),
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
