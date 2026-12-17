import { ProviderAdapterTurnStartError } from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderSessionId,
  ProviderTurnId,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  ThreadPolicyRefusal,
  TurnItemId,
  VcsProcessExitError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as EventSink from "./EventSink.ts";
import {
  makePersistenceLayers,
  makeThread,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadPolicyRegistry from "../plugins/ThreadPolicyRegistry.ts";

const threadId = ThreadId.make("thread:effect-worker-restart");
const providerThreadId = ProviderThreadId.make("provider-thread:effect-worker-restart");
const runId = RunId.make("run:effect-worker-restart");
const { layerAll: layerPersistence } = makePersistenceLayers();

function makeExecutorLayer(input: {
  readonly steer?: ProviderTurnControlService.ProviderTurnControlServiceV2Shape["steer"];
  readonly start?: ProviderTurnStartService.ProviderTurnStartServiceV2Shape["start"];
  readonly continueAfterRestart?: boolean;
  readonly rollback?: CheckpointRollbackService.CheckpointRollbackServiceV2Shape["execute"];
  readonly decorateThreads: (
    threads: ThreadManagementService.ThreadManagementService["Service"],
  ) => ThreadManagementService.ThreadManagementService["Service"];
}) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const baseRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "effect-worker-executor" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings:
        input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
    },
  );
  const decoratedThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      if (input.steer !== undefined) {
        const now = yield* DateTime.now;
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [threadCreatedEvent("policy-steer:thread", makeThread(threadId, now), now)],
        });
      }
      return ThreadManagementService.ThreadManagementService.of(input.decorateThreads(threads));
    }),
  ).pipe(Layer.provide(baseRuntime));
  const overrides = Layer.mergeAll(
    decoratedThreads,
    ServerSettings.layerTest(
      input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
    ),
    Layer.effect(
      ProviderTurnControlService.ProviderTurnControlServiceV2,
      Effect.map(ProviderTurnControlService.ProviderTurnControlServiceV2, (control) => ({
        ...control,
        steer: input.steer ?? control.steer,
      })),
    ).pipe(
      Layer.provide(ProviderTurnControlService.layer),
      Layer.provide(McpAppModelContext.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provide(baseRuntime),
    ),
    Layer.succeed(
      ProviderTurnStartService.ProviderTurnStartServiceV2,
      ProviderTurnStartService.ProviderTurnStartServiceV2.of({
        failStartingRun: () => Effect.void,
        start: input.start ?? (() => Effect.void),
      }),
    ),
    Layer.succeed(
      RunFinalizationService.RunFinalizationService,
      RunFinalizationService.RunFinalizationService.of({ finalize: () => Effect.void }),
    ),
    Layer.succeed(
      RuntimeRequestService.RuntimeRequestServiceV2,
      RuntimeRequestService.RuntimeRequestServiceV2.of({ respond: () => Effect.void }),
    ),
    Layer.succeed(
      CheckpointRollbackService.CheckpointRollbackServiceV2,
      CheckpointRollbackService.CheckpointRollbackServiceV2.of({
        execute: input.rollback ?? (() => Effect.void),
      }),
    ),
  );
  return Layer.fresh(EffectWorker.layerExecutor).pipe(
    Layer.provide(Layer.merge(baseRuntime, overrides)),
  );
}

it.effect(
  "a 429 delays only that provider and retries rotate parents at the configured capacity",
  () =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const instance = ProviderInstanceId.make("codex");
      const context = { timedRetries: new Map<string, number>() };
      const limit = {
        id: TurnItemId.make("retry"),
        providerThreadId,
        startedAt: yield* DateTime.now,
        failure: {
          class: "transport_error",
          code: "responseStreamDisconnected",
          message: "exceeded retry limit, last status: 429 Too Many Requests",
          retryable: true,
        },
        retry: { attempt: 1, maxAttempts: null, retryDelayMs: 10_000 },
      } as const;
      yield* launches.observe(
        instance,
        {
          ...limit,
          status: "running",
          updatedAt: yield* DateTime.now,
        },
        context,
      );
      const slot = { capacity: 1, release: Effect.void };
      const started: number[] = [];
      const first = yield* Deferred.make<void>();
      const batch = yield* Effect.forEach(
        [threadId, threadId, ThreadId.make("other-parent")],
        (parent, index) =>
          Effect.gen(function* () {
            const attempt = RunAttemptId.make(String(index));
            const { valid } = yield* launches.acquire(instance, parent, attempt, slot);
            assert.isTrue(yield* valid);
            started.push(index);
            if (index === 0) yield* Deferred.await(first);
            yield* launches.finish(attempt, true);
          }).pipe(Effect.scoped),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped);
      yield* TestClock.adjust(9_999);
      // A failed continuation emits both a failed retry item and the turn terminal.
      const failed = { ...limit, status: "failed", updatedAt: yield* DateTime.now } as const;
      yield* launches.observe(instance, failed, context);
      yield* launches.observe(
        instance,
        { ...failed, id: TurnItemId.make("continuation") },
        context,
      );
      const independent = yield* launches
        .acquire(ProviderInstanceId.make("other"), threadId, RunAttemptId.make("other"), slot)
        .pipe(
          Effect.flatMap((admission) => admission.valid),
          Effect.scoped,
        );
      assert.isTrue(independent);
      assert.deepEqual(started, []);
      yield* TestClock.adjust(1);
      assert.deepEqual(started, [0]);
      yield* TestClock.adjust("65 seconds");
      assert.deepEqual(started, [0]);
      yield* Deferred.succeed(first, undefined);
      yield* TestClock.adjust(1);
      assert.deepEqual(started, [0, 2]);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(batch);
      assert.deepEqual(started, [0, 2, 1]);
    }).pipe(
      Effect.provide(
        DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
      ),
    ),
);

const lockedIndexMessage =
  "Git's index is locked. Wait for other Git operations to finish, then try again.";
const rollbackCheckpointId = CheckpointId.make("checkpoint:effect-worker-rollback");
const rollbackScopeId = CheckpointScopeId.make("checkpoint-scope:effect-worker-rollback");

it.effect("reports a rollback blocked by a held Git index lock only after the last attempt", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const timestamp = DateTime.formatIso(now);
    const failures = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = makeExecutorLayer({
      rollback: () =>
        Effect.fail(
          new CheckpointRollbackService.CheckpointRollbackExecutionError({
            reason: "unexpected-failure",
            threadId,
            providerThreadId,
            checkpointId: rollbackCheckpointId,
            cause: new CheckpointService.CheckpointRestoreError({
              scopeId: rollbackScopeId,
              checkpointId: rollbackCheckpointId,
              cause: new VcsProcessExitError({
                operation: "GitVcsDriverCore.restoreCheckpoint",
                command: "git",
                cwd: "/private/repo",
                exitCode: 128,
                detail: lockedIndexMessage,
                failureKind: "command-failed",
              }),
            }),
          }),
        ),
      decorateThreads: (threads) => ({
        ...threads,
        dispatch: (command) =>
          Ref.update(failures, (current) =>
            command.type === "checkpoint.rollback.fail" ? [...current, command.message] : current,
          ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
      }),
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      const rollback: EffectOutbox.OrchestrationEffectV2 = {
        id: "effect:rollback:git-lock",
        commandId: CommandId.make("command:rollback:git-lock"),
        threadId,
        request: {
          type: "provider-thread.rollback",
          providerThreadId,
          checkpointId: rollbackCheckpointId,
          scopeId: rollbackScopeId,
          restoreFiles: true,
        },
        status: "running",
        attemptCount: 1,
        availableAt: timestamp,
        leaseOwner: "test-worker",
        createdAt: timestamp,
        updatedAt: timestamp,
        completedAt: null,
        lastError: null,
      };
      yield* Effect.flip(executor.execute(rollback, { willRetry: true }));
      assert.deepEqual(yield* Ref.get(failures), []);
      yield* Effect.flip(executor.execute(rollback, { willRetry: false }));
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(failures), [lockedIndexMessage]);
  }),
);

it.effect.each([
  { reason: "unavailable", operation: "start" },
  { reason: "stale", operation: "start" },
  { reason: "stale", operation: "steer" },
] as const)(
  "parks a policy-blocked provider $operation without exhausting its last attempt: $reason",
  ({ reason, operation }) =>
    Effect.gen(function* () {
      const providerTurnId = ProviderTurnId.make("turn:policy-steer");
      const effect: EffectOutbox.PendingOrchestrationEffectV2 = {
        id: "effect:policy-blocked",
        commandId: CommandId.make("command:policy-blocked"),
        threadId,
        request:
          operation === "start"
            ? { type: "provider-turn.start", runId }
            : {
                type: "provider-turn.steer",
                providerSessionId: ProviderSessionId.make("session:policy-steer"),
                providerThreadId,
                providerTurnId,
                messageId: MessageId.make("message:policy-steer"),
              },
      };
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const startFailure = yield* Ref.make<
        ProviderTurnStartService.ProviderTurnStartError | undefined
      >(
        new ProviderTurnStartService.ProviderTurnStartError({
          runId,
          attemptId: RunAttemptId.make("attempt:policy-blocked"),
          rootNodeId: NodeId.make("node:policy-blocked"),
          cause:
            reason === "stale"
              ? new ProviderAdapterTurnStartError({
                  driver: ProviderDriverKind.make("codex"),
                  threadId,
                  providerThreadId,
                  runId,
                  refusedBeforePrompt: true,
                  cause: new ThreadPolicyRegistry.ThreadPolicyResolutionError({ reason }),
                })
              : new ThreadPolicyRegistry.ThreadPolicyResolutionError({ reason }),
        }),
      );
      const steerFailure = yield* Ref.make<
        ProviderTurnControlService.ProviderTurnControlError | undefined
      >(
        new ProviderTurnControlService.ProviderTurnControlError({
          threadId,
          operation: "steer",
          providerTurnId,
          turnCompleted: true,
          cause: new ThreadPolicyRegistry.ThreadPolicyResolutionError({ reason }),
        }),
      );
      const layer = EffectWorker.layerWithOptions({
        workerId: "worker:policy-blocked",
        maxAttempts: 1,
      }).pipe(
        Layer.provideMerge(
          Layer.merge(
            EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
            makeExecutorLayer({
              decorateThreads: (threads) => threads,
              start: () =>
                Effect.gen(function* () {
                  yield* Ref.update(events, (entries) => [...entries, "start"]);
                  const failure = yield* Ref.get(startFailure);
                  if (failure) return yield* failure;
                }),
              steer: () =>
                Effect.gen(function* () {
                  yield* Ref.update(events, (entries) => [...entries, "steer"]);
                  const failure = yield* Ref.get(steerFailure);
                  if (failure) return yield* failure;
                }),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* outbox.enqueue([effect]);
        yield* worker.drain();
        const parked = Option.getOrThrow(yield* outbox.get(effect.id));
        assert.strictEqual(parked.status, "pending");
        assert.strictEqual(parked.attemptCount, 0);
        assert.deepEqual(yield* Ref.get(events), [operation]);

        yield* Ref.set(startFailure, undefined);
        yield* Ref.set(steerFailure, undefined);
        yield* TestClock.adjust("30 seconds");
        yield* worker.drain();
        const completed = Option.getOrThrow(yield* outbox.get(effect.id));
        assert.strictEqual(completed.status, "succeeded");
        assert.strictEqual(completed.attemptCount, 1);
        assert.deepEqual(yield* Ref.get(events), [operation, operation]);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect.each([
  { captured: true, reason: "busy" },
  { captured: false, reason: "busy" },
  { captured: true, reason: "unavailable" },
] as const)(
  "retries only a captured busy Stop beyond its attempt limit: captured=$captured reason=$reason",
  ({ captured, reason }) =>
    Effect.gen(function* () {
      const ready = yield* Ref.make(false);
      const calls = yield* Ref.make(0);
      const workerId = "worker:captured-stop";
      const effectId = "effect:captured-stop";
      const request: EffectOutbox.OrchestrationEffectRequestV2 = {
        type: "delegated-tasks.stop",
        ...(captured ? { scope: { taskIds: [], threads: [], policyWork: [] } } : {}),
      };
      const outboxLayer = EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));
      const executor = makeExecutorLayer({
        decorateThreads: (threads) => ({
          ...threads,
          stopDelegatedTasks: () =>
            Effect.gen(function* () {
              yield* Ref.update(calls, (count) => count + 1);
              if (!(yield* Ref.get(ready)))
                return yield* new ThreadPolicyRefusal({ threadId, reason });
            }),
        }),
      });
      const workerLayer = EffectWorker.layerWithOptions({ workerId, maxAttempts: 1 }).pipe(
        Layer.provide(Layer.merge(outboxLayer, executor)),
      );
      yield* Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* outbox.enqueue([
          { id: effectId, commandId: CommandId.make("command:captured-stop"), threadId, request },
        ]);
        if (captured && reason === "busy") {
          for (let attempt = 0; attempt < 2; attempt++) {
            assert.isTrue(yield* worker.runOnce());
            assert.strictEqual(Option.getOrThrow(yield* outbox.get(effectId)).status, "pending");
            yield* TestClock.adjust("30 seconds");
          }
          yield* Ref.set(ready, true);
          assert.isTrue(yield* worker.runOnce());
          assert.strictEqual(Option.getOrThrow(yield* outbox.get(effectId)).status, "succeeded");
          assert.equal(yield* Ref.get(calls), 3);
        } else {
          assert.isTrue(yield* worker.runOnce());
          assert.strictEqual(Option.getOrThrow(yield* outbox.get(effectId)).status, "failed");
          assert.equal(yield* Ref.get(calls), 1);
        }
        assert.isFalse(yield* worker.runOnce());
      }).pipe(Effect.provide(Layer.fresh(Layer.merge(outboxLayer, workerLayer))));
    }),
);

it.effect("settles a delegated child once its restart continuation fails for good", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const recovered = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
    const layer = makeExecutorLayer({
      continueAfterRestart: true,
      decorateThreads: (threads) => ({
        ...threads,
        getThreadRecords: () => Effect.fail(new Error("provider instance removed") as never),
        recoverDelegatedTask: (childThreadId) =>
          Ref.update(recovered, (ids) => [...ids, childThreadId]),
      }),
    });
    const effect: EffectOutbox.OrchestrationEffectV2 = {
      id: `effect:restart-continuation:${runId}`,
      commandId: CommandId.make("command:restart-continuation-failure"),
      threadId,
      request: { type: "provider-runtime.continue", sourceRunId: runId },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: true }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), []);
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: false }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), [threadId]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("keeps requeueing a failed claim while the database is locked", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-requeue-lock-timeout";
    const workerId = "worker-requeue-lock-timeout";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-requeue-lock-timeout"),
        threadId,
        request: { type: "provider-runtime.continue", sourceRunId: runId },
      },
    ]);

    const lockedWrites = yield* Ref.make(3);
    const requeued = yield* Ref.make(false);
    const firstLockTimeout = yield* Deferred.make<void>();
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        retry: (input) =>
          Effect.gen(function* () {
            if ((yield* Ref.getAndUpdate(lockedWrites, (count) => count - 1)) > 0) {
              yield* Deferred.succeed(firstLockTimeout, undefined);
              return yield* new EffectOutbox.EffectOutboxError({
                operation: "retry",
                effectId,
                cause: new SqlError.SqlError({
                  reason: new SqlError.LockTimeoutError({ cause: null }),
                }),
              });
            }
            const result = yield* outbox.retry(input);
            yield* Ref.set(requeued, true);
            return result;
          }),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.fail(
            new EffectWorker.OrchestrationEffectExecutionError({
              effectId,
              effectType: "provider-runtime.continue",
              cause: "simulated database is locked",
            }),
          ),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const workerFiber = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.forkChild,
    );
    yield* Deferred.await(firstLockTimeout);
    yield* TestClock.adjust(Duration.millis(99));
    assert.isFalse(yield* Ref.get(requeued));
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Effect.exit(Fiber.join(workerFiber));

    assert.isTrue(yield* Ref.get(requeued));
    const stored = yield* outbox.get(effectId);
    assert.isTrue(Option.isSome(stored));
    if (Option.isSome(stored)) {
      assert.equal(stored.value.status, "pending");
    }
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect("arms cancellation before the durable pre-execution check", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-cancellation-registration-race";
    const workerId = "worker-cancellation-registration-race";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-cancellation-registration-race"),
        threadId: ThreadId.make("thread:worker-cancellation-registration-race"),
        request: { type: "terminal.cleanup" },
      },
    ]);

    const signal = yield* Deferred.make<void>();
    let cancellationArmed = false;
    const executionCount = yield* Ref.make(0);
    const settlementCount = yield* Ref.make(0);
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        awaitCancellation: () => {
          cancellationArmed = true;
          return Deferred.await(signal);
        },
        get: (id) =>
          Effect.gen(function* () {
            if (id === effectId && cancellationArmed) {
              yield* Deferred.succeed(signal, undefined);
            }
            return yield* outbox.get(id);
          }),
        succeed: (input) =>
          outbox
            .succeed(input)
            .pipe(Effect.tap(() => Ref.update(settlementCount, (count) => count + 1))),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.yieldNow.pipe(Effect.andThen(Ref.update(executionCount, (count) => count + 1))),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    if (Exit.isFailure(exit)) {
      assert.fail(Cause.pretty(exit.cause));
    }
    assert.equal(yield* Ref.get(executionCount), 0);
    assert.equal(yield* Ref.get(settlementCount), 0);
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect("terminalizes a process-bound claim when success settlement fails", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-process-bound-settlement-failure";
    const workerId = "worker-process-bound-settlement-failure";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-process-bound-settlement-failure"),
        threadId: ThreadId.make("thread:worker-process-bound-settlement-failure"),
        request: {
          type: "provider-turn.start",
          runId: RunId.make("run:worker-process-bound-settlement-failure"),
        },
      },
    ]);

    const retries = yield* Ref.make(0);
    const executionCount = yield* Ref.make(0);
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        succeed: () =>
          Effect.fail(
            new EffectOutbox.EffectOutboxError({
              operation: "succeed",
              effectId,
              cause: "simulated success settlement failure",
            }),
          ),
        retry: (input) =>
          outbox.retry(input).pipe(Effect.tap(() => Ref.update(retries, (count) => count + 1))),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Ref.update(executionCount, (count) => count + 1),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    assert.equal(yield* Ref.get(executionCount), 1);
    assert.equal(yield* Ref.get(retries), 0);
    const stored = yield* outbox.get(effectId);
    assert.isTrue(Option.isSome(stored));
    if (Option.isSome(stored)) {
      assert.equal(stored.value.status, "failed");
      assert.include(stored.value.lastError ?? "", "after execution started");
      assert.include(stored.value.lastError ?? "", "simulated success settlement failure");
    }
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect.each(["policy", "backoff", "elapsed backoff"] as const)(
  "deferred cancellation for %s spares fresh and running steers",
  (delay) =>
    Effect.gen(function* () {
      const outboxLayer = EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));
      const steerRequest: EffectOutbox.OrchestrationEffectRequestV2 = {
        type: "provider-turn.steer",
        providerSessionId: ProviderSessionId.make("session:steer"),
        providerThreadId,
        providerTurnId: ProviderTurnId.make("turn:steer"),
        messageId: MessageId.make("message:steer"),
      };
      const effectId = (name: string) => `effect:${name}`;
      yield* Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        // A running effect blocks every later claim on its thread, so the held steer gets its own.
        const heldThreadId = ThreadId.make("thread:effect-worker-held-steer");
        yield* outbox.enqueue([
          {
            id: effectId("deferred"),
            commandId: CommandId.make("deferred"),
            threadId,
            request: steerRequest,
          },
          {
            id: effectId("claimable"),
            commandId: CommandId.make("claimable"),
            threadId,
            request: steerRequest,
          },
          {
            id: effectId("running"),
            commandId: CommandId.make("running"),
            threadId: heldThreadId,
            request: steerRequest,
          },
        ]);
        // Both paths delay the first steer, but only the ordinary retry stores an error.
        const first = yield* outbox.claimNext({ workerId: "worker:deferred" });
        assert.isTrue(Option.isSome(first));
        assert.strictEqual(Option.getOrThrow(first).id, effectId("deferred"));
        const lease = {
          effectId: effectId("deferred"),
          workerId: "worker:deferred",
          attemptCount: Option.getOrThrow(first).attemptCount,
          delayMs: 30_000,
        };
        assert.isTrue(
          yield* delay === "policy"
            ? outbox.deferFenced(lease)
            : outbox.retry({ ...lease, error: "retry" }),
        );
        // The parked steer blocks later steers on this thread, so the other thread runs first.
        const held = yield* outbox.claimNext({ workerId: "worker:running" });
        assert.isTrue(Option.isSome(held));
        assert.strictEqual(Option.getOrThrow(held).id, effectId("running"));

        if (delay !== "backoff") yield* TestClock.adjust("31 seconds");
        const cancel = delay !== "elapsed backoff";
        for (const target of [threadId, heldThreadId]) {
          const cancelled = yield* outbox.cancelUnsettled({
            threadId: target,
            effectTypes: ["provider-turn.steer"],
            deferredOnly: true,
            reason: "Run was stopped.",
          });
          assert.deepEqual(cancelled, target === threadId && cancel ? [effectId("deferred")] : []);
        }
        assert.strictEqual(
          Option.getOrThrow(yield* outbox.get(effectId("deferred"))).status,
          cancel ? "cancelled" : "pending",
        );
        assert.strictEqual(
          Option.getOrThrow(yield* outbox.get(effectId("claimable"))).status,
          "pending",
        );
        assert.strictEqual(
          Option.getOrThrow(yield* outbox.get(effectId("running"))).status,
          "running",
        );
      }).pipe(Effect.provide(Layer.fresh(outboxLayer)));
    }),
);
