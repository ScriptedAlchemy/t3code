import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, EventId, RunAttemptId, type OrchestrationV2Command } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { makeControlledProvider } from "./testkit/ControlledProvider.ts";
import {
  activate,
  awaitRunStatus,
  layerRuntime,
  providerInstanceId,
  routeInitial,
  seed,
  seedActivePolicyExecution,
  send,
} from "./testkit/ThreadPolicyChildWorkFixture.ts";

const stopEffect = Effect.fn("PolicyWorkStop.test.stopEffect")(function* (commandId: CommandId) {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const effect = (yield* outbox.listByCommandId(commandId)).find(
    (entry) => entry.request.type === "delegated-tasks.stop",
  );
  if (effect?.request.type !== "delegated-tasks.stop" || effect.request.scope === undefined)
    return yield* Effect.die("Stop must commit its delegated cleanup scope.");
  return { ...effect, request: effect.request, scope: effect.request.scope };
});

it.effect(
  "Stop cancels only captured unstarted and queued policy runs after policy unloading",
  () =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider(providerInstanceId);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const owner = yield* activate(routeInitial, undefined, 12);
        const fs = yield* FileSystem.FileSystem;
        const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "t3-policy-stop-" });
        const active = yield* seed("policy-stop-unstarted", workspace);
        yield* orchestrator.dispatch(send(active.parentId, "policy-stop:enqueue", "enqueue"));
        const user = send(active.childId, "policy-stop:user", "Keep this independent user request");
        yield* orchestrator.dispatch(user);
        const before = yield* orchestrator.getThreadProjection(active.childId);
        const original = before.runs.find((run) => run.policyWork?.origin === "create")!;
        const queued = before.runs.find((run) => run.policyWork?.key === "follow-up")!;
        const userRun = before.runs.find((run) => run.userMessageId === user.messageId)!;
        assert.strictEqual(original.status, "starting");
        assert.strictEqual(queued.status, "queued");
        yield* Scope.close(owner, Exit.void);
        const command = {
          type: "thread.stop",
          commandId: CommandId.make("policy-stop:unstarted-stop"),
          threadId: active.parentId,
        } as const;
        yield* orchestrator.dispatch(command);
        const captured = yield* stopEffect(command.commandId);
        assert.sameMembers(
          captured.scope.policyWork.map((target) => target.runId),
          [original.id, queued.id],
        );
        assert.isFalse(captured.scope.policyWork.some((target) => target.runId === userRun.id));
        yield* worker.drain();
        const after = yield* orchestrator.getThreadProjection(active.childId);
        assert.strictEqual(after.runs.find((run) => run.id === original.id)?.status, "interrupted");
        assert.strictEqual(after.runs.find((run) => run.id === queued.id)?.status, "cancelled");
        const retained = after.runs.find((run) => run.id === userRun.id)!;
        assert.notStrictEqual(retained.status, "cancelled");
        assert.notStrictEqual(retained.status, "interrupted");
        assert.notStrictEqual(retained.queueHeld, true);
        assert.isEmpty(yield* Ref.get(provider.exactCalls));
        assert.isEmpty(yield* Ref.get(provider.genericCalls));
        assert.strictEqual((yield* stopEffect(command.commandId)).status, "succeeded");
        assert.isTrue((yield* orchestrator.dispatch(command)).replayed);
        yield* worker.drain();
        assert.deepEqual((yield* stopEffect(command.commandId)).scope, captured.scope);
      }).pipe(Effect.provide(layerRuntime("policy-stop-unstarted", undefined, provider.layer)));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.each(["thread.stop", "run.interrupt"] as const)(
  "%s stops the captured native attempt without its policy and preserves queued user work",
  (kind) =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider(providerInstanceId);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const active = yield* seedActivePolicyExecution(
          "policy-stop-active",
          provider,
          undefined,
          "initial",
        );
        const user = send(active.childId, "policy-stop:active-user", "Keep the next user turn");
        yield* orchestrator.dispatch(user);
        const before = yield* orchestrator.getThreadProjection(active.childId);
        const userRun = before.runs.find((run) => run.userMessageId === user.messageId)!;
        yield* Scope.close(active.scope, Exit.void);
        const command: OrchestrationV2Command =
          kind === "thread.stop"
            ? {
                type: "thread.stop",
                commandId: CommandId.make("policy-stop:active-stop"),
                threadId: active.parentId,
              }
            : {
                type: "run.interrupt",
                commandId: CommandId.make("policy-stop:active-stop"),
                threadId: active.parentId,
                runId: active.parentRunId,
                holdQueue: true,
              };
        yield* orchestrator.dispatch(command);
        const captured = yield* stopEffect(command.commandId);
        assert.strictEqual(captured.scope.policyWork.length, 1);
        assert.strictEqual(captured.scope.policyWork[0]?.attemptId, active.attempt.id);
        assert.strictEqual(captured.scope.policyWork[0]?.providerTurnId, active.providerTurn.id);
        yield* worker.drain();
        yield* awaitRunStatus(active.childId, active.run.id, "interrupted", 0);
        const calls = yield* Ref.get(provider.exactCalls);
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0]?.runId, active.run.id);
        assert.strictEqual(calls[0]?.attemptId, active.attempt.id);
        assert.strictEqual(calls[0]?.providerTurnId, active.providerTurn.id);
        assert.isFalse(
          (yield* Ref.get(provider.genericCalls)).some(
            (call) => call.providerThread.id === active.run.providerThreadId,
          ),
        );
        const after = yield* orchestrator.getThreadProjection(active.childId);
        const retained = after.runs.find((run) => run.id === userRun.id)!;
        assert.notStrictEqual(retained.status, "interrupted");
        assert.notStrictEqual(retained.status, "cancelled");
        assert.notStrictEqual(retained.queueHeld, true);
        assert.strictEqual((yield* stopEffect(command.commandId)).status, "succeeded");
        yield* orchestrator.dispatch(command);
        yield* worker.drain();
        assert.strictEqual((yield* Ref.get(provider.exactCalls)).length, 1);
      }).pipe(Effect.provide(layerRuntime(`policy-stop-${kind}`, undefined, provider.layer)));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "Stop records unavailable exact control once and never broadly interrupts the child",
  () =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider(providerInstanceId, { supportsExact: false });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const active = yield* seedActivePolicyExecution(
          "policy-stop-unsupported",
          provider,
          undefined,
          "initial",
        );
        yield* orchestrator.dispatch(
          send(active.childId, "policy-stop:unsupported-user", "Keep user work"),
        );
        const command = {
          type: "thread.stop",
          commandId: CommandId.make("policy-stop:unsupported"),
          threadId: active.parentId,
        } as const;
        yield* orchestrator.dispatch(command);
        yield* worker.drain();
        assert.strictEqual((yield* stopEffect(command.commandId)).status, "succeeded");
        const child = yield* orchestrator.getThreadProjection(active.childId);
        assert.strictEqual(child.runs.find((run) => run.id === active.run.id)?.status, "running");
        assert.strictEqual(
          child.turnItems.filter(
            (item) => item.type === "system_notice" && item.title === "Precise stop unavailable",
          ).length,
          1,
        );
        assert.isEmpty(yield* Ref.get(provider.exactCalls));
        assert.isFalse(
          (yield* Ref.get(provider.genericCalls)).some(
            (call) => call.providerThread.id === active.run.providerThreadId,
          ),
        );
        yield* orchestrator.dispatch(command);
        yield* worker.drain();
        assert.strictEqual(
          (yield* orchestrator.getThreadProjection(active.childId)).turnItems.filter(
            (item) => item.type === "system_notice" && item.title === "Precise stop unavailable",
          ).length,
          1,
        );
      }).pipe(Effect.provide(layerRuntime("policy-stop-unsupported", undefined, provider.layer)));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "Stop retains its captured attempt while native acknowledgement is delayed beyond the retry budget",
  () =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const provider = yield* makeControlledProvider(providerInstanceId, {
        beforeStart: (input) =>
          input.threadId === "policy-stop-delayed"
            ? Effect.void
            : Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(resume))),
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const owner = yield* activate(routeInitial, undefined, 12);
        const fs = yield* FileSystem.FileSystem;
        const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "t3-policy-stop-" });
        const active = yield* seed("policy-stop-delayed", workspace);
        const starting = yield* worker.drain().pipe(Effect.forkScoped);
        yield* Deferred.await(reached);
        const before = yield* orchestrator.getThreadProjection(active.childId);
        const run = before.runs.find((entry) => entry.policyWork?.origin === "create")!;
        assert.strictEqual(run.status, "running");
        assert.isEmpty(before.providerTurns);
        const command = {
          type: "thread.stop",
          commandId: CommandId.make("policy-stop:delayed"),
          threadId: active.parentId,
        } as const;
        yield* orchestrator.dispatch(command);
        const captured = yield* stopEffect(command.commandId);
        assert.strictEqual(captured.scope.policyWork[0]?.attemptId, run.activeAttemptId);
        assert.isNull(captured.scope.policyWork[0]?.providerTurnId);
        yield* Scope.close(owner, Exit.void);
        // Move only this durable obligation's availability; no sleeps or production clock shortcuts.
        const due = DateTime.formatIso(yield* DateTime.now);
        for (let retry = 0; retry < 6; retry++) {
          yield* sql`UPDATE orchestration_v2_effect_outbox SET available_at = ${due} WHERE effect_id = ${captured.id}`;
          assert.isAbove(yield* worker.drain(), 0);
          const waiting = yield* stopEffect(command.commandId);
          assert.strictEqual(waiting.status, "pending");
          assert.strictEqual(waiting.attemptCount, 0);
          assert.deepEqual(waiting.scope, captured.scope);
        }
        yield* Deferred.succeed(resume, undefined);
        yield* Fiber.join(starting);
        const turn = yield* sink
          .stream({
            threadId: active.childId,
            afterSequence: 0,
            eventType: "provider-turn.updated",
          })
          .pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "provider-turn.updated" &&
                event.payload.runAttemptId === run.activeAttemptId &&
                event.payload.status === "running",
            ),
            Stream.runHead,
          );
        assert.isTrue(Option.isSome(turn));
        yield* sql`UPDATE orchestration_v2_effect_outbox SET available_at = ${due} WHERE effect_id = ${captured.id}`;
        yield* worker.drain();
        yield* awaitRunStatus(active.childId, run.id, "interrupted", 0);
        const calls = yield* Ref.get(provider.exactCalls);
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0]?.attemptId, run.activeAttemptId);
        assert.strictEqual((yield* stopEffect(command.commandId)).status, "succeeded");
      }).pipe(Effect.provide(layerRuntime("policy-stop-delayed", undefined, provider.layer)));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("Stop never retargets a replacement attempt after its scope was accepted", () =>
  Effect.gen(function* () {
    const provider = yield* makeControlledProvider(providerInstanceId);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const active = yield* seedActivePolicyExecution(
        "policy-stop-replaced",
        provider,
        undefined,
        "initial",
      );
      const command = {
        type: "thread.stop",
        commandId: CommandId.make("policy-stop:replaced"),
        threadId: active.parentId,
      } as const;
      yield* orchestrator.dispatch(command);
      const captured = yield* stopEffect(command.commandId);
      const attemptId = RunAttemptId.make("policy-stop:replacement-attempt");
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("policy-stop:old-attempt"),
            type: "run-attempt.updated",
            threadId: active.childId,
            runId: active.run.id,
            occurredAt: now,
            payload: { ...active.attempt, status: "superseded", completedAt: now },
          },
          {
            id: EventId.make("policy-stop:new-attempt"),
            type: "run-attempt.created",
            threadId: active.childId,
            runId: active.run.id,
            occurredAt: now,
            payload: {
              ...active.attempt,
              id: attemptId,
              attemptOrdinal: active.attempt.attemptOrdinal + 1,
              reason: "steering_restart",
              status: "running",
              startedAt: now,
            },
          },
          {
            id: EventId.make("policy-stop:new-owner"),
            type: "run.updated",
            threadId: active.childId,
            runId: active.run.id,
            occurredAt: now,
            payload: { ...active.run, activeAttemptId: attemptId },
          },
        ],
      });
      yield* worker.drain();
      const child = yield* orchestrator.getThreadProjection(active.childId);
      assert.strictEqual(
        child.runs.find((run) => run.id === active.run.id)?.activeAttemptId,
        attemptId,
      );
      assert.strictEqual(child.runs.find((run) => run.id === active.run.id)?.status, "running");
      assert.isEmpty(yield* Ref.get(provider.exactCalls));
      assert.isFalse(
        (yield* Ref.get(provider.genericCalls)).some(
          (call) => call.providerThread.id === active.run.providerThreadId,
        ),
      );
      assert.strictEqual((yield* stopEffect(command.commandId)).status, "succeeded");
      assert.deepEqual((yield* stopEffect(command.commandId)).scope, captured.scope);
    }).pipe(Effect.provide(layerRuntime("policy-stop-replaced", undefined, provider.layer)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
