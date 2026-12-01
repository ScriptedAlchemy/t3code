import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  ProviderDriverKind,
  ProviderTurnId,
  RunAttemptId,
  type OrchestrationV2Command,
  type RunId,
  type ThreadId,
  type ThreadPolicyWorkTarget,
} from "@t3tools/contracts";
import type { FeatureHostIntent } from "@t3tools/plugin-api/feature-domain";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as DomainStore from "../plugins/DomainStore.ts";
import * as ThreadPolicyContinuationStore from "../plugins/ThreadPolicyContinuationStore.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { makeControlledProvider } from "./testkit/ControlledProvider.ts";
import {
  providerInstanceId,
  decodeState,
  layerRuntime,
  plan,
  route,
  routeInitial,
  activate,
  createProject,
  create,
  send,
  identity,
  seed,
  settleRun,
  awaitRunStatus,
  seedActivePolicyExecution,
} from "./testkit/ThreadPolicyChildWorkFixture.ts";

const steer = (
  threadId: ThreadId,
  id: string,
  text: string,
  targetRunId: RunId,
): Extract<OrchestrationV2Command, { type: "message.dispatch" }> => ({
  ...send(threadId, id, text),
  dispatchMode: { type: "steer_active", targetRunId },
});

it.effect(
  "commits original execution ownership atomically and keeps its key reserved after downgrade",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const domains = yield* DomainStore.DomainStore;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      let decisions = 0;
      const scope = yield* activate(
        (input) => {
          decisions++;
          return routeInitial(input);
        },
        undefined,
        12,
      );
      yield* createProject();
      const command = create("child-work-initial");
      yield* sql`CREATE TRIGGER refuse_initial_work_receipt BEFORE INSERT
        ON orchestration_command_receipts WHEN NEW.command_id = 'child-work-initial:create'
        BEGIN SELECT RAISE(ABORT, 'fixture initial receipt failure'); END`;
      assert.isTrue(Result.isFailure(yield* orchestrator.dispatch(command).pipe(Effect.result)));
      assert.isNull(yield* projections.findThread(command.threadId));
      assert.isEmpty(yield* sql`SELECT thread_id FROM orchestration_v2_projection_threads`);
      assert.isEmpty(yield* sql`SELECT effect_id FROM orchestration_v2_effect_outbox`);
      assert.isNull(yield* domains.inspect(identity(command.threadId)));
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
      yield* sql`DROP TRIGGER refuse_initial_work_receipt`;

      const accepted = yield* orchestrator.dispatch(command);
      const parent = yield* orchestrator.getThreadProjection(command.threadId);
      assert.strictEqual(parent.subagents.length, 1);
      const task = parent.subagents[0]!;
      if (task.childThreadId === null) return yield* Effect.die("The owned child is missing.");
      if (task.runId === null) return yield* Effect.die("The owned child requires a parent run.");
      if (task.policyOwnership === undefined)
        return yield* Effect.die("The child requires persisted policy ownership.");
      const childId = task.childThreadId;
      const child = yield* orchestrator.getThreadProjection(childId);
      assert.strictEqual(child.runs.length, 1);
      const original = child.runs[0]!;
      assert.strictEqual(original.status, "starting");
      assert.strictEqual(original.delegatedTaskId, task.id);
      assert.deepEqual(original.policyWork, {
        parentThreadId: command.threadId,
        parentRunId: task.runId,
        taskId: task.id,
        owner: task.policyOwnership,
        key: "initial",
        commandId: command.commandId,
        queuedOrdinal: original.ordinal,
        origin: "create",
      });
      const state = yield* domains.inspect(identity(command.threadId));
      assert.deepEqual(state?.state, { count: 1 });
      const observations = yield* domains.readCommitted(identity(command.threadId));
      assert.strictEqual(observations.length, 1);
      assert.strictEqual(observations[0]?.commandId, command.commandId);
      assert.strictEqual(observations[0]?.coreSequence, accepted.sequence);
      const effects = yield* outbox.listByCommandId(command.commandId);
      const replay = yield* orchestrator.dispatch(command);
      assert.isTrue(replay.replayed);
      assert.strictEqual(replay.sequence, accepted.sequence);
      assert.strictEqual(decisions, 2);
      assert.deepEqual(yield* orchestrator.getThreadProjection(command.threadId), parent);
      assert.deepEqual(yield* orchestrator.getThreadProjection(childId), child);
      assert.deepEqual(yield* domains.inspect(identity(command.threadId)), state);
      assert.deepEqual(yield* outbox.listByCommandId(command.commandId), effects);

      for (const format of [12, 11] as const) {
        if (format === 11) {
          yield* Scope.close(scope, Exit.void);
          yield* activate(
            (input) => {
              assert.isFalse(
                input.relatedWork?.some((work) =>
                  work.executions.some((execution) => execution.key === "initial"),
                ) ?? false,
              );
              return route(input);
            },
            undefined,
            11,
          );
        }
        const collision = send(
          command.threadId,
          `child-work:initial-collision:${format}`,
          "enqueue-initial",
        );
        const refusal = yield* orchestrator.dispatch(collision).pipe(Effect.flip);
        assert.strictEqual(refusal._tag, "ThreadPolicyRefusal");
        if (refusal._tag === "ThreadPolicyRefusal")
          assert.strictEqual(refusal.reason, "invalid-decision");
        assert.deepEqual(yield* orchestrator.getThreadProjection(command.threadId), parent);
        assert.deepEqual(yield* orchestrator.getThreadProjection(childId), child);
        assert.deepEqual(yield* domains.inspect(identity(command.threadId)), state);
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(collision.commandId)));
        assert.isEmpty(yield* outbox.listByCommandId(collision.commandId));
      }
    }).pipe(Effect.provide(layerRuntime("child-work-initial")), Effect.scoped),
);

it.effect(
  "atomically enqueues exact owned work and cancels only that queued execution on replay",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const domains = yield* DomainStore.DomainStore;
      let decisions = 0;
      yield* activate((input) => {
        decisions++;
        assert.isTrue(Object.isFrozen(input.relatedWork));
        return route(input);
      });
      const { parentId, parentRunId, childId, task } = yield* seed("child-work-exact");
      if (task.policyOwnership === undefined)
        return yield* Effect.die("The child requires persisted policy ownership.");
      const user = send(childId, "child-work:user", "Keep the user's queued request");
      yield* orchestrator.dispatch(user);
      const enqueue = send(parentId, "child-work:enqueue", "enqueue");
      const committed = yield* orchestrator.dispatch(enqueue);
      const child = yield* orchestrator.getThreadProjection(childId);
      const policyRun = child.runs.find((run) => run.policyWork?.key === "follow-up")!;
      const userRun = child.runs.find((run) => run.userMessageId === user.messageId)!;
      assert.strictEqual(child.runs.length, 3);
      assert.isUndefined(child.runs[0]?.policyWork);
      assert.strictEqual(policyRun.status, "queued");
      assert.strictEqual(policyRun.delegatedTaskId, task.id);
      assert.deepEqual(policyRun.policyWork, {
        parentThreadId: parentId,
        parentRunId,
        taskId: task.id,
        owner: task.policyOwnership,
        key: "follow-up",
        commandId: enqueue.commandId,
        queuedOrdinal: policyRun.ordinal,
      });
      assert.strictEqual(userRun.policyWork, undefined);
      const observations = yield* domains.readCommitted(identity(parentId));
      assert.strictEqual(observations.at(-1)?.coreSequence, committed.sequence);
      assert.strictEqual(observations.at(-1)?.commandId, enqueue.commandId);
      const replay = yield* orchestrator.dispatch(enqueue);
      assert.isTrue(replay.replayed);
      assert.strictEqual(replay.sequence, committed.sequence);
      assert.strictEqual(decisions, 2);
      const cancel = send(parentId, "child-work:cancel", "cancel");
      const cancelled = yield* orchestrator.dispatch(cancel);
      const afterCancel = yield* orchestrator.getThreadProjection(childId);
      assert.strictEqual(
        afterCancel.runs.find((run) => run.id === policyRun.id)?.status,
        "cancelled",
      );
      assert.deepEqual(
        afterCancel.runs.find((run) => run.id === userRun.id),
        userRun,
      );
      assert.deepEqual(afterCancel.runs[0], child.runs[0]);
      assert.deepEqual((yield* domains.inspect(identity(parentId)))?.state, { count: 3 });
      assert.strictEqual((yield* orchestrator.dispatch(cancel)).sequence, cancelled.sequence);
      yield* orchestrator.dispatch(enqueue);
      assert.deepEqual(yield* orchestrator.getThreadProjection(childId), afterCancel);
      assert.strictEqual(decisions, 3);
    }).pipe(Effect.provide(layerRuntime("child-work-exact")), Effect.scoped),
);

it.effect("a user edit releases a queued policy prompt so a later policy cancel is refused", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const domains = yield* DomainStore.DomainStore;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const seen: Array<number> = [];
    yield* activate((input) => {
      const work = input.relatedWork?.find((entry) => entry.target.key === "review");
      seen.push(work?.executions.length ?? 0);
      return route(input);
    });
    const { parentId, childId } = yield* seed("child-work-edited");
    yield* orchestrator.dispatch(send(parentId, "child-work:edited-enqueue", "enqueue"));
    const before = yield* orchestrator.getThreadProjection(childId);
    const policyRun = before.runs.find((run) => run.policyWork?.key === "follow-up")!;
    assert.strictEqual(policyRun.status, "queued");
    const editedText = "The user replaced the policy's prompt";
    yield* orchestrator.dispatch({
      type: "queued-run.edit",
      commandId: CommandId.make("child-work:edit"),
      threadId: childId,
      runId: policyRun.id,
      text: editedText,
    });
    const edited = yield* orchestrator.getThreadProjection(childId);
    const editedRun = edited.runs.find((run) => run.id === policyRun.id)!;
    // The message keeps its ID; only the policy's authority over it is gone.
    assert.strictEqual(editedRun.userMessageId, policyRun.userMessageId);
    assert.strictEqual(editedRun.status, "queued");
    assert.strictEqual(editedRun.policyWork, undefined);
    assert.strictEqual(
      edited.messages.find((message) => message.id === policyRun.userMessageId)?.text,
      editedText,
    );
    // The edited run is no longer policy work, so the policy cannot even see it to cancel it.
    assert.deepEqual(seen, [0, 0]);
    const cancel = send(parentId, "child-work:edited-cancel", "cancel");
    const error = yield* orchestrator.dispatch(cancel).pipe(Effect.flip);
    assert.strictEqual(error._tag, "ThreadPolicyRefusal");
    if (error._tag === "ThreadPolicyRefusal") assert.strictEqual(error.reason, "refused");
    assert.deepEqual(yield* orchestrator.getThreadProjection(childId), edited);
    assert.isTrue(Option.isNone(yield* receipts.getByCommandId(cancel.commandId)));
    assert.deepEqual((yield* domains.inspect(identity(parentId)))?.state, { count: 2 });
  }).pipe(Effect.provide(layerRuntime("child-work-edited")), Effect.scoped),
);

it.effect(
  "rolls child, parent, and domain changes back when the source receipt cannot commit",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const domains = yield* DomainStore.DomainStore;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      yield* activate();
      const { parentId, childId } = yield* seed("child-work-rollback");
      const beforeParent = yield* orchestrator.getThreadProjection(parentId);
      const beforeChild = yield* orchestrator.getThreadProjection(childId);
      const beforeDomain = yield* domains.inspect(identity(parentId));
      const enqueue = send(parentId, "child-work:receipt-fails", "enqueue");
      yield* sql`CREATE TRIGGER refuse_child_work_receipt BEFORE INSERT
      ON orchestration_command_receipts WHEN NEW.command_id = 'child-work:receipt-fails'
      BEGIN SELECT RAISE(ABORT, 'fixture receipt failure'); END`;
      assert.isTrue(Result.isFailure(yield* orchestrator.dispatch(enqueue).pipe(Effect.result)));
      assert.deepEqual(yield* orchestrator.getThreadProjection(parentId), beforeParent);
      assert.deepEqual(yield* orchestrator.getThreadProjection(childId), beforeChild);
      assert.deepEqual(yield* domains.inspect(identity(parentId)), beforeDomain);
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(enqueue.commandId)));
      assert.isEmpty(yield* outbox.listByCommandId(enqueue.commandId));
      yield* sql`DROP TRIGGER refuse_child_work_receipt`;
      yield* orchestrator.dispatch(enqueue);
      const after = yield* orchestrator.getThreadProjection(childId);
      assert.strictEqual(after.runs.filter((run) => run.policyWork !== undefined).length, 1);
      assert.deepEqual((yield* domains.inspect(identity(parentId)))?.state, { count: 2 });
    }).pipe(Effect.provide(layerRuntime("child-work-rollback")), Effect.scoped),
);

it.effect("refuses cancellation after the exact policy execution has started or settled", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const domains = yield* DomainStore.DomainStore;
    const sink = yield* EventSink.EventSinkV2;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    let cancellation: Extract<FeatureHostIntent, { type: "related-work.cancel" }> | undefined;
    yield* activate((input) => {
      if (input.command.text === "cancel") {
        const work = input.relatedWork?.find((entry) => entry.target.key === "review");
        const execution = work?.executions.find((entry) => entry.key === "follow-up");
        if (work !== undefined && execution !== undefined)
          cancellation = {
            type: "related-work.cancel",
            target: work.target,
            key: execution.key,
            runId: execution.runId,
          };
        if (cancellation !== undefined)
          return {
            type: "augment",
            plan: plan(decodeState(input.snapshot.state).count + 1, [cancellation]),
          };
      }
      return route(input);
    });
    const { parentId, childId, task } = yield* seed("child-work-started");
    yield* orchestrator.dispatch(send(parentId, "child-work:started-enqueue", "enqueue"));
    const original = yield* orchestrator.getThreadProjection(childId);
    const policyRun = original.runs.find((run) => run.policyWork !== undefined)!;
    const afterSequence = yield* sink.latestSequence({ threadId: childId });
    yield* settleRun(childId, original.runs[0]!.id);
    yield* awaitRunStatus(childId, policyRun.id, "starting", afterSequence);
    const promoted = yield* orchestrator.getThreadProjection(childId);
    const promotedRun = promoted.runs.find((run) => run.id === policyRun.id)!;
    const now = yield* DateTime.now;
    for (const status of ["running", "completed"] as const) {
      if (status === "running") {
        yield* sink.write({
          events: [
            {
              id: EventId.make(`child-work:execution-${status}`),
              type: "run.updated",
              threadId: childId,
              runId: policyRun.id,
              occurredAt: now,
              payload: { ...promotedRun, status, startedAt: now, completedAt: null },
            },
          ],
        });
      } else {
        const parentSequence = yield* sink.latestSequence({ threadId: parentId });
        yield* settleRun(childId, policyRun.id);
        const completedTask = yield* sink
          .stream({
            threadId: parentId,
            afterSequence: parentSequence,
            eventType: "subagent.updated",
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "subagent.updated" &&
                event.payload.id === task.id &&
                event.payload.status === "completed",
            ),
            Stream.runHead,
          );
        assert.isTrue(Option.isSome(completedTask));
      }
      const before = yield* orchestrator.getThreadProjection(childId);
      const command = send(parentId, `child-work:cancel-${status}`, "cancel");
      const error = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      assert.strictEqual(error._tag, "ThreadPolicyRefusal");
      if (error._tag === "ThreadPolicyRefusal")
        assert.strictEqual(error.reason, status === "running" ? "busy" : "invalid-decision");
      assert.deepEqual(yield* orchestrator.getThreadProjection(childId), before);
      assert.deepEqual((yield* domains.inspect(identity(parentId)))?.state, { count: 2 });
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
    }
  }).pipe(Effect.provide(layerRuntime("child-work-started")), Effect.scoped),
);

it.effect("ordinary child follow-ups do not inherit ownership or revive an old task handle", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const domains = yield* DomainStore.DomainStore;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    let retained: ThreadPolicyWorkTarget | undefined;
    yield* activate((input) => route(input, retained));
    const { parentId, parentRunId, childId, task } = yield* seed("child-work-user-episode");
    retained = { parentRunId, taskId: task.id, childThreadId: childId, key: "review" };
    const child = yield* orchestrator.getThreadProjection(childId);
    yield* settleRun(childId, child.runs[0]!.id);
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make("child-work:original-result"),
          type: "subagent.updated",
          threadId: parentId,
          runId: parentRunId,
          nodeId: task.id,
          occurredAt: now,
          payload: {
            ...task,
            status: "completed",
            result: "Done",
            completedAt: now,
            updatedAt: now,
          },
        },
      ],
    });
    const user = send(childId, "child-work:new-user-episode", "A separate user request");
    yield* orchestrator.dispatch(user);
    const afterUser = yield* orchestrator.getThreadProjection(childId);
    const userRun = afterUser.runs.find((run) => run.userMessageId === user.messageId)!;
    const parent = yield* orchestrator.getThreadProjection(parentId);
    const followup = parent.subagents.find((row) => row.id === userRun.delegatedTaskId)!;
    assert.notStrictEqual(followup.id, task.id);
    assert.strictEqual(followup.policyOwnership, undefined);
    assert.strictEqual(userRun.policyWork, undefined);
    const command = send(parentId, "child-work:stale-target", "enqueue");
    const error = yield* orchestrator.dispatch(command).pipe(Effect.flip);
    assert.strictEqual(error._tag, "ThreadPolicyRefusal");
    if (error._tag === "ThreadPolicyRefusal") assert.strictEqual(error.reason, "invalid-decision");
    assert.deepEqual(yield* orchestrator.getThreadProjection(childId), afterUser);
    assert.deepEqual(yield* orchestrator.getThreadProjection(parentId), parent);
    assert.deepEqual((yield* domains.inspect(identity(parentId)))?.state, { count: 1 });
    assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
  }).pipe(Effect.provide(layerRuntime("child-work-user-episode")), Effect.scoped),
);

it.effect("a child revision change after preparation rolls the entire stale decision back", () =>
  Effect.gen(function* () {
    const prepared = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    let pause = false;
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const domains = yield* DomainStore.DomainStore;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      yield* activate();
      const { parentId, childId } = yield* seed("child-work-race");
      const beforeParent = yield* orchestrator.getThreadProjection(parentId);
      const beforeChild = yield* orchestrator.getThreadProjection(childId);
      const command = send(parentId, "child-work:racing-enqueue", "enqueue");
      pause = true;
      const deciding = yield* orchestrator.dispatch(command).pipe(Effect.result, Effect.forkScoped);
      yield* Deferred.await(prepared);
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("child-work:concurrent-child-change"),
            type: "thread.metadata-updated",
            threadId: childId,
            occurredAt: now,
            payload: {
              ...beforeChild.thread,
              title: "Changed during the policy decision",
              updatedAt: now,
            },
          },
        ],
      });
      const changed = yield* orchestrator.getThreadProjection(childId);
      yield* Deferred.succeed(resume, undefined);
      const result = yield* Fiber.join(deciding);
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.strictEqual(result.failure._tag, "ThreadPolicyRefusal");
        if (result.failure._tag === "ThreadPolicyRefusal")
          assert.strictEqual(result.failure.reason, "stale-decision");
      }
      assert.deepEqual(yield* orchestrator.getThreadProjection(parentId), beforeParent);
      assert.deepEqual(yield* orchestrator.getThreadProjection(childId), changed);
      assert.deepEqual((yield* domains.inspect(identity(parentId)))?.state, { count: 1 });
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
    }).pipe(
      Effect.provide(
        layerRuntime("child-work-race", () =>
          pause
            ? Deferred.succeed(prepared, undefined).pipe(Effect.andThen(Deferred.await(resume)))
            : Effect.void,
        ),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect(
  "a committed parent Stop blocks queued policy work before its child stop effect drains",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sink = yield* EventSink.EventSinkV2;
      yield* activate();
      const { parentId, childId } = yield* seed("child-work-stop");
      yield* orchestrator.dispatch(send(parentId, "child-work:stop-enqueue", "enqueue"));
      const user = send(childId, "child-work:stop-user", "Keep this queued user message");
      yield* orchestrator.dispatch(user);
      const child = yield* orchestrator.getThreadProjection(childId);
      const policyRun = child.runs.find((run) => run.policyWork !== undefined)!;
      const userRun = child.runs.find((run) => run.userMessageId === user.messageId)!;
      const stopId = CommandId.make("child-work:parent-stop");
      yield* orchestrator.dispatch({ type: "thread.stop", commandId: stopId, threadId: parentId });
      const stopEffects = yield* outbox.listByCommandId(stopId);
      assert.isTrue(
        stopEffects.some(
          (effect) => effect.request.type === "delegated-tasks.stop" && effect.status === "pending",
        ),
      );
      const afterSequence = yield* sink.latestSequence({ threadId: childId });
      yield* settleRun(childId, child.runs[0]!.id);
      const cancelled = yield* sink
        .stream({ threadId: childId, afterSequence, eventType: "run.updated" })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.id === policyRun.id &&
              event.payload.status === "cancelled",
          ),
          Stream.runHead,
        );
      assert.isTrue(Option.isSome(cancelled));
      const started = yield* sink
        .stream({ threadId: childId, afterSequence, eventType: "run.updated" })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.id === userRun.id &&
              event.payload.status === "starting",
          ),
          Stream.runHead,
        );
      assert.isTrue(Option.isSome(started));
      const after = yield* orchestrator.getThreadProjection(childId);
      assert.strictEqual(after.runs.find((run) => run.id === policyRun.id)?.status, "cancelled");
      const retainedUserRun = after.runs.find((run) => run.id === userRun.id);
      assert.strictEqual(retainedUserRun?.userMessageId, user.messageId);
      assert.notStrictEqual(retainedUserRun?.status, "cancelled");
      assert.notStrictEqual(retainedUserRun?.queueHeld, true);
      assert.strictEqual(
        after.messages.find((message) => message.id === user.messageId)?.text,
        user.text,
      );
    }).pipe(Effect.provide(layerRuntime("child-work-stop")), Effect.scoped),
);

it.effect(
  "a terminal parent can atomically enqueue its still-open child from a complete continuation",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const domains = yield* DomainStore.DomainStore;
      const continuations = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
      let decisions = 0;
      yield* activate(route, (input) => {
        decisions++;
        const work = input.relatedWork?.[0];
        if (work === undefined) return { type: "refused", reason: "invalid-request" };
        return {
          type: "complete",
          plan: plan(decodeState(input.snapshot.state).count + 1, [
            {
              type: "related-work.enqueue",
              target: work.target,
              key: "continuation-follow-up",
              text: "Finish the review after the parent's provider turn ended",
            },
          ]),
        };
      });
      const { parentId, parentRunId, childId, task } = yield* seed("child-work-continuation");
      yield* settleRun(parentId, parentRunId);
      const record = yield* continuations.findByRun(parentId, parentRunId);
      assert.isNotNull(record);
      const claim = yield* continuations.claim({
        observationId: record!.observation.observationId,
        workerId: "child-work-fixture",
      });
      assert.isNotNull(claim);
      yield* orchestrator.processThreadContinuation(claim!);
      const child = yield* orchestrator.getThreadProjection(childId);
      const execution = child.runs.find((run) => run.policyWork?.key === "continuation-follow-up")!;
      assert.strictEqual(execution.status, "queued");
      assert.strictEqual(execution.delegatedTaskId, task.id);
      assert.strictEqual(execution.policyWork?.commandId, claim!.commandId);
      assert.strictEqual((yield* orchestrator.getThreadProjection(parentId)).runs.length, 1);
      assert.deepEqual((yield* domains.inspect(identity(parentId)))?.state, { count: 2 });
      assert.strictEqual(
        (yield* continuations.get(claim!.observation.observationId))?.receipt?.outcome,
        "complete",
      );
      const replay = yield* orchestrator.processThreadContinuation(claim!).pipe(Effect.flip);
      assert.strictEqual(replay._tag, "ThreadPolicyRefusal");
      if (replay._tag === "ThreadPolicyRefusal") {
        assert.strictEqual(replay.reason, "stale-decision");
      }
      assert.deepEqual(yield* orchestrator.getThreadProjection(childId), child);
      assert.strictEqual(decisions, 1);
    }).pipe(Effect.provide(layerRuntime("child-work-continuation")), Effect.scoped),
);

it.effect.each(["follow-up", "initial", "initial-unloaded"] as const)(
  "interrupts the exact %s policy attempt after atomic commit and preserves user work",
  (execution) =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider(providerInstanceId);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const domains = yield* DomainStore.DomainStore;
        const sink = yield* EventSink.EventSinkV2;
        const initial = execution !== "follow-up";
        const count = initial ? 2 : 3;
        const active = yield* seedActivePolicyExecution(
          "child-work-interrupt",
          provider,
          undefined,
          initial ? "initial" : "follow-up",
        );
        assert.strictEqual(active.run.policyWork?.origin, initial ? "create" : undefined);
        const user = send(
          active.childId,
          "child-work:interrupt-user",
          "Keep the next user request",
        );
        yield* orchestrator.dispatch(user);
        const before = yield* orchestrator.getThreadProjection(active.childId);
        const userRun = before.runs.find((run) => run.userMessageId === user.messageId)!;
        const command = send(
          active.parentId,
          "child-work:interrupt",
          initial ? "interrupt-initial" : "interrupt",
        );
        const committed = yield* orchestrator.dispatch(command);
        const effects = yield* outbox.listByCommandId(command.commandId);
        const interrupts = effects.filter(
          (effect) => effect.request.type === "provider-turn.interrupt-exact",
        );
        assert.strictEqual(interrupts.length, 1);
        const interrupt = interrupts[0]!;
        if (interrupt.request.type !== "provider-turn.interrupt-exact")
          return yield* Effect.die("Missing exact interrupt.");
        const target = interrupt.request.target;
        assert.strictEqual(target.sourceCommandId, command.commandId);
        assert.strictEqual(target.runId, active.run.id);
        assert.strictEqual(target.messageId, active.run.userMessageId);
        assert.strictEqual(target.attemptId, active.attempt.id);
        assert.strictEqual(target.providerThreadId, active.providerTurn.providerThreadId);
        assert.strictEqual(target.providerTurnId, active.providerTurn.id);
        assert.deepEqual(target.policyWork, active.run.policyWork);
        assert.strictEqual(interrupt.status, "pending");
        assert.isEmpty(yield* Ref.get(provider.exactCalls));
        assert.isEmpty(yield* Ref.get(provider.genericCalls));
        const accepted = yield* orchestrator.getThreadProjection(active.childId);
        assert.strictEqual(
          accepted.runs.find((run) => run.id === active.run.id)?.status,
          "running",
        );
        assert.deepEqual(
          accepted.runs.find((run) => run.id === userRun.id),
          userRun,
        );
        assert.isFalse(accepted.turnItems.some((item) => item.type === "run_interrupt_request"));
        const marker = accepted.turnItems.find((item) => item.id === target.requestId);
        assert.strictEqual(marker?.type, "system_notice");
        if (marker?.type === "system_notice")
          assert.strictEqual(marker.policyInterrupt?.attemptId, active.attempt.id);
        assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count });
        const observations = yield* domains.readCommitted(identity(active.parentId));
        assert.strictEqual(observations.at(-1)?.coreSequence, committed.sequence);
        const replay = yield* orchestrator.dispatch(command);
        assert.isTrue(replay.replayed);
        assert.strictEqual(replay.sequence, committed.sequence);
        assert.strictEqual(
          (yield* outbox.listByCommandId(command.commandId)).length,
          effects.length,
        );
        const replayed = yield* orchestrator.getThreadProjection(active.childId);
        assert.strictEqual(
          replayed.turnItems.filter((item) => item.id === target.requestId).length,
          1,
        );
        if (execution === "initial-unloaded") {
          yield* Scope.close(active.scope, Exit.void);
          assert.deepEqual(
            (yield* orchestrator.getThreadPolicy({ threadId: active.parentId })).availability,
            { available: false, reason: "unavailable" },
          );
        }
        const afterSequence = yield* sink.latestSequence({ threadId: active.childId });
        yield* worker.drain();
        yield* awaitRunStatus(active.childId, active.run.id, "interrupted", afterSequence);
        const calls = yield* Ref.get(provider.exactCalls);
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0]?.runId, active.run.id);
        assert.strictEqual(calls[0]?.attemptId, active.attempt.id);
        assert.strictEqual(calls[0]?.providerTurnId, active.providerTurn.id);
        assert.strictEqual(calls[0]?.nativeTurnId, target.nativeTurnId);
        assert.isEmpty(yield* Ref.get(provider.genericCalls));
        yield* orchestrator.dispatch(command);
        yield* worker.drain();
        assert.strictEqual((yield* Ref.get(provider.exactCalls)).length, 1);
        const after = yield* orchestrator.getThreadProjection(active.childId);
        assert.strictEqual(
          after.attempts.find((attempt) => attempt.id === active.attempt.id)?.status,
          "interrupted",
        );
        const retained = after.runs.find((run) => run.id === userRun.id);
        assert.strictEqual(retained?.userMessageId, user.messageId);
        assert.notStrictEqual(retained?.status, "cancelled");
        assert.notStrictEqual(retained?.queueHeld, true);
        assert.strictEqual(
          after.messages.find((message) => message.id === user.messageId)?.text,
          user.text,
        );
        assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count });
      }).pipe(Effect.provide(layerRuntime("child-work-interrupt", undefined, provider.layer)));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a user steer into a policy attempt makes a later exact interrupt refused", () =>
  Effect.gen(function* () {
    const steerCalls = yield* Ref.make(0);
    const provider = yield* makeControlledProvider(providerInstanceId, {
      onSteer: () => Ref.update(steerCalls, (count) => count + 1),
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const domains = yield* DomainStore.DomainStore;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const active = yield* seedActivePolicyExecution("child-work-steered", provider);
      const userSteer = steer(
        active.childId,
        "child-work:steer",
        "Actually, keep going and add tests",
        active.run.id,
      );
      yield* orchestrator.dispatch(userSteer);
      yield* worker.drain();
      const steered = yield* orchestrator.getThreadProjection(active.childId);
      const steeredRun = steered.runs.find((run) => run.id === active.run.id)!;
      // The steer joins the live turn: same run, same attempt, no policy ownership.
      assert.strictEqual(steeredRun.status, "running");
      assert.strictEqual(steeredRun.activeAttemptId, active.attempt.id);
      assert.strictEqual(steeredRun.userMessageId, active.run.userMessageId);
      assert.strictEqual(steeredRun.policyWork, undefined);
      assert.strictEqual(yield* Ref.get(steerCalls), 1);
      const command = send(active.parentId, "child-work:steered-interrupt", "interrupt");
      const error = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      assert.strictEqual(error._tag, "ThreadPolicyRefusal");
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
      assert.isEmpty(yield* outbox.listByCommandId(command.commandId));
      assert.deepEqual(yield* orchestrator.getThreadProjection(active.childId), steered);
      // The refusal commits no plan, so the domain is unchanged from create + enqueue.
      assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count: 2 });
      yield* worker.drain();
      assert.isEmpty(yield* Ref.get(provider.exactCalls));
      assert.isEmpty(yield* Ref.get(provider.genericCalls));
      assert.strictEqual(
        (yield* orchestrator.getThreadProjection(active.childId)).runs.find(
          (run) => run.id === active.run.id,
        )?.status,
        "running",
      );
    }).pipe(Effect.provide(layerRuntime("child-work-steered", undefined, provider.layer)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a user steer after an exact interrupt is queued leaves the turn running", () =>
  Effect.gen(function* () {
    const steerCalls = yield* Ref.make(0);
    const provider = yield* makeControlledProvider(providerInstanceId, {
      onSteer: () => Ref.update(steerCalls, (count) => count + 1),
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const active = yield* seedActivePolicyExecution("child-work-steered-late", provider);
      const command = send(active.parentId, "child-work:late-interrupt", "interrupt");
      yield* orchestrator.dispatch(command);
      const effects = yield* outbox.listByCommandId(command.commandId);
      const interrupt = effects.find(
        (effect) => effect.request.type === "provider-turn.interrupt-exact",
      );
      assert.isDefined(interrupt);
      assert.strictEqual(interrupt?.status, "pending");
      // The user steers while the interrupt is still queued, before the outbox delivers it.
      const userSteer = steer(
        active.childId,
        "child-work:late-steer",
        "Wait, add tests first",
        active.run.id,
      );
      yield* orchestrator.dispatch(userSteer);
      // Ownership is released when the steer commits, before any effect runs.
      const steered = yield* orchestrator.getThreadProjection(active.childId);
      assert.strictEqual(
        steered.runs.find((run) => run.id === active.run.id)?.policyWork,
        undefined,
      );
      yield* worker.drain();
      assert.strictEqual(yield* Ref.get(steerCalls), 1);
      // Delivery re-checks ownership and goes stale; the provider is never asked to interrupt.
      assert.isEmpty(yield* Ref.get(provider.exactCalls));
      assert.isEmpty(yield* Ref.get(provider.genericCalls));
      const after = yield* orchestrator.getThreadProjection(active.childId);
      const run = after.runs.find((candidate) => candidate.id === active.run.id)!;
      assert.strictEqual(run.status, "running");
      assert.strictEqual(
        after.attempts.find((attempt) => attempt.id === active.attempt.id)?.status,
        "running",
      );
      assert.strictEqual(
        after.messages.find((message) => message.id === userSteer.messageId)?.text,
        userSteer.text,
      );
      assert.notStrictEqual(
        (yield* outbox.listByCommandId(command.commandId)).find(
          (effect) => effect.request.type === "provider-turn.interrupt-exact",
        )?.status,
        "pending",
      );
    }).pipe(Effect.provide(layerRuntime("child-work-steered-late", undefined, provider.layer)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a queued user message beside a policy attempt leaves its interrupt authority intact",
  () =>
    Effect.gen(function* () {
      const steerCalls = yield* Ref.make(0);
      const provider = yield* makeControlledProvider(providerInstanceId, {
        onSteer: () => Ref.update(steerCalls, (count) => count + 1),
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const active = yield* seedActivePolicyExecution("child-work-beside", provider);
        // A plain send queues a separate turn; it never joins the policy's live turn.
        const user = send(active.childId, "child-work:beside-user", "A later user request");
        yield* orchestrator.dispatch(user);
        yield* worker.drain();
        const beside = yield* orchestrator.getThreadProjection(active.childId);
        const besideRun = beside.runs.find((run) => run.id === active.run.id)!;
        assert.strictEqual(besideRun.status, "running");
        assert.deepEqual(besideRun.policyWork, active.run.policyWork);
        assert.strictEqual(
          beside.runs.find((run) => run.userMessageId === user.messageId)?.status,
          "queued",
        );
        assert.strictEqual(yield* Ref.get(steerCalls), 0);
        // The policy still owns its turn, so its exact interrupt is accepted and delivered.
        const command = send(active.parentId, "child-work:beside-interrupt", "interrupt");
        yield* orchestrator.dispatch(command);
        const interrupt = (yield* outbox.listByCommandId(command.commandId)).find(
          (effect) => effect.request.type === "provider-turn.interrupt-exact",
        );
        assert.isDefined(interrupt);
        yield* worker.drain();
        assert.strictEqual((yield* Ref.get(provider.exactCalls)).length, 1);
        assert.strictEqual(
          (yield* orchestrator.getThreadProjection(active.childId)).runs.find(
            (run) => run.id === active.run.id,
          )?.status,
          "interrupted",
        );
      }).pipe(Effect.provide(layerRuntime("child-work-beside", undefined, provider.layer)));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "rolls the exact interruption marker, effect, and domain state back with a failed receipt",
  () =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider(providerInstanceId);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const domains = yield* DomainStore.DomainStore;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const active = yield* seedActivePolicyExecution("child-work-interrupt-rollback", provider);
        const parent = yield* orchestrator.getThreadProjection(active.parentId);
        const child = yield* orchestrator.getThreadProjection(active.childId);
        const state = yield* domains.inspect(identity(active.parentId));
        const command = send(active.parentId, "child-work:interrupt-receipt-fails", "interrupt");
        yield* sql`CREATE TRIGGER refuse_child_interrupt_receipt BEFORE INSERT
        ON orchestration_command_receipts WHEN NEW.command_id = 'child-work:interrupt-receipt-fails'
        BEGIN SELECT RAISE(ABORT, 'fixture interrupt receipt failure'); END`;
        assert.isTrue(Result.isFailure(yield* orchestrator.dispatch(command).pipe(Effect.result)));
        assert.deepEqual(yield* orchestrator.getThreadProjection(active.parentId), parent);
        assert.deepEqual(yield* orchestrator.getThreadProjection(active.childId), child);
        assert.deepEqual(yield* domains.inspect(identity(active.parentId)), state);
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
        assert.isEmpty(yield* outbox.listByCommandId(command.commandId));
        assert.isEmpty(yield* Ref.get(provider.exactCalls));
        yield* sql`DROP TRIGGER refuse_child_interrupt_receipt`;
        yield* orchestrator.dispatch(command);
        const effects = yield* outbox.listByCommandId(command.commandId);
        assert.strictEqual(
          effects.filter((effect) => effect.request.type === "provider-turn.interrupt-exact")
            .length,
          1,
        );
        assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count: 3 });
        assert.isEmpty(yield* Ref.get(provider.exactCalls));
      }).pipe(
        Effect.provide(layerRuntime("child-work-interrupt-rollback", undefined, provider.layer)),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a replaced attempt cannot be interrupted after the old request reaches the adapter",
  () =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const provider = yield* makeControlledProvider(providerInstanceId, {
        beforeExact: Deferred.succeed(reached, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
        ),
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const active = yield* seedActivePolicyExecution("child-work-interrupt-replaced", provider);
        const user = send(active.childId, "child-work:replaced-user", "Retain this user message");
        yield* orchestrator.dispatch(user);
        const command = send(active.parentId, "child-work:interrupt-replaced", "interrupt");
        yield* orchestrator.dispatch(command);
        const executing = yield* worker.drain().pipe(Effect.forkScoped);
        yield* Deferred.await(reached);
        const now = yield* DateTime.now;
        const attemptId = RunAttemptId.make("child-work:replacement-attempt");
        const providerTurnId = ProviderTurnId.make("child-work:replacement-turn");
        yield* sink.write({
          events: [
            {
              id: EventId.make("child-work:attempt-superseded"),
              type: "run-attempt.updated",
              threadId: active.childId,
              runId: active.run.id,
              occurredAt: now,
              payload: { ...active.attempt, status: "superseded", completedAt: now },
            },
            {
              id: EventId.make("child-work:attempt-replacement"),
              type: "run-attempt.created",
              threadId: active.childId,
              runId: active.run.id,
              occurredAt: now,
              payload: {
                ...active.attempt,
                id: attemptId,
                attemptOrdinal: active.attempt.attemptOrdinal + 1,
                providerTurnId,
                reason: "steering_restart",
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
            {
              id: EventId.make("child-work:provider-turn-replacement"),
              type: "provider-turn.updated",
              threadId: active.childId,
              runId: active.run.id,
              occurredAt: now,
              payload: {
                ...active.providerTurn,
                id: providerTurnId,
                runAttemptId: attemptId,
                ordinal: active.providerTurn.ordinal + 1,
                nativeTurnRef: {
                  driver: ProviderDriverKind.make("codex"),
                  nativeId: "native:replacement",
                  strength: "strong",
                },
                startedAt: now,
              },
            },
            {
              id: EventId.make("child-work:active-attempt-replacement"),
              type: "run.updated",
              threadId: active.childId,
              runId: active.run.id,
              occurredAt: now,
              payload: { ...active.run, activeAttemptId: attemptId },
            },
          ],
        });
        const replacement = yield* orchestrator.getThreadProjection(active.childId);
        yield* Deferred.succeed(resume, undefined);
        yield* Fiber.join(executing);
        assert.isEmpty(yield* Ref.get(provider.exactCalls));
        assert.isEmpty(yield* Ref.get(provider.genericCalls));
        assert.deepEqual(yield* orchestrator.getThreadProjection(active.childId), replacement);
        const effects = yield* outbox.listByCommandId(command.commandId);
        assert.strictEqual(
          effects.find((effect) => effect.request.type === "provider-turn.interrupt-exact")?.status,
          "succeeded",
        );
        const retained = replacement.runs.find((run) => run.userMessageId === user.messageId);
        assert.strictEqual(retained?.status, "queued");
        assert.notStrictEqual(retained?.queueHeld, true);
      }).pipe(
        Effect.provide(layerRuntime("child-work-interrupt-replaced", undefined, provider.layer)),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a failed exact provider interruption does not falsely settle work or invoke generic Stop",
  () =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider(providerInstanceId, { failExact: true });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const active = yield* seedActivePolicyExecution("child-work-interrupt-failed", provider);
        const user = send(
          active.childId,
          "child-work:failed-user",
          "Keep waiting for this request",
        );
        yield* orchestrator.dispatch(user);
        const command = send(active.parentId, "child-work:interrupt-failed", "interrupt");
        yield* orchestrator.dispatch(command);
        const accepted = yield* orchestrator.getThreadProjection(active.childId);
        yield* worker.drain();
        assert.deepEqual(yield* orchestrator.getThreadProjection(active.childId), accepted);
        assert.strictEqual((yield* Ref.get(provider.exactCalls)).length, 1);
        assert.isEmpty(yield* Ref.get(provider.genericCalls));
        const effects = yield* outbox.listByCommandId(command.commandId);
        const pending = effects.find(
          (effect) => effect.request.type === "provider-turn.interrupt-exact",
        );
        assert.strictEqual(pending?.status, "pending");
        assert.strictEqual(pending?.attemptCount, 1);
        assert.isFalse(accepted.turnItems.some((item) => item.type === "run_interrupt_result"));
      }).pipe(
        Effect.provide(layerRuntime("child-work-interrupt-failed", undefined, provider.layer)),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("refuses active interruption when the live provider has no exact-turn capability", () =>
  Effect.gen(function* () {
    const provider = yield* makeControlledProvider(providerInstanceId, { supportsExact: false });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const domains = yield* DomainStore.DomainStore;
      const active = yield* seedActivePolicyExecution("child-work-interrupt-unsupported", provider);
      const parent = yield* orchestrator.getThreadProjection(active.parentId);
      const child = yield* orchestrator.getThreadProjection(active.childId);
      const command = send(active.parentId, "child-work:interrupt-unsupported", "interrupt");
      const failure = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      assert.strictEqual(failure._tag, "ThreadPolicyRefusal");
      if (failure._tag === "ThreadPolicyRefusal") assert.strictEqual(failure.reason, "unavailable");
      assert.deepEqual(yield* orchestrator.getThreadProjection(active.parentId), parent);
      assert.deepEqual(yield* orchestrator.getThreadProjection(active.childId), child);
      assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count: 2 });
      assert.isEmpty(yield* outbox.listByCommandId(command.commandId));
      assert.isEmpty(yield* Ref.get(provider.exactCalls));
      assert.isEmpty(yield* Ref.get(provider.genericCalls));
    }).pipe(
      Effect.provide(layerRuntime("child-work-interrupt-unsupported", undefined, provider.layer)),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a complete continuation interrupts the exact active child from its durable observation",
  () =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider(providerInstanceId);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const continuations = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
        const domains = yield* DomainStore.DomainStore;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        let decisions = 0;
        const active = yield* seedActivePolicyExecution(
          "child-work-interrupt-continuation",
          provider,
          (input) => {
            decisions++;
            const work = input.relatedWork?.find((entry) => entry.target.key === "review");
            const execution = work?.executions.find((entry) => entry.key === "follow-up");
            if (work === undefined || execution?.active === undefined)
              return { type: "refused", reason: "invalid-request" };
            return {
              type: "complete",
              plan: plan(decodeState(input.snapshot.state).count + 1, [
                {
                  type: "related-work.interrupt",
                  target: work.target,
                  key: execution.key,
                  runId: execution.runId,
                  ...execution.active,
                },
              ]),
            };
          },
        );
        const parent = yield* orchestrator.getThreadProjection(active.parentId);
        const source = parent.runs.find((run) => run.id !== active.parentRunId)!;
        const afterSequence = yield* sink.latestSequence({ threadId: active.parentId });
        yield* provider.finish(active.parentRunId, "completed");
        yield* awaitRunStatus(active.parentId, active.parentRunId, "completed", afterSequence);
        yield* worker.drain();
        yield* awaitRunStatus(active.parentId, source.id, "starting", afterSequence);
        yield* worker.drain();
        yield* awaitRunStatus(active.parentId, source.id, "running", afterSequence);
        yield* provider.finish(source.id, "completed");
        yield* awaitRunStatus(active.parentId, source.id, "completed", afterSequence);
        yield* worker.drain();
        const record = yield* continuations.findByRun(active.parentId, source.id);
        assert.isNotNull(record);
        const claim = yield* continuations.claim({
          observationId: record!.observation.observationId,
          workerId: "child-interrupt-continuation",
        });
        assert.isNotNull(claim);
        yield* orchestrator.processThreadContinuation(claim!);
        const effects = yield* outbox.listByCommandId(claim!.commandId);
        const interrupt = effects.find(
          (effect) => effect.request.type === "provider-turn.interrupt-exact",
        );
        assert.isDefined(interrupt);
        if (interrupt?.request.type === "provider-turn.interrupt-exact") {
          assert.strictEqual(interrupt.request.target.attemptId, active.attempt.id);
          assert.strictEqual(interrupt.request.target.sourceCommandId, claim!.commandId);
        }
        assert.strictEqual(
          (yield* continuations.get(claim!.observation.observationId))?.receipt?.outcome,
          "complete",
        );
        assert.strictEqual(
          (yield* orchestrator.getThreadProjection(active.parentId)).runs.length,
          2,
        );
        assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count: 3 });
        const beforeInterrupt = yield* sink.latestSequence({ threadId: active.childId });
        yield* worker.drain();
        yield* awaitRunStatus(active.childId, active.run.id, "interrupted", beforeInterrupt);
        assert.strictEqual((yield* Ref.get(provider.exactCalls)).length, 1);
        assert.isEmpty(yield* Ref.get(provider.genericCalls));
        const replay = yield* orchestrator.processThreadContinuation(claim!).pipe(Effect.flip);
        assert.strictEqual(replay._tag, "ThreadPolicyRefusal");
        if (replay._tag === "ThreadPolicyRefusal")
          assert.strictEqual(replay.reason, "stale-decision");
        assert.strictEqual(decisions, 1);
      }).pipe(
        Effect.provide(
          layerRuntime("child-work-interrupt-continuation", undefined, provider.layer),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
