import { expect, it } from "effect-rstest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { CommandId, EventId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FeatureThreadKindImplementation } from "@t3tools/plugin-api/feature-thread-policy";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import {
  activate,
  create,
  createProject,
  identity,
  layerRuntime,
  plan,
} from "../../testkit/ThreadPolicyChildWorkFixture.ts";
import * as DomainStore from "../plugins/DomainStore.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Store from "../plugins/ThreadPolicyContinuationStore.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";

const route = () => ({ type: "augment" as const, plan: plan(1, []) });
const followup = {
  type: "continue",
  plan: plan(2, []),
  message: { text: "Review again" },
} as const;
type Decide = NonNullable<FeatureThreadKindImplementation["continuation"]>;

const settle = Effect.fn("ThreadContinuation.test.settle")(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const store = yield* Store.ThreadPolicyContinuationStore;
  const run = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      {
        id: EventId.make(run.id + ":settled"),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "completed", startedAt: now, completedAt: now },
      },
    ],
  });
  const record = yield* store.findByRun(threadId, run.id);
  const claim = yield* store.claim({
    observationId: record!.observation.observationId,
    workerId: "continuation-test",
  });
  expect(claim).not.toBeNull();
  return claim!;
});

const start = Effect.fn("ThreadContinuation.test.start")(function* (
  decide: Decide,
  maxContinuations = 2,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const scope = yield* activate(route, decide, 29, maxContinuations);
  yield* createProject();
  const command = create("continuation");
  yield* orchestrator.dispatch(command);
  return { scope, threadId: command.threadId, claim: yield* settle(command.threadId) };
});

it.effect.each(["capture", "decision", "proposal", "approval"] as const)(
  "does not regain a continuation after the limit tightens at %s and rises again",
  (stage) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* Store.ThreadPolicyContinuationStore;
      let finish = false;
      const decide: Decide = ({ observation }) => {
        if (finish)
          return stage === "decision"
            ? { type: "refused", reason: "unsupported" }
            : { type: "complete", plan: plan(3, []) };
        return (stage === "approval" || stage === "proposal") && observation.lineage.depth === 0
          ? { type: "needs-approval", summary: "Review again", decision: followup }
          : followup;
      };
      const { scope, threadId, claim } = yield* start(decide);
      let activation = scope;
      const replace = Effect.fn("ThreadContinuation.test.replace")(function* (limit: number) {
        yield* Scope.close(activation, Exit.void);
        activation = yield* activate(route, decide, 29, limit);
      });
      if (stage === "decision" || stage === "proposal") yield* replace(1);
      yield* orchestrator.processThreadContinuation(claim);
      if (stage === "approval" || stage === "proposal") {
        const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
        const scope = identity(threadId).scope;
        const [proposal] = yield* orchestrator.listThreadPolicyApprovals({ scope }, scopes);
        yield* replace(stage === "approval" ? 1 : 4);
        const response = yield* orchestrator.respondThreadPolicyApproval(
          {
            scope,
            proposalId: proposal!.id,
            digest: proposal!.digest,
            decision: "approve",
            commandId: CommandId.make("approve-followup"),
          },
          scopes,
          "operator",
        );
        expect(response.approval.status).toBe("approved");
      }
      yield* replace(stage === "capture" ? 1 : 4);
      const next = yield* settle(threadId);
      if (stage === "capture") yield* replace(4);
      expect((yield* store.get(claim.observation.observationId))?.observation).toEqual(
        claim.observation,
      );
      const result = yield* orchestrator.processThreadContinuation(next).pipe(Effect.result);
      expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "invalid-decision" } });
      expect(next.observation.lineage).toMatchObject({
        depth: 1,
        maxContinuations: 1,
        originRunId: claim.observation.runId,
      });
      finish = true;
      yield* orchestrator.processThreadContinuation(next);
      expect((yield* store.get(next.observation.observationId))?.receipt?.outcome).toBe(
        stage === "decision" ? "refused" : "complete",
      );
      expect((yield* orchestrator.getThreadProjection(threadId)).runs).toHaveLength(2);
    }).pipe(Effect.provide(layerRuntime("continuation-limit-" + stage)), Effect.scoped),
);

it.effect("preserves depth when a limit falls below the number of accepted follow-ups", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    let finish = false;
    const decide: Decide = () => (finish ? { type: "complete", plan: plan(4, []) } : followup);
    const { scope, threadId, claim } = yield* start(decide, 3);
    yield* orchestrator.processThreadContinuation(claim);
    yield* orchestrator.processThreadContinuation(yield* settle(threadId));
    yield* Scope.close(scope, Exit.void);
    const lower = yield* activate(route, decide, 29, 1);
    const last = yield* settle(threadId);
    yield* Scope.close(lower, Exit.void);
    yield* activate(route, decide, 29, 4);
    expect(last.observation.lineage).toMatchObject({ depth: 2, maxContinuations: 2 });
    expect((yield* orchestrator.processThreadContinuation(last).pipe(Effect.flip)).reason).toBe(
      "invalid-decision",
    );
    finish = true;
    yield* orchestrator.processThreadContinuation(last);
    expect((yield* orchestrator.getThreadProjection(threadId)).runs).toHaveLength(3);
  }).pipe(Effect.provide(layerRuntime("continuation-exhausted")), Effect.scoped),
);

it.effect("rolls the domain, command, run and send back if the observation receipt fails", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const store = yield* Store.ThreadPolicyContinuationStore;
    const domains = yield* DomainStore.DomainStore;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const { threadId, claim } = yield* start(() => followup);
    const previous = yield* domains.inspect(identity(threadId));
    yield* sql`CREATE TRIGGER reject_receipt BEFORE UPDATE OF receipt_json
      ON plugin_thread_policy_observations WHEN NEW.status = 'processed'
      BEGIN SELECT RAISE(ABORT, 'receipt write failure'); END`;
    yield* orchestrator.processThreadContinuation(claim).pipe(Effect.flip);
    expect(yield* domains.inspect(identity(threadId))).toEqual(previous);
    expect(yield* receipts.getByCommandId(claim.commandId)).toEqual(Option.none());
    expect(yield* outbox.listByCommandId(claim.commandId)).toEqual([]);
    expect((yield* orchestrator.getThreadProjection(threadId)).runs).toHaveLength(1);
    expect(yield* store.isClaimCurrent(claim)).toBe(true);
    yield* sql`DROP TRIGGER reject_receipt`;
    yield* orchestrator.processThreadContinuation(claim);
    yield* orchestrator.processThreadContinuation(claim).pipe(Effect.flip);
    expect((yield* domains.inspect(identity(threadId)))?.state).toEqual({ count: 2 });
    expect(yield* outbox.listByCommandId(claim.commandId)).toHaveLength(1);
  }).pipe(Effect.provide(layerRuntime("continuation-rollback")), Effect.scoped),
);

it.effect.each(["stop", "activation", "domain", "archive", "binding", "lease"] as const)(
  "rejects a decision prepared before a change to %s",
  (change) =>
    Effect.gen(function* () {
      const prepared = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sql = yield* SqlClient.SqlClient;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const { scope, threadId, claim } = yield* start(() =>
          change === "domain" ? { type: "refused", reason: "unsupported" } : followup,
        );
        const decision = yield* orchestrator
          .processThreadContinuation(claim)
          .pipe(Effect.result, Effect.forkScoped);
        yield* Deferred.await(prepared);
        switch (change) {
          case "stop":
            yield* orchestrator.dispatch({
              type: "thread.stop",
              threadId,
              commandId: CommandId.make("stop"),
            });
            break;
          case "activation":
            yield* Scope.close(scope, Exit.void);
            break;
          case "domain":
            yield* sql`UPDATE plugin_domain_aggregates
            SET snapshot_json = json_set(snapshot_json, '$.revision', revision + 1), revision = revision + 1
            WHERE thread_id = ${threadId}`;
            break;
          case "archive":
            yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = '2026-12-01T00:00:00.000Z' WHERE thread_id = ${threadId}`;
            break;
          case "binding":
            yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.policy.revision', 2) WHERE thread_id = ${threadId}`;
            break;
          case "lease":
            yield* TestClock.adjust(Store.LEASE_MS);
            expect(
              yield* (yield* Store.ThreadPolicyContinuationStore).claim({
                observationId: claim.observation.observationId,
                workerId: "next-worker",
              }),
            ).toMatchObject({ attempt: 2 });
            break;
        }
        yield* Deferred.succeed(resume, undefined);
        expect(yield* Fiber.join(decision)).toMatchObject({
          _tag: "Failure",
          failure: { reason: change === "activation" ? "unavailable" : "stale-decision" },
        });
        expect(yield* receipts.getByCommandId(claim.commandId)).toEqual(Option.none());
        expect(yield* outbox.listByCommandId(claim.commandId)).toEqual([]);
        expect((yield* orchestrator.getThreadProjection(threadId)).runs).toHaveLength(1);
      }).pipe(
        Effect.provide(
          layerRuntime("continuation-" + change, undefined, undefined, undefined, {
            afterContinuation: Deferred.succeed(prepared, undefined).pipe(
              Effect.andThen(Deferred.await(resume)),
            ),
          }),
        ),
        Effect.scoped,
      );
    }),
);
