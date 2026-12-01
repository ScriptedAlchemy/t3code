import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ChatAttachmentId,
  CommandId,
  EventId,
  ThreadId,
  type ChatAttachment,
  type ThreadPolicyApproval,
  type ThreadPolicyApprovalRespondRequest,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as DomainStore from "../plugins/DomainStore.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PolicyApproval from "./PolicyApproval.ts";
import {
  activate,
  create,
  createProject,
  decodeState,
  identity,
  layerRuntime,
  plan,
  send,
} from "./testkit/ThreadPolicyChildWorkFixture.ts";

const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
const principal = "approval-integration-session";
const sourceText = "Private source content awaiting review.";

const response = (
  approval: ThreadPolicyApproval,
  decision: ThreadPolicyApprovalRespondRequest["decision"] = "approve",
  commandId = CommandId.make(`${approval.scope.threadId}:respond`),
): ThreadPolicyApprovalRespondRequest => ({
  scope: approval.scope,
  proposalId: approval.id,
  commandId,
  digest: approval.digest,
  decision,
});

const stage = Effect.fn("ThreadPolicyApproval.integration.stage")(function* (
  id: string,
  uploadedSource?: {
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly sourceFingerprint: string;
  },
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  let decisions = 0;
  const registration = yield* activate(
    (input) => {
      decisions += 1;
      return {
        type: "needs-approval",
        summary: "Create the requested review task.",
        plan: plan(decodeState(input.snapshot.state).count + 1, [
          {
            type: "related-work.create",
            key: "review",
            initialExecutionKey: "initial",
            task: "Review the captured source request.",
          },
        ]),
      };
    },
    undefined,
    13,
  );
  yield* createProject();
  const { initialMessage: _initialMessage, ...parent } = create(id);
  yield* orchestrator.dispatch(parent);
  const source = {
    ...send(parent.threadId, `${id}:source`, sourceText),
    ...(uploadedSource === undefined ? {} : { attachments: uploadedSource.attachments }),
  };
  const dispatched = yield* orchestrator
    .dispatch(source)
    .pipe(
      Effect.provideService(PolicyApproval.RequestPrincipal, principal),
      Effect.provideService(PolicyApproval.SourceFingerprint, uploadedSource?.sourceFingerprint),
    );
  const scope = identity(parent.threadId).scope;
  const approvals = yield* orchestrator.listThreadPolicyApprovals({ scope }, scopes);
  const approval = approvals[0];
  if (approval === undefined) return yield* Effect.die("The routing proposal was not persisted.");
  assert.strictEqual(approval.sourceCommandId, source.commandId);
  assert.strictEqual(approval.status, "pending");
  return { source, approval, scope, dispatched, registration, decisions: () => decisions };
});

const assertNoSourceWork = Effect.fn("ThreadPolicyApproval.integration.assertNoSourceWork")(
  function* (staged: Effect.Success<ReturnType<typeof stage>>) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const domains = yield* DomainStore.DomainStore;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const parent = yield* orchestrator.getThreadProjection(staged.scope.threadId);
    assert.isEmpty(parent.messages);
    assert.isEmpty(parent.runs);
    assert.isEmpty(parent.subagents);
    assert.isNull(yield* domains.inspect(identity(staged.scope.threadId)));
    assert.isEmpty(yield* outbox.listByCommandId(staged.source.commandId));
  },
);

it.effect(
  "recovers an upload retry by its raw source fingerprint without replacing captured attachments",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const id = "approval-upload-replay";
      const pending: ChatAttachment = {
        type: "image",
        id: ChatAttachmentId.make("pending-00000000-0000-4000-8000-000000000001"),
        name: "review.png",
        mimeType: "image/png",
        sizeBytes: 3,
      };
      const original = {
        ...pending,
        id: ChatAttachmentId.make(`${id}-00000000-0000-4000-8000-000000000002`),
      };
      const reclaimed = {
        ...pending,
        id: ChatAttachmentId.make(`${id}-00000000-0000-4000-8000-000000000003`),
      };
      const rawSource = {
        ...send(ThreadId.make(id), `${id}:source`, sourceText),
        attachments: [pending],
      };
      const fingerprint = PolicyApproval.sourceFingerprint(rawSource);
      const staged = yield* stage(id, {
        attachments: [original],
        sourceFingerprint: fingerprint,
      });
      const captured = yield* sql<{ readonly record_json: string }>`
      SELECT record_json FROM plugin_thread_policy_approvals WHERE proposal_id = ${staged.approval.id}
    `;
      const originalRecord = captured[0]!.record_json;
      const payload = JSON.parse(originalRecord).payload;
      assert.strictEqual(payload.sourceFingerprint, fingerprint);
      assert.deepEqual(payload.command, staged.source);
      assert.deepEqual(payload.command.attachments, [original]);

      for (const attachments of [[reclaimed], [pending]]) {
        const replay = yield* orchestrator
          .dispatch({ ...staged.source, attachments })
          .pipe(
            Effect.provideService(PolicyApproval.RequestPrincipal, principal),
            Effect.provideService(PolicyApproval.SourceFingerprint, fingerprint),
          );
        assert.isTrue(replay.replayed);
        assert.strictEqual(replay.sequence, staged.dispatched.sequence);
      }
      for (const changed of [
        {
          principal,
          fingerprint: PolicyApproval.sourceFingerprint({
            ...rawSource,
            text: "A different raw request.",
          }),
        },
        { principal: "another-session", fingerprint },
      ]) {
        const refused = yield* orchestrator
          .dispatch({ ...staged.source, attachments: [reclaimed] })
          .pipe(
            Effect.provideService(PolicyApproval.RequestPrincipal, changed.principal),
            Effect.provideService(PolicyApproval.SourceFingerprint, changed.fingerprint),
            Effect.flip,
          );
        assert.strictEqual(refused._tag, "ThreadPolicyOperationError");
        if (refused._tag === "ThreadPolicyOperationError")
          assert.strictEqual(refused.code, "command-conflict");
      }
      assert.deepEqual(
        yield* sql`SELECT record_json FROM plugin_thread_policy_approvals WHERE proposal_id = ${staged.approval.id}`,
        [{ record_json: originalRecord }],
      );
      assert.deepEqual(
        yield* orchestrator.listThreadPolicyApprovals({ scope: staged.scope }, scopes),
        [staged.approval],
      );
      assert.strictEqual(staged.decisions(), 1);
      yield* assertNoSourceWork(staged);
    }).pipe(Effect.provide(layerRuntime("approval-upload-replay")), Effect.scoped),
);

it.effect(
  "commits the captured source, child, and response atomically and replays exact decisions",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const domains = yield* DomainStore.DomainStore;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const staged = yield* stage("approval-atomic");
      yield* assertNoSourceWork(staged);
      assert.isFalse("payload" in staged.approval);
      assert.isFalse("requestingPrincipal" in staged.approval);
      const captured = yield* sql<{ readonly record_json: string }>`
      SELECT record_json FROM plugin_thread_policy_approvals WHERE proposal_id = ${staged.approval.id}
    `;
      assert.strictEqual(JSON.parse(captured[0]!.record_json).requestingPrincipal, principal);
      const sourceReplay = yield* orchestrator
        .dispatch(staged.source)
        .pipe(Effect.provideService(PolicyApproval.RequestPrincipal, principal));
      assert.isTrue(sourceReplay.replayed);
      assert.strictEqual(sourceReplay.sequence, staged.dispatched.sequence);
      const sourceConflict = yield* orchestrator
        .dispatch({
          ...staged.source,
          text: "A different source payload using the old command ID.",
        })
        .pipe(Effect.provideService(PolicyApproval.RequestPrincipal, principal), Effect.result);
      assert.isTrue(Result.isFailure(sourceConflict));
      assert.strictEqual(staged.decisions(), 1);

      const request = response(staged.approval);
      const before = yield* orchestrator.getThreadProjection(staged.scope.threadId);
      yield* sql`CREATE TRIGGER refuse_approval_response BEFORE INSERT
      ON plugin_thread_policy_approval_receipts WHEN NEW.command_id = 'approval-atomic:respond'
      BEGIN SELECT RAISE(ABORT, 'fixture response receipt failure'); END`;
      const failed = yield* orchestrator
        .respondThreadPolicyApproval(request, scopes, principal)
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(failed));
      yield* assertNoSourceWork(staged);
      assert.deepEqual(yield* orchestrator.getThreadProjection(staged.scope.threadId), before);
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(request.commandId)));
      assert.deepEqual(
        yield* orchestrator.recoverThreadPolicyApproval(request, scopes, principal),
        {
          status: "missing",
          commandId: request.commandId,
        },
      );
      assert.strictEqual(
        (yield* orchestrator.listThreadPolicyApprovals({ scope: staged.scope }, scopes))[0]?.status,
        "pending",
      );
      yield* sql`DROP TRIGGER refuse_approval_response`;

      const accepted = yield* orchestrator.respondThreadPolicyApproval(request, scopes, principal);
      assert.strictEqual(accepted.approval.status, "approved");
      assert.strictEqual(accepted.approval.resultSequence, accepted.sequence);
      const parent = yield* orchestrator.getThreadProjection(staged.scope.threadId);
      assert.strictEqual(parent.messages.length, 1);
      assert.strictEqual(parent.messages[0]?.id, staged.source.messageId);
      assert.strictEqual(parent.runs.length, 1);
      assert.strictEqual(parent.subagents.length, 1);
      const childId = parent.subagents[0]!.childThreadId;
      if (childId === null) return yield* Effect.die("The approved child was not persisted.");
      const child = yield* orchestrator.getThreadProjection(childId);
      assert.strictEqual(child.runs.length, 1);
      assert.strictEqual(child.runs[0]?.policyWork?.origin, "create");
      assert.deepEqual((yield* domains.inspect(identity(staged.scope.threadId)))?.state, {
        count: 1,
      });
      const observations = yield* domains.readCommitted(identity(staged.scope.threadId));
      assert.strictEqual(observations.length, 1);
      assert.strictEqual(observations[0]?.commandId, staged.source.commandId);
      assert.strictEqual(observations[0]?.coreSequence, accepted.sequence);
      const effects = yield* outbox.listByCommandId(staged.source.commandId);
      assert.isNotEmpty(effects);
      assert.strictEqual(staged.decisions(), 1);

      assert.deepEqual(
        yield* orchestrator.respondThreadPolicyApproval(request, scopes, principal),
        accepted,
      );
      assert.deepEqual(
        yield* orchestrator.recoverThreadPolicyApproval(request, scopes, principal),
        {
          status: "committed",
          ...accepted,
        },
      );
      const conflict = yield* orchestrator
        .respondThreadPolicyApproval({ ...request, decision: "decline" }, scopes, principal)
        .pipe(Effect.flip);
      assert.strictEqual(conflict.code, "command-conflict");
      const principalConflict = yield* orchestrator
        .recoverThreadPolicyApproval(request, scopes, "another-session")
        .pipe(Effect.flip);
      assert.strictEqual(principalConflict.code, "command-conflict");
      const laterDecision = yield* orchestrator.respondThreadPolicyApproval(
        response(staged.approval, "decline", CommandId.make("approval-atomic:late-decline")),
        scopes,
        principal,
      );
      assert.deepEqual(laterDecision.approval, accepted.approval);
      assert.deepEqual(yield* orchestrator.getThreadProjection(staged.scope.threadId), parent);
      assert.deepEqual(yield* orchestrator.getThreadProjection(childId), child);
      assert.deepEqual(yield* outbox.listByCommandId(staged.source.commandId), effects);
      assert.strictEqual(staged.decisions(), 1);
    }).pipe(Effect.provide(layerRuntime("approval-atomic")), Effect.scoped),
);

it.effect("allows a presentation-only title change before recompiling the captured plan", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const staged = yield* stage("approval-title");
    const before = yield* orchestrator.getThreadProjection(staged.scope.threadId);
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          type: "thread.metadata-updated",
          id: EventId.make("approval-title:presentation"),
          threadId: staged.scope.threadId,
          occurredAt: now,
          payload: { ...before.thread, title: "A new presentation title", updatedAt: now },
        },
      ],
    });
    const result = yield* orchestrator.respondThreadPolicyApproval(
      response(staged.approval),
      scopes,
      principal,
    );
    assert.strictEqual(result.approval.status, "approved");
    const parent = yield* orchestrator.getThreadProjection(staged.scope.threadId);
    assert.strictEqual(parent.thread.title, "A new presentation title");
    assert.strictEqual(parent.messages.length, 1);
    assert.strictEqual(parent.subagents.length, 1);
    assert.strictEqual(staged.decisions(), 1);
  }).pipe(Effect.provide(layerRuntime("approval-title")), Effect.scoped),
);

it.effect.each(["presentation-change", "semantic-change", "expiry", "stop"] as const)(
  "revalidates a prepared approval after a concurrent %s before the transaction commits",
  (change) =>
    Effect.gen(function* () {
      const prepared = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const staged = yield* stage(`approval-race-${change}`);
        const request = response(staged.approval);
        const deciding = yield* orchestrator
          .respondThreadPolicyApproval(request, scopes, principal)
          .pipe(Effect.forkScoped);
        yield* Deferred.await(prepared);
        if (change === "expiry") {
          yield* TestClock.adjust(24 * 60 * 60 * 1_000);
        } else if (change === "stop") {
          yield* sink.commitCommand({
            commandId: CommandId.make("approval-race:stop"),
            threadId: staged.scope.threadId,
            commandType: "thread.stop",
            acceptedAt: yield* DateTime.now,
            events: [],
            effects: [],
          });
        } else {
          const before = yield* orchestrator.getThreadProjection(staged.scope.threadId);
          const now = yield* DateTime.now;
          yield* sink.write({
            events: [
              {
                type: "thread.metadata-updated",
                id: EventId.make(`approval-race:${change}`),
                threadId: staged.scope.threadId,
                occurredAt: now,
                payload: {
                  ...before.thread,
                  ...(change === "presentation-change"
                    ? { title: "Renamed after approval preparation" }
                    : { branch: "changed-while-awaiting-commit" }),
                  updatedAt: now,
                },
              },
            ],
          });
        }
        yield* Deferred.succeed(resume, undefined);
        const result = yield* Fiber.join(deciding);
        assert.strictEqual(
          result.approval.status,
          change === "presentation-change"
            ? "approved"
            : change === "expiry"
              ? "expired"
              : change === "stop"
                ? "cancelled"
                : "stale",
        );
        if (change === "presentation-change") {
          const domains = yield* DomainStore.DomainStore;
          const parent = yield* orchestrator.getThreadProjection(staged.scope.threadId);
          assert.strictEqual(parent.thread.title, "Renamed after approval preparation");
          assert.strictEqual(parent.messages.length, 1);
          assert.strictEqual(parent.messages[0]?.id, staged.source.messageId);
          assert.strictEqual(parent.runs.length, 1);
          assert.strictEqual(parent.subagents.length, 1);
          assert.deepEqual((yield* domains.inspect(identity(staged.scope.threadId)))?.state, {
            count: 1,
          });
          const observations = yield* domains.readCommitted(identity(staged.scope.threadId));
          assert.strictEqual(observations.length, 1);
          assert.strictEqual(observations[0]?.commandId, staged.source.commandId);
          assert.strictEqual(observations[0]?.coreSequence, result.sequence);
        } else {
          yield* assertNoSourceWork(staged);
        }
        assert.strictEqual(staged.decisions(), 1);
        assert.deepEqual(
          yield* orchestrator.respondThreadPolicyApproval(request, scopes, principal),
          result,
        );
      }).pipe(
        Effect.provide(
          layerRuntime(`approval-race-${change}`, undefined, undefined, (sink) => ({
            ...sink,
            commitCommand: (input) =>
              input.approvalResolution?.status === "approved"
                ? Deferred.succeed(prepared, undefined).pipe(
                    Effect.andThen(Deferred.await(resume)),
                    Effect.andThen(sink.commitCommand(input)),
                  )
                : sink.commitCommand(input),
          })),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect.each(["decline", "expiry", "stop", "delete"] as const)(
  "resolves %s through host-owned state after the plugin is unloaded",
  (action) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const staged = yield* stage(`approval-host-${action}`);
      const request = response(staged.approval, "decline");
      if (action === "delete") {
        yield* orchestrator.respondThreadPolicyApproval(request, scopes, principal);
        yield* orchestrator
          .dispatch(
            send(staged.scope.threadId, "approval-host-delete:pending", "Another pending source"),
          )
          .pipe(Effect.provideService(PolicyApproval.RequestPrincipal, principal));
      }
      yield* Scope.close(staged.registration, Exit.void);
      if (action === "delete") {
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("approval-host-delete:delete"),
          threadId: staged.scope.threadId,
        });
        assert.isEmpty(
          yield* sql`SELECT proposal_id FROM plugin_thread_policy_approvals WHERE thread_id = ${staged.scope.threadId}`,
        );
        assert.isEmpty(
          yield* sql`SELECT command_id FROM plugin_thread_policy_approval_receipts WHERE thread_id = ${staged.scope.threadId}`,
        );
        return;
      }
      if (action === "expiry") {
        yield* TestClock.adjust(24 * 60 * 60 * 1_000);
        const expired = yield* orchestrator.listThreadPolicyApprovals(
          { scope: staged.scope },
          scopes,
        );
        assert.strictEqual(expired[0]?.status, "expired");
      } else if (action === "stop") {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("approval-host-stop:stop"),
          threadId: staged.scope.threadId,
        });
      }
      const result = yield* orchestrator.respondThreadPolicyApproval(request, scopes, principal);
      assert.strictEqual(
        result.approval.status,
        action === "expiry" ? "expired" : action === "stop" ? "cancelled" : "declined",
      );
      yield* assertNoSourceWork(staged);
      assert.strictEqual(staged.decisions(), 1);
      assert.deepEqual(
        yield* orchestrator.recoverThreadPolicyApproval(request, scopes, principal),
        { status: "committed", ...result },
      );
    }).pipe(Effect.provide(layerRuntime(`approval-host-${action}`)), Effect.scoped),
);
