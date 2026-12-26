import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FeatureHostIntent } from "@t3tools/plugin-api/feature-domain";
import type { FeatureThreadKindImplementation } from "@t3tools/plugin-api/feature-thread-policy";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as DomainStore from "../plugins/DomainStore.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadPolicyContinuationStore from "../plugins/ThreadPolicyContinuationStore.ts";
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
  route,
  send,
} from "../../testkit/ThreadPolicyChildWorkFixture.ts";

// Active interruption of a promoted policy-owned execution. Queue-time enqueue and cancel belong
// to the related-work suite; these cases start from a started, policy-stamped attempt.

type Provider = Effect.Success<ReturnType<typeof makeControlledProvider>>;

const steer = (threadId: ThreadId, id: string, text: string, targetRunId: RunId) => ({
  ...send(threadId, id, text),
  dispatchMode: { type: "steer_active" as const, targetRunId },
});

const withProvider = <E>(
  name: string,
  options: Parameters<typeof makeControlledProvider>[1],
  test: (
    provider: Provider,
    steers: Ref.Ref<ReadonlyArray<ProviderAdapter.ProviderAdapterSteerInput>>,
  ) => Effect.Effect<
    void,
    E,
    Layer.Success<ReturnType<typeof layerRuntime>> | FileSystem.FileSystem | Scope.Scope
  >,
) =>
  Effect.gen(function* () {
    const steers = yield* Ref.make<ReadonlyArray<ProviderAdapter.ProviderAdapterSteerInput>>([]);
    const provider = yield* makeControlledProvider(providerInstanceId, {
      ...options,
      onSteer: (input) => Ref.update(steers, (calls) => [...calls, input]),
    });
    yield* test(provider, steers).pipe(
      Effect.provide(layerRuntime(name, undefined, provider.layer)),
    );
  });

/** Creates an owned child, promotes a policy follow-up behind its initial run, and returns the live attempt. */
const seedActivePolicyExecution = Effect.fn("ThreadPolicyActiveInterrupt.seed")(function* (
  id: string,
  provider: Provider,
  continuation?: NonNullable<FeatureThreadKindImplementation["continuation"]>,
  routing?: NonNullable<FeatureThreadKindImplementation["routing"]>,
  format?: Parameters<typeof activate>[2],
) {
  const fs = yield* FileSystem.FileSystem;
  const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-policy-interrupt-" });
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const sink = yield* EventSink.EventSinkV2;
  const plugin = yield* activate(routing, continuation, format);
  yield* createProject(workspaceRoot);
  const command = create(id);
  yield* orchestrator.dispatch(command);
  const parent = yield* orchestrator.getThreadProjection(command.threadId);
  const task = parent.subagents[0]!;
  const parentRunId = task.runId!;
  const childId = task.childThreadId!;
  assert.isNotNull(task.childThreadId);
  const original = (yield* orchestrator.getThreadProjection(childId)).runs[0]!;
  yield* worker.drain();
  yield* awaitProviderTurn(childId, original.id);
  yield* orchestrator.dispatch(send(command.threadId, `${id}:enqueue`, "enqueue"));
  const queued = yield* orchestrator.getThreadProjection(childId);
  const execution = queued.runs.find((run) => run.policyWork?.key === "follow-up")!;
  const afterSequence = yield* sink.latestSequence({ threadId: childId });
  yield* provider.finish(original.id, "completed");
  yield* awaitRunStatus(childId, original.id, "completed", afterSequence);
  yield* worker.drain();
  yield* awaitRunStatus(childId, execution.id, "starting", afterSequence);
  yield* worker.drain();
  yield* awaitRunStatus(childId, execution.id, "running", afterSequence);
  yield* awaitProviderTurn(childId, execution.id);
  const active = yield* orchestrator.getThreadProjection(childId);
  const run = active.runs.find((entry) => entry.id === execution.id)!;
  const attempt = active.attempts.find((entry) => entry.id === run.activeAttemptId)!;
  const providerTurns = active.providerTurns.filter(
    (turn) => turn.runAttemptId === attempt.id && turn.status === "running",
  );
  assert.lengthOf(providerTurns, 1);
  return {
    plugin,
    parentId: command.threadId,
    parentRunId,
    childId,
    run,
    attempt,
    providerTurn: providerTurns[0]!,
  };
});

const policyNotices = (projection: {
  readonly turnItems: ReadonlyArray<{ readonly type: string; readonly policyInterrupt?: unknown }>;
}) =>
  projection.turnItems.flatMap((item) =>
    item.type === "system_notice" && item.policyInterrupt !== undefined
      ? [item.policyInterrupt as { readonly attemptId: string }]
      : [],
  );

const exactEffects = (outbox: EffectOutbox.EffectOutboxV2Shape, commandId: CommandId) =>
  outbox
    .listByCommandId(commandId)
    .pipe(
      Effect.map((effects) =>
        effects.filter((effect) => effect.request.type === "provider-turn.interrupt-exact"),
      ),
    );

it.effect(
  "interrupts the exact promoted policy attempt after atomic commit and preserves user work",
  () =>
    withProvider("child-work-interrupt", {}, (provider) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const domains = yield* DomainStore.DomainStore;
        const sink = yield* EventSink.EventSinkV2;
        const active = yield* seedActivePolicyExecution("child-work-interrupt", provider);
        const user = send(active.childId, "child-work:interrupt-user", "Keep the next request");
        yield* orchestrator.dispatch(user);
        const before = yield* orchestrator.getThreadProjection(active.childId);
        const userRun = before.runs.find((run) => run.userMessageId === user.messageId)!;
        const command = send(active.parentId, "child-work:interrupt", "interrupt");
        const committed = yield* orchestrator.dispatch(command);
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
        const notices = policyNotices(accepted);
        assert.lengthOf(notices, 1);
        assert.strictEqual(notices[0]?.attemptId, active.attempt.id);
        // Nothing reaches the provider until the effect worker drains the persisted obligation.
        assert.isEmpty(yield* Ref.get(provider.exactCalls));
        assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count: 3 });
        const observations = yield* domains.readCommitted(identity(active.parentId));
        assert.strictEqual(observations.at(-1)?.coreSequence, committed.sequence);
        const replay = yield* orchestrator.dispatch(command);
        assert.isTrue(replay.replayed);
        assert.strictEqual(replay.sequence, committed.sequence);
        const afterSequence = yield* sink.latestSequence({ threadId: active.childId });
        yield* worker.drain();
        yield* awaitRunStatus(active.childId, active.run.id, "interrupted", afterSequence);
        const calls = yield* Ref.get(provider.exactCalls);
        assert.lengthOf(calls, 1);
        assert.strictEqual(calls[0]?.runId, active.run.id);
        assert.strictEqual(calls[0]?.attemptId, active.attempt.id);
        assert.strictEqual(calls[0]?.providerTurnId, active.providerTurn.id);
        assert.strictEqual(calls[0]?.nativeTurnId, active.providerTurn.nativeTurnRef?.nativeId);
        assert.isEmpty(yield* Ref.get(provider.genericCalls));
        yield* orchestrator.dispatch(command);
        yield* worker.drain();
        assert.lengthOf(yield* Ref.get(provider.exactCalls), 1);
        const after = yield* orchestrator.getThreadProjection(active.childId);
        assert.lengthOf(policyNotices(after), 1);
        assert.strictEqual(
          after.attempts.find((attempt) => attempt.id === active.attempt.id)?.status,
          "interrupted",
        );
        const retained = after.runs.find((run) => run.id === userRun.id);
        assert.strictEqual(retained?.userMessageId, user.messageId);
        assert.include(["queued", "starting", "running"], retained?.status);
        assert.notStrictEqual(retained?.queueHeld, true);
        assert.strictEqual(
          after.messages.find((message) => message.id === user.messageId)?.text,
          user.text,
        );
        assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count: 3 });
      }),
    ).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a user steer into a policy attempt makes a later exact interrupt refused", () =>
  withProvider("child-work-steered", {}, (provider, steers) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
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
      assert.strictEqual(steeredRun.status, "running");
      assert.strictEqual(steeredRun.activeAttemptId, active.attempt.id);
      // A user steer adopts the execution, so the policy no longer owns it.
      assert.strictEqual(steeredRun.policyWork, undefined);
      const delivered = yield* Ref.get(steers);
      assert.lengthOf(delivered, 1);
      assert.deepInclude(delivered[0], {
        runId: active.run.id,
        providerTurnId: active.providerTurn.id,
      });
      const command = send(active.parentId, "child-work:steered-interrupt", "interrupt");
      const error = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      assert.strictEqual(error._tag, "ThreadPolicyRefusal");
      if (error._tag === "ThreadPolicyRefusal") assert.strictEqual(error.reason, "refused");
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
      assert.deepEqual(yield* orchestrator.getThreadProjection(active.childId), steered);
      assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count: 2 });
      yield* worker.drain();
      assert.isEmpty(yield* Ref.get(provider.exactCalls));
      assert.isEmpty(yield* Ref.get(provider.genericCalls));
    }),
  ).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a user steer after an exact interrupt is queued leaves the turn running", () =>
  withProvider("child-work-steered-late", {}, (provider, steers) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const active = yield* seedActivePolicyExecution("child-work-steered-late", provider);
      yield* orchestrator.dispatch(send(active.parentId, "child-work:late-interrupt", "interrupt"));
      assert.isEmpty(yield* Ref.get(provider.exactCalls));
      const userSteer = steer(
        active.childId,
        "child-work:late-steer",
        "Wait, add tests first",
        active.run.id,
      );
      yield* orchestrator.dispatch(userSteer);
      yield* worker.drain();
      const delivered = yield* Ref.get(steers);
      assert.lengthOf(delivered, 1);
      assert.deepInclude(delivered[0], { runId: active.run.id });
      assert.isEmpty(yield* Ref.get(provider.exactCalls));
      assert.isEmpty(yield* Ref.get(provider.genericCalls));
      const after = yield* orchestrator.getThreadProjection(active.childId);
      assert.strictEqual(after.runs.find((run) => run.id === active.run.id)?.status, "running");
      assert.strictEqual(
        after.attempts.find((attempt) => attempt.id === active.attempt.id)?.status,
        "running",
      );
      assert.strictEqual(
        after.messages.find((message) => message.id === userSteer.messageId)?.text,
        userSteer.text,
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "rolls the exact interruption marker, effect, and domain state back with a failed receipt",
  () =>
    withProvider("child-work-interrupt-rollback", {}, (provider) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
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
        yield* worker.drain();
        assert.isEmpty(yield* Ref.get(provider.exactCalls));
        yield* sql`DROP TRIGGER refuse_child_interrupt_receipt`;
        yield* orchestrator.dispatch(command);
        yield* worker.drain();
        yield* awaitRunStatus(active.childId, active.run.id, "interrupted", 0);
        assert.lengthOf(yield* Ref.get(provider.exactCalls), 1);
        assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count: 3 });
      }),
    ).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("steering while the adapter is about to interrupt revokes the accepted request", () =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    yield* withProvider(
      "child-work-interrupt-race",
      {
        beforeExact: Deferred.succeed(reached, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
        ),
      },
      (provider, steers) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const active = yield* seedActivePolicyExecution("child-work-interrupt-race", provider);
          yield* orchestrator.dispatch(
            send(active.parentId, "child-work:interrupt-race", "interrupt"),
          );
          const executing = yield* worker.drain().pipe(Effect.forkScoped);
          yield* Deferred.await(reached);
          const user = steer(
            active.childId,
            "child-work:race-steer",
            "Finish the tests first",
            active.run.id,
          );
          yield* orchestrator.dispatch(user);
          yield* Deferred.succeed(resume, undefined);
          yield* Fiber.join(executing);
          yield* worker.drain();
          const after = yield* orchestrator.getThreadProjection(active.childId);
          assert.strictEqual(after.runs.find((run) => run.id === active.run.id)?.status, "running");
          assert.isEmpty(yield* Ref.get(provider.exactCalls));
          assert.isEmpty(yield* Ref.get(provider.genericCalls));
          assert.deepInclude((yield* Ref.get(steers))[0], { runId: active.run.id });
          assert.strictEqual(
            after.messages.find((message) => message.id === user.messageId)?.text,
            user.text,
          );
        }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a failed exact provider interruption does not falsely settle work or invoke generic Stop",
  () =>
    withProvider("child-work-interrupt-failed", { failExact: true }, (provider) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const active = yield* seedActivePolicyExecution("child-work-interrupt-failed", provider);
        yield* orchestrator.dispatch(
          send(active.childId, "child-work:failed-user", "Keep waiting for this request"),
        );
        const command = send(active.parentId, "child-work:interrupt-failed", "interrupt");
        yield* orchestrator.dispatch(command);
        const accepted = yield* orchestrator.getThreadProjection(active.childId);
        yield* worker.drain();
        assert.deepEqual(yield* orchestrator.getThreadProjection(active.childId), accepted);
        assert.lengthOf(yield* Ref.get(provider.exactCalls), 1);
        assert.isEmpty(yield* Ref.get(provider.genericCalls));
        const pending = (yield* exactEffects(outbox, command.commandId))[0];
        assert.strictEqual(pending?.status, "pending");
        assert.strictEqual(pending?.attemptCount, 1);
        assert.isFalse(accepted.turnItems.some((item) => item.type === "run_interrupt_result"));
      }),
    ).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("refuses active interruption when the live provider has no exact-turn capability", () =>
  withProvider("child-work-interrupt-unsupported", { supportsExact: false }, (provider) =>
    Effect.gen(function* () {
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
    }),
  ).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("delivers an accepted exact interruption after its plugin unloads", () =>
  withProvider("child-work-interrupt-unloaded", {}, (provider) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sink = yield* EventSink.EventSinkV2;
      const active = yield* seedActivePolicyExecution("child-work-interrupt-unloaded", provider);
      yield* orchestrator.dispatch(
        send(active.parentId, "child-work:interrupt-unload", "interrupt"),
      );
      assert.isEmpty(yield* Ref.get(provider.exactCalls));
      yield* Scope.close(active.plugin, Exit.void);
      const afterSequence = yield* sink.latestSequence({ threadId: active.childId });
      yield* worker.drain();
      yield* awaitRunStatus(active.childId, active.run.id, "interrupted", afterSequence);
      const calls = yield* Ref.get(provider.exactCalls);
      assert.lengthOf(calls, 1);
      assert.strictEqual(calls[0]?.attemptId, active.attempt.id);
      assert.isEmpty(yield* Ref.get(provider.genericCalls));
    }),
  ).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a complete continuation interrupts the exact active child from its durable observation",
  () =>
    withProvider("child-work-interrupt-continuation", {}, (provider) =>
      Effect.gen(function* () {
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
        yield* awaitProviderTurn(active.parentId, source.id);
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
        const interrupt = (yield* outbox.listByCommandId(claim!.commandId)).find(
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
        assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count: 3 });
        const beforeInterrupt = yield* sink.latestSequence({ threadId: active.childId });
        yield* worker.drain();
        yield* awaitRunStatus(active.childId, active.run.id, "interrupted", beforeInterrupt);
        assert.lengthOf(yield* Ref.get(provider.exactCalls), 1);
        assert.isEmpty(yield* Ref.get(provider.genericCalls));
        const replay = yield* orchestrator.processThreadContinuation(claim!).pipe(Effect.flip);
        assert.strictEqual(replay._tag, "ThreadPolicyRefusal");
        if (replay._tag === "ThreadPolicyRefusal")
          assert.strictEqual(replay.reason, "stale-decision");
        assert.strictEqual(decisions, 1);
      }),
    ).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a new request can interrupt an attempt whose earlier exact interrupt failed permanently",
  () =>
    withProvider("child-work-interrupt-exhausted", { failExactFor: 5 }, (provider) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sink = yield* EventSink.EventSinkV2;
        const active = yield* seedActivePolicyExecution("child-work-interrupt-exhausted", provider);
        const first = send(active.parentId, "child-work:interrupt-exhausted", "interrupt");
        yield* orchestrator.dispatch(first);
        for (let attempt = 1; attempt <= 5; attempt++) {
          yield* worker.drain();
          yield* TestClock.adjust("1 minutes");
        }
        const exhausted = yield* exactEffects(outbox, first.commandId);
        assert.lengthOf(exhausted, 1);
        assert.strictEqual(exhausted[0]?.status, "failed");
        assert.lengthOf(yield* Ref.get(provider.exactCalls), 5);
        assert.strictEqual(
          (yield* orchestrator.getThreadProjection(active.childId)).runs.find(
            (run) => run.id === active.run.id,
          )?.status,
          "running",
        );

        const second = send(active.parentId, "child-work:interrupt-exhausted-again", "interrupt");
        yield* orchestrator.dispatch(second);
        const fresh = yield* exactEffects(outbox, second.commandId);
        assert.lengthOf(fresh, 1);
        assert.strictEqual(fresh[0]?.status, "pending");
        const afterSequence = yield* sink.latestSequence({ threadId: active.childId });
        yield* worker.drain();
        yield* awaitRunStatus(active.childId, active.run.id, "interrupted", afterSequence);
        assert.lengthOf(yield* Ref.get(provider.exactCalls), 6);
        const after = yield* orchestrator.getThreadProjection(active.childId);
        assert.strictEqual(
          after.attempts.find((attempt) => attempt.id === active.attempt.id)?.status,
          "interrupted",
        );
        assert.lengthOf(policyNotices(after), 2);
      }),
    ).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a format 10 plugin never sees the active identity and cannot interrupt", () =>
  withProvider("child-work-interrupt-format-10", {}, (provider) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const domains = yield* DomainStore.DomainStore;
      // The legacy hook reads the current snapshot when the interrupt arrives. The host strips the
      // active identity from a format 10 view, so the plugin supplies the attempt it knows from
      // elsewhere. `returned` is read outside the hook: a throw there is also reported as
      // invalid-decision and must not pass for a refusal of a well-formed intent.
      let sawActive: boolean | undefined;
      let returned: FeatureHostIntent | undefined;
      const legacy: NonNullable<FeatureThreadKindImplementation["routing"]> = (input) => {
        if (input.command.text !== "interrupt") return route(input);
        const work = input.relatedWork?.find((entry) => entry.target.key === "review");
        const execution = work?.executions.find((entry) => entry.key === "follow-up");
        sawActive = execution?.active !== undefined;
        const intent: FeatureHostIntent = {
          type: "related-work.interrupt",
          target: work!.target,
          key: execution!.key,
          runId: execution!.runId,
          attemptId: active.attempt.id,
          providerThreadId: active.providerTurn.providerThreadId,
          providerTurnId: active.providerTurn.id,
        };
        returned = intent;
        return {
          type: "augment",
          plan: plan(decodeState(input.snapshot.state).count + 1, [intent]),
        };
      };
      const active = yield* seedActivePolicyExecution(
        "child-work-interrupt-format-10",
        provider,
        undefined,
        legacy,
        10,
      );
      const task = (yield* orchestrator.getThreadProjection(active.parentId)).subagents[0]!;
      const command = send(active.parentId, "child-work:format-10-interrupt", "interrupt");
      const failure = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      assert.isFalse(sawActive);
      assert.deepEqual(returned, {
        type: "related-work.interrupt",
        target: {
          parentRunId: active.parentRunId,
          taskId: task.id,
          childThreadId: active.childId,
          key: "review",
        },
        key: "follow-up",
        runId: active.run.id,
        attemptId: active.attempt.id,
        providerThreadId: active.providerTurn.providerThreadId,
        providerTurnId: active.providerTurn.id,
      });
      assert.strictEqual(failure._tag, "ThreadPolicyRefusal");
      if (failure._tag === "ThreadPolicyRefusal")
        assert.strictEqual(failure.reason, "invalid-decision");
      assert.isEmpty(yield* outbox.listByCommandId(command.commandId));
      yield* worker.drain();
      assert.isEmpty(yield* Ref.get(provider.exactCalls));
      assert.isEmpty(yield* Ref.get(provider.genericCalls));
      assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count: 2 });
    }),
  ).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.each(["run.interrupt", "thread.stop"] as const)(
  "a run retried after %s accepts policy work",
  (stop) =>
    withProvider("retried-policy-source", undefined, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-retried-policy-" });
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* activate(
          (input) =>
            input.command.text === "create"
              ? route(input, undefined, "initial")
              : { type: "augment", plan: plan(1, []) },
          undefined,
          21,
        );
        yield* createProject(workspaceRoot);
        const { initialMessage: _, ...parent } = create("retried-policy");
        const { threadId } = parent;
        yield* orchestrator.dispatch(parent);
        yield* orchestrator.dispatch({
          ...send(threadId, "retried-policy:source", "work in a worktree"),
          dispatchMode: {
            type: "defer_start",
            workspaceStrategy: { type: "worktree", baseRef: "main" },
          },
        });
        const { id: runId } = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const stopCommandId = CommandId.make(`retried-policy:${stop}`);
        yield* orchestrator.dispatch(
          stop === "run.interrupt"
            ? { type: stop, commandId: stopCommandId, threadId, runId }
            : { type: stop, commandId: stopCommandId, threadId },
        );
        for (const type of ["prepared-run.retry", "prepared-run.release"] as const)
          yield* orchestrator.dispatch({
            type,
            commandId: CommandId.make(`retried-policy:${type}`),
            threadId,
            runId,
          });
        yield* worker.drain();
        yield* awaitProviderTurn(threadId, runId);
        yield* orchestrator.dispatch(steer(threadId, "retried-policy:steer", "create", runId));
        const { subagents } = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          subagents.map((task) => task.runId),
          [runId],
        );
      }),
    ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "a run retried after Stop reached a later run accepts policy work; the later run does not",
  () =>
    withProvider("retried-policy-later", undefined, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-retried-later-" });
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sql = yield* SqlClient.SqlClient;
        yield* activate(
          (input) =>
            input.command.text === "create"
              ? route(input, undefined, "initial")
              : { type: "augment", plan: plan(1, []) },
          undefined,
          21,
        );
        yield* createProject(workspaceRoot);
        const { initialMessage: _, ...parent } = create("retried-later");
        const { threadId } = parent;
        yield* orchestrator.dispatch(parent);
        yield* orchestrator.dispatch({
          ...send(threadId, "retried-later:source", "work in the project"),
          // A worktree that still needs setting up would hold the later message.
          dispatchMode: { type: "defer_start", workspaceStrategy: { type: "root" } },
        });
        const { id: runId } = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const stop = (id: string) =>
          orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make(`retried-later:stop:${id}`),
            threadId,
          });
        const held = sql<{ readonly fence: number; readonly exempt: string }>`
        SELECT fence.stopped_run_ordinal AS fence, (
          SELECT json_group_array(run_ordinal) FROM plugin_thread_policy_stop_exceptions
          WHERE thread_id = fence.thread_id
        ) AS exempt
        FROM plugin_thread_policy_stop_fences AS fence WHERE fence.thread_id = ${threadId}
      `;
        yield* orchestrator.dispatch({
          type: "prepared-run.fail",
          commandId: CommandId.make("retried-later:fail"),
          threadId,
          runId,
          failure: { class: "validation_error", message: "no setup", code: null, retryable: true },
        });
        yield* orchestrator.dispatch({
          ...send(threadId, "retried-later:later", "later"),
          dispatchMode: { type: "start_immediately" },
        });
        const later = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        yield* worker.drain();
        yield* awaitProviderTurn(threadId, later.id);
        yield* stop("later");
        yield* worker.drain();
        yield* awaitRunStatus(threadId, later.id, "interrupted", 0);
        for (const type of ["prepared-run.retry", "prepared-run.release"] as const)
          yield* orchestrator.dispatch({
            type,
            commandId: CommandId.make(`retried-later:${type}`),
            threadId,
            runId,
          });
        yield* worker.drain();
        yield* awaitProviderTurn(threadId, runId);
        assert.deepEqual(yield* held, [{ fence: later.ordinal, exempt: "[1]" }]);
        yield* orchestrator.dispatch(steer(threadId, "retried-later:steer", "create", runId));
        const { subagents } = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          subagents.map((task) => task.runId),
          [runId],
        );
        yield* stop("retried");
        assert.deepEqual(yield* held, [{ fence: later.ordinal, exempt: "[]" }]);
      }),
    ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
