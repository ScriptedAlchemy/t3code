import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, rs } from "effect-rstest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { CommandId, EventId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type {
  ThreadPolicyApproval,
  ThreadPolicyApprovalRespondRequest,
} from "@t3tools/contracts/threadPolicy";
import type { FeatureHostIntent } from "@t3tools/plugin-api/feature-domain";
import type { FeatureThreadContinuationDecision } from "@t3tools/plugin-api/feature-thread-policy";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as DomainStore from "../plugins/DomainStore.ts";
import * as ThreadPolicyContinuation from "../plugins/ThreadPolicyContinuation.ts";
import * as ThreadPolicyContinuationStore from "../plugins/ThreadPolicyContinuationStore.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  activate,
  create,
  createProject,
  identity,
  layerRuntime,
  plan,
  route,
  send,
} from "../../testkit/ThreadPolicyChildWorkFixture.ts";

const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
const principal = "continuation-approver";
const followUp = "Apply the approved review.";

const propose = (
  type: "complete" | "continue" = "continue",
  intents: ReadonlyArray<FeatureHostIntent> = [],
): FeatureThreadContinuationDecision => ({
  type: "needs-approval",
  summary: "Send the proposed review follow-up",
  decision:
    type === "complete"
      ? { type, plan: plan(9, intents) }
      : { type, plan: plan(9, intents), message: { text: followUp } },
});

const response = (
  approval: ThreadPolicyApproval,
  decision: ThreadPolicyApprovalRespondRequest["decision"] = "approve",
  commandId = `${approval.scope.threadId}:respond`,
): ThreadPolicyApprovalRespondRequest => ({
  scope: approval.scope,
  proposalId: approval.id,
  digest: approval.digest,
  commandId: CommandId.make(commandId),
  decision,
});

const respond = Effect.fn("ContinuationApproval.test.respond")(function* (
  request: ThreadPolicyApprovalRespondRequest,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return yield* orchestrator.respondThreadPolicyApproval(request, scopes, principal);
});

const listApprovals = Effect.fn("ContinuationApproval.test.list")(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return yield* orchestrator.listThreadPolicyApprovals({ scope: identity(threadId).scope }, scopes);
});

/** Ends the thread's active run the way its provider would, without starting one. */
const settle = Effect.fn("ContinuationApproval.test.settle")(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const projection = yield* orchestrator.getThreadProjection(threadId);
  const run = projection.runs.at(-1)!;
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      ...projection.turnItems
        .filter((item) => item.runId === run.id && item.type === "user_message")
        .map((item) => ({
          type: "turn-item.updated" as const,
          id: EventId.make(`settle:${item.id}`),
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: { ...item, status: "completed" as const, completedAt: now, updatedAt: now },
        })),
      ...projection.attempts
        .filter((attempt) => attempt.runId === run.id)
        .map((attempt) => ({
          type: "run-attempt.updated" as const,
          id: EventId.make(`settle:${attempt.id}`),
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: { ...attempt, status: "completed" as const, completedAt: now },
        })),
      ...projection.nodes
        .filter((node) => node.runId === run.id && node.kind !== "subagent")
        .map((node) => ({
          type: "node.updated" as const,
          id: EventId.make(`settle:${node.id}`),
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: { ...node, status: "completed" as const, completedAt: now },
        })),
      {
        type: "run.updated",
        id: EventId.make(`settle:${run.id}`),
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "completed", startedAt: run.startedAt ?? now, completedAt: now },
      },
    ],
  });
  return run.id;
});

/** A wake waiting in the queue behind the thread's first run. */
const queueWake = Effect.fn("ContinuationApproval.test.queueWake")(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const { runs } = yield* orchestrator.getThreadProjection(threadId);
  const now = yield* DateTime.now;
  const run = {
    ...runs[0]!,
    id: RunId.make("queued-wake"),
    ordinal: 2,
    userMessageId: MessageId.make("queued-wake"),
    rootNodeId: null,
    activeAttemptId: null,
    status: "queued" as const,
    queuePosition: 1,
    requestedAt: now,
    startedAt: null,
    completedAt: null,
  };
  const event: OrchestrationV2DomainEvent = {
    type: "run.created",
    id: EventId.make("queued-wake"),
    threadId,
    runId: run.id,
    occurredAt: now,
    payload: run,
  };
  yield* sink.write({ events: [event] });
  return run;
});

const claimFor = Effect.fn("ContinuationApproval.test.claim")(function* (
  threadId: ThreadId,
  runId: RunId,
) {
  const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
  const record = yield* store.findByRun(threadId, runId);
  const claim = yield* store.claim({
    observationId: record!.observation.observationId,
    workerId: "fixture",
  });
  return claim!;
});

const stage = Effect.fn("ContinuationApproval.test.stage")(function* (
  id: string,
  decide: () => FeatureThreadContinuationDecision = propose,
  olderWake?: true,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  let decisions = 0;
  let routed = 0;
  const registration = yield* activate(
    () => {
      routed += 1;
      return { type: "augment", plan: plan(0, []) };
    },
    () => {
      decisions += 1;
      return decide();
    },
    14,
  );
  yield* createProject();
  const command = create(id);
  yield* orchestrator.dispatch(command);
  const { threadId } = command;
  if (olderWake) {
    // The user's next message runs ahead of a wake that a pull request watch queued first.
    yield* settle(threadId);
    const wake = yield* queueWake(threadId);
    yield* orchestrator.dispatch({
      ...send(threadId, `${id}:next`, "Keep going"),
      dispatchMode: { type: "start_immediately" },
    });
    // Held after that message released the queue, so the end of its turn does not start the wake.
    yield* sink.write({
      events: [
        {
          type: "run.updated",
          id: EventId.make("held-wake"),
          threadId,
          runId: wake.id,
          occurredAt: wake.requestedAt,
          payload: { ...wake, queueHeld: true },
        },
      ],
    });
  }
  const claim = yield* claimFor(threadId, yield* settle(threadId));
  return { threadId, claim, registration, decisions: () => decisions, routed: () => routed };
});

const handOff = Effect.fn("ContinuationApproval.test.handOff")(function* (
  staged: Effect.Success<ReturnType<typeof stage>>,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.processThreadContinuation(staged.claim);
  const approvals = yield* listApprovals(staged.threadId);
  assert.deepEqual(
    approvals.map((approval) => approval.status),
    ["pending"],
  );
  return approvals[0]!;
});

/** An unanswered or refused proposal leaves the source thread exactly as its run left it. */
const assertInert = Effect.fn("ContinuationApproval.test.assertInert")(function* (
  threadId: ThreadId,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const domains = yield* DomainStore.DomainStore;
  const projection = yield* orchestrator.getThreadProjection(threadId);
  assert.lengthOf(projection.runs, 1);
  assert.isFalse(projection.messages.some((message) => message.text === followUp));
  assert.deepEqual((yield* domains.inspect(identity(threadId)))?.state, { count: 0 });
});

const writeThread = Effect.fn("ContinuationApproval.test.writeThread")(function* (
  threadId: ThreadId,
  id: string,
  change: (
    thread: OrchestrationV2ThreadProjection["thread"],
    now: DateTime.Utc,
  ) => {
    readonly type: "thread.metadata-updated" | "thread.archived" | "thread.unarchived";
    readonly payload: OrchestrationV2ThreadProjection["thread"];
  },
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const { thread } = yield* orchestrator.getThreadProjection(threadId);
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [{ id: EventId.make(id), threadId, occurredAt: now, ...change(thread, now) }],
  });
});

const archive = (threadId: ThreadId, archived: boolean, occasion = "first") =>
  writeThread(threadId, `${threadId}:archived:${archived}:${occasion}`, (thread, now) => ({
    type: archived ? "thread.archived" : "thread.unarchived",
    payload: { ...thread, archivedAt: archived ? now : null },
  }));

it.effect.each(["continue", "complete"] as const)(
  "keeps a proposed %s past its lease and a restart, then applies the captured decision once",
  (type) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-continuation-approval-" });
      const runtime = () =>
        layerRuntime("continuation-approval", undefined, undefined, path.join(root, "s.sqlite"));
      const { threadId, claim, approval } = yield* Effect.gen(function* () {
        const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
        const staged = yield* stage(`handoff-${type}`, () => propose(type));
        const approval = yield* handOff(staged);
        assert.strictEqual(approval.sourceCommandId, staged.claim.commandId);
        const record = yield* store.get(staged.claim.observation.observationId);
        assert.deepInclude(record, {
          status: "processed",
          attemptCount: 1,
          leaseExpiresAt: null,
        });
        assert.strictEqual(record?.receipt?.outcome, "approval");
        yield* TestClock.adjust("1 hour");
        assert.isEmpty(yield* store.listReady());
        assert.isFalse(yield* store.hasUnfinished);
        assert.strictEqual(staged.decisions(), 1);
        yield* assertInert(staged.threadId);
        return { ...staged, approval };
      }).pipe(Effect.provide(runtime()), Effect.scoped);

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
        const domains = yield* DomainStore.DomainStore;
        let decisions = 0;
        let routed = 0;
        yield* activate(
          () => {
            routed += 1;
            return { type: "augment", plan: plan(0, []) };
          },
          () => {
            decisions += 1;
            return propose();
          },
          14,
        );
        const sink = yield* EventSink.EventSinkV2;
        const commits = rs.spyOn(sink, "commitCommand");
        yield* Effect.addFinalizer(() => Effect.sync(() => commits.mockRestore()));
        const accepted = yield* respond(response(approval));
        assert.strictEqual(accepted.approval.status, "approved");
        const write = commits.mock.calls[0]?.[0].domainPlan?.write;
        assert.strictEqual(write?.commandId, claim.commandId);
        assert.strictEqual(write?.logicalTime, claim.observation.occurredAt);
        assert.deepEqual(yield* respond(response(approval)), accepted);
        assert.deepEqual(
          yield* orchestrator.recoverThreadPolicyApproval(response(approval), scopes, principal),
          { status: "committed", ...accepted },
        );
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const next = projection.runs.at(-1)!;
        assert.lengthOf(projection.runs, type === "continue" ? 2 : 1);
        assert.lengthOf(
          projection.messages.filter((message) => message.text === followUp),
          type === "continue" ? 1 : 0,
        );
        assert.deepEqual((yield* domains.inspect(identity(threadId)))?.state, { count: 9 });
        assert.deepInclude((yield* store.get(claim.observation.observationId))?.receipt, {
          outcome: type,
          commandId: claim.commandId,
          resultSequence: accepted.sequence,
          ...(type === "continue" ? { followupRunId: next.id } : {}),
        });
        assert.deepEqual([decisions, routed], [0, 0]);
        if (type === "complete") return;

        // The fixture allows two continuations, so the chain's third proposal must be refused.
        const second = yield* claimFor(threadId, yield* settle(threadId));
        assert.deepInclude(second.observation.lineage, {
          depth: 1,
          originRunId: claim.observation.runId,
        });
        yield* orchestrator.processThreadContinuation(second);
        const pending = (yield* listApprovals(threadId)).find(
          (entry) => entry.status === "pending",
        )!;
        yield* respond(response(pending, "approve", "approve-second"));
        const last = yield* claimFor(threadId, yield* settle(threadId));
        assert.strictEqual(last.observation.lineage.depth, 2);
        const refused = yield* orchestrator.processThreadContinuation(last).pipe(Effect.flip);
        assert.strictEqual(refused.reason, "invalid-decision");
        assert.lengthOf(yield* listApprovals(threadId), 2);
      }).pipe(Effect.provide(runtime()), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.each(["approval", "continue"] as const)(
  "rolls back every write when recording the %s receipt fails",
  (outcome) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
      const sql = yield* SqlClient.SqlClient;
      const staged = yield* stage(`rollback-${outcome}`);
      const { threadId, claim } = staged;
      const reject = sql`CREATE TRIGGER reject_receipt BEFORE UPDATE OF receipt_json
        ON plugin_thread_policy_observations
        WHEN json_extract(NEW.receipt_json, '$.outcome') IN ('approval', 'continue')
        BEGIN SELECT RAISE(ABORT, 'reject receipt'); END`;
      if (outcome === "approval") {
        yield* reject;
        assert.isTrue(
          Result.isFailure(
            yield* orchestrator.processThreadContinuation(claim).pipe(Effect.result),
          ),
        );
        assert.isEmpty(yield* listApprovals(threadId));
        assert.isTrue(yield* store.isClaimCurrent(claim));
        yield* sql`DROP TRIGGER reject_receipt`;
      }
      const approval = yield* handOff(staged);
      if (outcome === "continue") {
        yield* reject;
        assert.isTrue(Result.isFailure(yield* respond(response(approval)).pipe(Effect.result)));
        assert.deepEqual(yield* listApprovals(threadId), [approval]);
        assert.strictEqual(
          (yield* orchestrator.recoverThreadPolicyApproval(response(approval), scopes, principal))
            .status,
          "missing",
        );
        assert.strictEqual(
          (yield* store.get(claim.observation.observationId))?.receipt?.outcome,
          "approval",
        );
        yield* sql`DROP TRIGGER reject_receipt`;
      }
      yield* assertInert(threadId);
      assert.strictEqual((yield* respond(response(approval))).approval.status, "approved");
    }).pipe(Effect.provide(layerRuntime(`continuation-rollback-${outcome}`)), Effect.scoped),
);

/** Holds the first prepared plan until the test has committed a competing change. */
const pausePreparation = Effect.fn("ContinuationApproval.test.pause")(function* () {
  const service = yield* ThreadPolicyContinuation.ThreadPolicyContinuation;
  const reached = yield* Deferred.make<void>();
  const resume = yield* Deferred.make<void>();
  const prepare = service.prepare;
  const spy = rs
    .spyOn(service, "prepare")
    .mockImplementationOnce((input) =>
      prepare(input).pipe(
        Effect.tap(() =>
          Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(resume))),
        ),
      ),
    );
  yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
  return { reached: Deferred.await(reached), resume: Deferred.succeed(resume, undefined) };
});

/** Stop's own commit, without the thread lock a real response still holds. */
const commitStop = Effect.fn("ContinuationApproval.test.commitStop")(function* (
  threadId: ThreadId,
) {
  const sink = yield* EventSink.EventSinkV2;
  yield* sink.commitCommand({
    commandId: CommandId.make(`${threadId}:stop`),
    threadId,
    commandType: "thread.stop",
    acceptedAt: yield* DateTime.now,
    events: [],
    effects: [],
  });
});

it.effect.each(["stop", "lease expiry"] as const)(
  "creates no proposal when %s overtakes the decision",
  (change) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const staged = yield* stage(`handoff-race-${change}`);
      const pause = yield* pausePreparation();
      const deciding = yield* orchestrator
        .processThreadContinuation(staged.claim)
        .pipe(Effect.flip, Effect.forkScoped);
      yield* pause.reached;
      yield* change === "stop"
        ? commitStop(staged.threadId)
        : TestClock.adjust(ThreadPolicyContinuationStore.LEASE_MS);
      yield* pause.resume;
      assert.strictEqual((yield* Fiber.join(deciding)).reason, "stale-decision");
      assert.isEmpty(yield* listApprovals(staged.threadId));
      yield* assertInert(staged.threadId);
    }).pipe(Effect.provide(layerRuntime(`continuation-handoff-${change}`)), Effect.scoped),
);

it.effect.each([
  ["title", "approved"],
  ["branch", "stale"],
  ["domain", "stale"],
  ["expiry", "expired"],
  ["stop", "cancelled"],
] as const)("rechecks a prepared approval after a concurrent %s change", ([change, status]) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const domains = yield* DomainStore.DomainStore;
    const sql = yield* SqlClient.SqlClient;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const commits = rs.spyOn(sink, "commitCommand");
    yield* Effect.addFinalizer(() => Effect.sync(() => commits.mockRestore()));
    const staged = yield* stage(`resolution-${change}`);
    const { threadId } = staged;
    const approval = yield* handOff(staged);
    const proposed = commits.mock.calls.at(-1)![0].approvalProposal!.plan.write;
    const pause = yield* pausePreparation();
    const deciding = yield* respond(response(approval)).pipe(Effect.forkScoped);
    yield* pause.reached;
    if (change === "expiry") yield* TestClock.adjust("24 hours");
    else if (change === "stop") yield* commitStop(threadId);
    else if (change === "domain")
      yield* sql.withTransaction(
        domains.persist(
          {
            ...proposed,
            commandId: "external-domain-change",
            fingerprint: "external-domain-change",
            plan: { ...proposed.plan, state: { count: 5 }, events: [] },
            eventIds: [],
          },
          0,
        ),
      );
    else
      yield* writeThread(threadId, `${threadId}:change`, (thread, now) => ({
        type: "thread.metadata-updated",
        payload: {
          ...thread,
          ...(change === "title" ? { title: "Renamed" } : { branch: "other-branch" }),
          updatedAt: now,
        },
      }));
    yield* pause.resume;
    const result = yield* Fiber.join(deciding);
    assert.strictEqual(result.approval.status, status);
    assert.deepEqual(yield* respond(response(approval)), result);
    assert.strictEqual(staged.decisions(), 1);
    if (change === "domain")
      assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);
    else if (status === "approved")
      assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 2);
    else yield* assertInert(threadId);
  }).pipe(Effect.provide(layerRuntime(`continuation-resolution-${change}`)), Effect.scoped),
);

it.effect("settles competing answers on the first one committed", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const staged = yield* stage("competing-answers");
    const approval = yield* handOff(staged);
    const answers = yield* Effect.all(
      [
        respond(response(approval, "approve", "answer-a")),
        respond(response(approval, "decline", "answer-b")),
        respond(response(approval, "approve", "answer-c")),
      ],
      { concurrency: "unbounded" },
    );
    const { status } = answers[0]!.approval;
    assert.include(["approved", "declined"], status);
    assert.deepEqual(
      answers.map((answer) => answer.approval.status),
      [status, status, status],
    );
    assert.lengthOf(
      (yield* orchestrator.getThreadProjection(staged.threadId)).runs,
      status === "approved" ? 2 : 1,
    );
  }).pipe(Effect.provide(layerRuntime("continuation-competing-answers")), Effect.scoped),
);

it.effect("keeps a proposal pending through temporary blockers and applies it afterwards", () =>
  Effect.gen(function* () {
    const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
    const staged = yield* stage("temporary-blockers");
    const { threadId } = staged;
    const approval = yield* handOff(staged);
    const request = response(approval);
    const refusedWhilePending = Effect.fn("ContinuationApproval.test.refused")(function* (
      reason: string,
    ) {
      const refused = yield* respond(request).pipe(Effect.flip);
      assert.strictEqual(refused.refusal?.reason, reason);
      assert.deepEqual(yield* listApprovals(threadId), [approval]);
      yield* assertInert(threadId);
    });

    yield* archive(threadId, true);
    yield* refusedWhilePending("busy");
    yield* archive(threadId, false);

    // Archival can also land between the readiness check and the witness read.
    const services = yield* Effect.context<EventSink.EventSinkV2 | Orchestrator.OrchestratorV2>();
    const check = store.checkApproval;
    const spy = rs
      .spyOn(store, "checkApproval")
      .mockImplementationOnce((input) =>
        check(input).pipe(
          Effect.tap(() =>
            archive(threadId, true, "race").pipe(Effect.orDie, Effect.provide(services)),
          ),
        ),
      );
    yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
    yield* refusedWhilePending("busy");
    yield* archive(threadId, false, "race");

    yield* Scope.close(staged.registration, Exit.void);
    yield* refusedWhilePending("unavailable");
    const older = yield* activate(undefined, undefined, 13);
    yield* refusedWhilePending("incompatible");
    yield* Scope.close(older, Exit.void);
    yield* activate(undefined, undefined, 14);

    const aboveLimit = yield* respond(request).pipe(
      Effect.provideService(DispatchModeLimit, {
        runtimeMode: "approval-required",
        interactionMode: "default",
      }),
      Effect.flip,
    );
    assert.strictEqual(aboveLimit.code, "unavailable");
    assert.deepEqual(yield* listApprovals(threadId), [approval]);

    assert.strictEqual((yield* respond(request)).approval.status, "approved");
    assert.strictEqual(staged.decisions(), 1);
  }).pipe(Effect.provide(layerRuntime("continuation-blockers")), Effect.scoped),
);

it.effect("keeps the policy bound until its proposal is answered", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const staged = yield* stage("rebind-proposal");
    const approval = yield* handOff(staged);
    // No provider runs here, so close the start that the settled run already made obsolete.
    yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'`;
    const { policy } = yield* projections.getThread(staged.threadId);
    const rebind = projections.assertThreadPolicyRebindAllowed(staged.threadId, policy!.revision);
    const busy = yield* rebind.pipe(Effect.flip);
    assert.deepInclude(busy, { _tag: "ThreadPolicyRefusal", reason: "busy" });
    yield* respond(response(approval, "decline"));
    yield* rebind;
  }).pipe(Effect.provide(layerRuntime("continuation-rebind")), Effect.scoped),
);

it.effect.each([
  ["cancelled", "approved"],
  ["left waiting", "stale"],
] as const)("treats a proposal behind a queued run %s as %s", ([queued, status]) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const staged = yield* stage(`queued-${status}`);
    const { threadId } = staged;
    const approval = yield* handOff(staged);
    const run = yield* queueWake(threadId);
    if (queued === "cancelled")
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("cancel-wake"),
        threadId,
        runId: run.id,
      });
    assert.strictEqual((yield* respond(response(approval))).approval.status, status);
  }).pipe(Effect.provide(layerRuntime(`continuation-queued-${status}`)), Effect.scoped),
);

it.effect.each([
  ["left waiting", "approved"],
  ["removed", "approved"],
  ["started", "stale"],
  ["run to completion", "stale"],
] as const)("treats a proposal ahead of an older wake %s as %s", ([wake, status]) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const id = `older-wake-${wake.replaceAll(" ", "-")}`;
    const staged = yield* stage(id, propose, true);
    const { threadId } = staged;
    const approval = yield* handOff(staged);
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(
      runs.map((candidate) => candidate.status),
      ["completed", "queued", "completed"],
    );
    const run = runs[1]!;
    // The wake ends after the source did, although its ordinal is lower.
    yield* TestClock.adjust("1 second");
    const now = yield* DateTime.now;
    if (wake === "removed")
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("cancel-wake"),
        threadId,
        runId: run.id,
      });
    else if (wake !== "left waiting")
      yield* sink.write({
        events: [
          {
            type: "run.updated",
            id: EventId.make("wake-ran"),
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              ...run,
              queuePosition: null,
              startedAt: now,
              ...(wake === "started"
                ? { status: "running" }
                : { status: "completed", completedAt: now }),
            },
          },
        ],
      });
    assert.strictEqual((yield* respond(response(approval))).approval.status, status);
  }).pipe(
    Effect.provide(layerRuntime(`continuation-older-${wake.replaceAll(" ", "-")}`)),
    Effect.scoped,
  ),
);

it.effect.each([
  ["decline", "declined"],
  ["expiry", "expired"],
  ["stop", "cancelled"],
] as const)("resolves a proposal by %s after its plugin is gone", ([action, status]) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
    const staged = yield* stage(`missing-code-${action}`);
    const { threadId } = staged;
    const approval = yield* handOff(staged);
    yield* Scope.close(staged.registration, Exit.void);
    if (action === "decline") yield* respond(response(approval, "decline"));
    else if (action === "expiry") yield* TestClock.adjust("24 hours");
    else
      yield* orchestrator.dispatch({
        type: "thread.stop",
        threadId,
        commandId: CommandId.make("stop-proposal"),
      });
    assert.deepEqual(
      (yield* listApprovals(threadId)).map((entry) => entry.status),
      [status],
    );
    const late = yield* respond(response(approval, "approve", "late-approve"));
    assert.strictEqual(late.approval.status, status);
    assert.isEmpty(yield* store.listReady());
    yield* assertInert(threadId);
  }).pipe(Effect.provide(layerRuntime(`continuation-missing-${action}`)), Effect.scoped),
);

it.effect.each([
  ["unchanged", "approved"],
  ["finished", "stale"],
] as const)("binds a proposed child task to a child whose work is %s", ([child, status]) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* activate(
      route,
      (input) => {
        const target = input.relatedWork?.find((entry) => entry.target.key === "review")?.target;
        return target === undefined
          ? { type: "refused", reason: "invalid-request" }
          : propose("complete", [
              { type: "related-work.enqueue", target, key: "approved", text: "Review it again" },
            ]);
      },
      14,
    );
    yield* createProject();
    const { threadId, ...command } = create(`owned-child-${status}`);
    yield* orchestrator.dispatch({ ...command, threadId });
    const childId = (yield* orchestrator.getThreadProjection(threadId)).subagents[0]!
      .childThreadId!;
    const claim = yield* claimFor(threadId, yield* settle(threadId));
    yield* orchestrator.processThreadContinuation(claim);
    const approval = (yield* listApprovals(threadId))[0]!;
    const before = (yield* orchestrator.getThreadProjection(childId)).runs.length;
    if (child === "finished") yield* settle(childId);
    assert.strictEqual((yield* respond(response(approval))).approval.status, status);
    const created = (yield* orchestrator.getThreadProjection(childId)).runs.slice(before);
    assert.deepEqual(
      created.map((run) => run.policyWork?.commandId),
      status === "approved" ? [claim.commandId] : [],
    );
  }).pipe(Effect.provide(layerRuntime(`continuation-child-${status}`)), Effect.scoped),
);

it.effect("refuses a format 13 plugin that asks for continuation approval", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* activate(
      () => ({ type: "augment", plan: plan(0, []) }),
      () => propose(),
      13,
    );
    yield* createProject();
    const command = create("format-13");
    yield* orchestrator.dispatch(command);
    const claim = yield* claimFor(command.threadId, yield* settle(command.threadId));
    const refused = yield* orchestrator.processThreadContinuation(claim).pipe(Effect.flip);
    assert.strictEqual(refused.reason, "invalid-decision");
    assert.isEmpty(yield* listApprovals(command.threadId));
    yield* assertInert(command.threadId);
  }).pipe(Effect.provide(layerRuntime("continuation-format-13")), Effect.scoped),
);
