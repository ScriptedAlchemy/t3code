import { disabledLayer } from "../skillPacks/SkillPacks.testkit.ts";
import { assert, it } from "effect-rstest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  MessageId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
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
import * as ThreadPolicyRegistry from "../plugins/ThreadPolicyRegistry.ts";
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
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

import * as ModelEvaluations from "../modelEvaluations/ModelEvaluations.ts";
import { modelEvaluationEffects } from "../modelEvaluations/modelEvaluationSchedule.ts";

const threadId = ThreadId.make("thread:effect-worker-restart");

it.effect("finishes project memory work that an earlier version left queued", () =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = Layer.fresh(EffectWorker.layer).pipe(
      Layer.provideMerge(
        Layer.merge(
          EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          layerExecutorFor({ events }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* outbox.enqueue([
        {
          id: "effect:project-knowledge.extract:old",
          commandId: CommandId.make("command:old-extract"),
          threadId,
          request: {
            type: "project-knowledge.extract",
            runId: RunId.make("run:old"),
            runOutcome: "completed",
          },
        },
        {
          id: "effect:project-knowledge.scrub-deliveries:old",
          commandId: CommandId.make("command:old-scrub"),
          threadId: ThreadId.make("project-knowledge:project"),
          request: {
            type: "project-knowledge.scrub-deliveries",
            projectId: ProjectId.make("project"),
            removalId: "1",
            afterId: "delivery",
          },
        },
      ]);
      assert.equal(yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain(), 2);
      for (const id of [
        "effect:project-knowledge.extract:old",
        "effect:project-knowledge.scrub-deliveries:old",
      ])
        assert.equal(Option.getOrThrow(yield* outbox.get(id)).status, "succeeded");
      assert.deepEqual(yield* Ref.get(events), []);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["turns", "maintenance"] as const)(
  "wakes the %s lane when the other lane is waiting first",
  (lane) =>
    Effect.gen(function* () {
      const releaseTarget = yield* Deferred.make<void>();
      const executed = yield* Deferred.make<void>();
      const dependencies = Layer.merge(
        EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
        Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
          execute: () => Deferred.succeed(executed, undefined).pipe(Effect.asVoid),
        }),
      );
      const layer = Layer.fresh(EffectWorker.layer).pipe(Layer.provideMerge(dependencies));
      yield* Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const delayedProbe = Deferred.await(releaseTarget).pipe(
          Effect.andThen(worker.runOnce({ lane })),
        );
        yield* EffectWorker.runDaemonWithOptions({ lanes: { turns: { concurrency: 1 } } }).pipe(
          Effect.provideService(EffectWorker.OrchestrationEffectWorkerV2, {
            ...worker,
            runOnce: (options) => (options?.lane === lane ? delayedProbe : worker.runOnce(options)),
          }),
          Effect.forkScoped,
        );
        // Park the other lane first without advancing the liveness clock.
        yield* TestClock.adjust(0);
        yield* Deferred.succeed(releaseTarget, undefined);
        yield* TestClock.adjust(0);
        const effectId = `effect:wake:${lane}`;
        yield* outbox.enqueue([
          {
            id: effectId,
            commandId: CommandId.make(`command:wake:${lane}`),
            threadId,
            request:
              lane === "turns"
                ? { type: "provider-turn.start", runId: RunId.make("run:wake:turn") }
                : {
                    type: "project-knowledge.extract",
                    runId: RunId.make("run:wake:maintenance"),
                    runOutcome: "completed",
                  },
          },
        ]);
        yield* outbox.notifyAvailable();
        yield* TestClock.adjust(0);
        assert.isTrue(
          yield* Deferred.isDone(executed),
          `A single commit notification must wake the ${lane} lane without polling`,
        );
        yield* outbox.awaitSettled(effectId);
      }).pipe(Effect.provide(layer));
    }),
);

const providerThreadId = ProviderThreadId.make("provider-thread:effect-worker-restart");
const runId = RunId.make("run:effect-worker-restart");
const { layerAll: layerPersistence } = makePersistenceLayers();

it.effect(
  "replays model evaluations once on the maintenance lane without holding a later turn",
  () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const events = yield* Ref.make<ReadonlyArray<string>>([]);
      const job = modelEvaluationEffects({
        threadId,
        runId,
        runOutcome: "completed",
        settings: { ...DEFAULT_SERVER_SETTINGS, enableModelEvaluations: true },
      })[0]!;
      const executor = layerExecutorFor({
        events,
        modelEvaluations: {
          evaluateRun: (request) =>
            Ref.update(events, (value) => [
              ...value,
              `judge:${request.runId}:${request.runOutcome}`,
            ]).pipe(
              Effect.andThen(Deferred.succeed(entered, undefined)),
              Effect.andThen(Deferred.await(release)),
            ),
        },
      });
      const layer = Layer.fresh(EffectWorker.layer).pipe(
        Layer.provideMerge(
          Layer.merge(
            EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
            executor,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* outbox.enqueue([job]);
        assert.isTrue(
          Option.isSome(yield* outbox.claimNext({ workerId: "lost-judge", lane: "maintenance" })),
        );
        assert.deepEqual(yield* outbox.reconcileAfterProcessLoss, { requeued: 1, cancelled: 0 });
        yield* worker.runOnce({ lane: "maintenance" }).pipe(Effect.forkScoped);
        yield* Deferred.await(entered);
        yield* outbox.enqueue([
          {
            id: "effect:after-judge",
            commandId: CommandId.make("command:after-judge"),
            threadId,
            request: { type: "provider-turn.start", runId },
          },
        ]);
        assert.isTrue(yield* worker.runOnce({ lane: "turns" }));
        assert.isFalse(yield* Deferred.isDone(release));
        yield* Deferred.succeed(release, undefined);
        yield* outbox.awaitSettled(job.id);
        yield* outbox.enqueue([job]);
        assert.equal(yield* worker.drain(), 0);
        assert.deepEqual(yield* Ref.get(events), [`judge:${runId}:completed`, "start"]);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("settles summary work an earlier server queued, without running anything", () =>
  Effect.gen(function* () {
    const events = yield* Ref.make<ReadonlyArray<string>>([]);
    const outboxLayer = EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));
    const layer = Layer.fresh(EffectWorker.layer).pipe(
      Layer.provideMerge(Layer.merge(outboxLayer, layerExecutorFor({ events }))),
    );
    yield* Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const queued = [{}, { pass: 2 }, { retry: 3, retryAt: "2026-01-01T00:00:00.000Z" }].map(
        (extra, index) => ({
          id: `effect:conversation-summary.generate:run:old-${index}`,
          commandId: CommandId.make(`command:old-summary-${index}`),
          threadId,
          request: {
            type: "conversation-summary.generate" as const,
            runId: RunId.make(`run:old-${index}`),
            ...extra,
          },
        }),
      );
      yield* outbox.enqueue(queued);
      // The earlier server stopped while it was writing the first summary.
      yield* outbox.claimNext({ workerId: "earlier-server", lane: "maintenance" });
      yield* outbox.reconcileAfterProcessLoss;
      assert.equal(yield* worker.drain(), queued.length);
      for (const { id } of queued)
        assert.equal(
          Option.map(yield* outbox.get(id), (row) => row.status).pipe(Option.getOrNull),
          "succeeded",
        );
      assert.deepEqual(yield* Ref.get(events), []);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each(["provider-turn.start", "thread-title.generate"] as const)(
  "admits %s while heavy maintenance is held",
  (target) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const completed = yield* Deferred.make<void>();
      const executor = Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
        execute: (effect) =>
          effect.request.type === "project-knowledge.extract"
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Deferred.succeed(completed, undefined).pipe(Effect.asVoid),
      });
      const dependencies = Layer.merge(
        EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
        executor,
      );
      const layer = Layer.fresh(EffectWorker.layer).pipe(Layer.provideMerge(dependencies));
      yield* Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        // Independent threads expose global pool saturation rather than per-thread ordering.
        yield* outbox.enqueue(
          Array.from({ length: target === "provider-turn.start" ? 5 : 1 }, (_, index) => ({
            id: `effect:heavy:${index}`,
            commandId: CommandId.make(`command:heavy:${index}`),
            threadId: ThreadId.make(`thread:heavy:${index}`),
            request: {
              type: "project-knowledge.extract" as const,
              runId: RunId.make(`run:heavy:${index}`),
              runOutcome: "completed" as const,
            },
          })),
        );
        yield* EffectWorker.runDaemonWithOptions({ lanes: { turns: { concurrency: 4 } } }).pipe(
          Effect.forkScoped,
        );
        yield* Deferred.await(entered);
        yield* outbox.enqueue([
          {
            id: "effect:visible",
            commandId: CommandId.make("command:visible"),
            threadId,
            request:
              target === "provider-turn.start"
                ? { type: target, runId }
                : { type: target, kind: { type: "regenerate" } },
          },
        ]);
        // Settle runnable daemon fibers through its safety wakeup on the virtual clock.
        yield* TestClock.adjust("30 seconds");
        assert.isTrue(
          yield* Deferred.isDone(completed),
          `${target} must complete while maintenance is held`,
        );
        yield* outbox.awaitSettled("effect:visible");
        assert.isFalse(yield* Deferred.isDone(release));
        yield* Deferred.succeed(release, undefined);
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("parks a start for an unavailable thread policy without spending its last attempt", () =>
  Effect.gen(function* () {
    const available = yield* Ref.make(false);
    const starts = yield* Ref.make(0);
    const executor = Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
      execute: (effect) =>
        Ref.update(starts, (count) => count + 1).pipe(
          Effect.andThen(Ref.get(available)),
          Effect.flatMap((ready) =>
            ready
              ? Effect.void
              : Effect.fail(
                  new EffectWorker.OrchestrationEffectExecutionError({
                    effectId: effect.id,
                    effectType: effect.request.type,
                    cause: new ThreadPolicyRegistry.ThreadPolicyResolutionError({
                      reason: "unavailable",
                    }),
                  }),
                ),
          ),
        ),
    });
    const layer = EffectWorker.layerWithOptions({ workerId: "worker:policy", maxAttempts: 1 }).pipe(
      Layer.provideMerge(
        Layer.merge(
          EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          executor,
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* outbox.enqueue([
        {
          id: "effect:policy",
          commandId: CommandId.make("command:policy"),
          threadId,
          request: { type: "provider-turn.start", runId },
        },
      ]);
      yield* worker.drain();
      const parked = Option.getOrThrow(yield* outbox.get("effect:policy"));
      assert.strictEqual(parked.status, "pending");
      assert.strictEqual(parked.attemptCount, 0);

      yield* Ref.set(available, true);
      yield* TestClock.adjust("30 seconds");
      yield* worker.drain();
      const started = Option.getOrThrow(yield* outbox.get("effect:policy"));
      assert.strictEqual(started.status, "succeeded");
      assert.strictEqual(started.attemptCount, 1);
      assert.strictEqual(yield* Ref.get(starts), 2);
    }).pipe(Effect.provide(layer));
  }),
);

function layerExecutorFor(input: {
  readonly events: Ref.Ref<ReadonlyArray<string>>;
  readonly modelEvaluations?: Partial<ModelEvaluations.ModelEvaluations["Service"]>;
}) {
  return makeExecutorLayer({ ...input, decorateThreads: (threads) => threads });
}

function makeExecutorLayer(input: {
  readonly events?: Ref.Ref<ReadonlyArray<string>>;
  readonly modelEvaluations?: Partial<ModelEvaluations.ModelEvaluations["Service"]>;
  readonly continueAfterRestart?: boolean;
  readonly rollback?: CheckpointRollbackService.CheckpointRollbackServiceV2Shape["execute"];
  readonly steer?: ProviderTurnControlService.ProviderTurnControlServiceV2Shape["steer"];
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
      return ThreadManagementService.ThreadManagementService.of(input.decorateThreads(threads));
    }),
  ).pipe(Layer.provide(baseRuntime));
  const overrides = Layer.mergeAll(
    decoratedThreads,
    ProviderReplayHarness.layerTestIntelligence,
    disabledLayer,
    Layer.mock(ModelEvaluations.ModelEvaluations)({
      enqueueRun: () => Effect.void,
      ...input.modelEvaluations,
    }),
    ServerSettings.layerTest(
      input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
    ),
    Layer.effect(
      ProviderTurnControlService.ProviderTurnControlServiceV2,
      Effect.map(ProviderTurnControlService.ProviderTurnControlServiceV2, (control) => ({
        ...control,
        ...(input.steer === undefined ? {} : { steer: input.steer }),
      })),
    ).pipe(
      Layer.provide(ProviderTurnControlService.layer),
      Layer.provide(McpAppModelContext.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provide(
        Layer.mergeAll(
          ProviderReplayHarness.layerTestIntelligence,
          disabledLayer,
          ServerSettings.layerTest(),
        ),
      ),
      Layer.provide(baseRuntime),
    ),
    Layer.succeed(
      ProviderTurnStartService.ProviderTurnStartServiceV2,
      ProviderTurnStartService.ProviderTurnStartServiceV2.of({
        failStartingRun: () => Effect.void,
        start: () =>
          input.events ? Ref.update(input.events, (events) => [...events, "start"]) : Effect.void,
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

it.effect("a later successful run on the refused model releases waiting delegates", () =>
  Effect.gen(function* () {
    const launches = yield* DelegateLaunches.DelegateLaunches;
    const slot = { capacity: 4, release: Effect.void };
    const refused = "claude-opus-5-6";
    const day = 24 * 60 * 60_000;
    for (const scope of ["account", "model"] as const) {
      const instance = ProviderInstanceId.make(`gateway-${scope}`);
      const run = (model: string, startedAt: number) =>
        launches.finish(RunAttemptId.make(`foreground-${scope}`), true, {
          instanceId: instance,
          model,
          startedAt,
        });
      const refusedAt = yield* DateTime.now;
      const at = DateTime.toEpochMillis(refusedAt);
      const resetAt = DateTime.formatIso(DateTime.makeUnsafe(at + day));
      yield* launches.observe(
        instance,
        {
          id: TurnItemId.make(`refused-${scope}`),
          providerThreadId,
          startedAt: refusedAt,
          updatedAt: refusedAt,
          status: "failed",
          failure: { class: "usage_limit", code: "429", message: "429", retryable: true, resetAt },
        },
        {
          timedRetries: new Map(),
          model: refused,
          ...(scope === "model" && { modelCooldown: { model: refused, resetAt } }),
        },
      );
      const started = yield* Deferred.make<void>();
      yield* launches
        .acquire(instance, threadId, RunAttemptId.make(scope), slot, refused)
        .pipe(
          Effect.andThen(Deferred.succeed(started, undefined)),
          Effect.scoped,
          Effect.forkScoped,
        );
      yield* TestClock.adjust("1 minute");
      // Neither another model nor a run from before the refusal says that this model works again.
      yield* run("claude-sonnet-5-6", at + 30_000);
      yield* run(refused, at - 1);
      yield* TestClock.adjust("1 minute");
      assert.isFalse(yield* Deferred.isDone(started));
      yield* run(refused, at + 60_000);
      yield* TestClock.adjust("10 seconds");
      assert.isTrue(yield* Deferred.isDone(started));
      assert.deepEqual(yield* launches.quotaBlocks, []);
    }
  }).pipe(
    Effect.provide(DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty))),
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
        claimId: "test-claim",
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
      claimId: "test-claim",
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

it.effect("a steer never reads every run of the thread", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const providerTurnId = ProviderTurnId.make("provider-turn:steer");
    const steer: EffectOutbox.OrchestrationEffectV2 = {
      id: "effect:steer",
      commandId: CommandId.make("command:steer"),
      threadId,
      request: {
        type: "provider-turn.steer",
        providerSessionId: ProviderSessionId.make("provider-session:steer"),
        providerThreadId,
        providerTurnId,
        messageId: MessageId.make("message:steer"),
      },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      claimId: "test-claim",
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    const readsAfter = Effect.fnUntraced(function* (
      outcome: Effect.Effect<void, ProviderTurnControlService.ProviderTurnControlError>,
    ) {
      const reads = yield* Ref.make<ReadonlyArray<"every run" | "narrowed">>([]);
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* Effect.exit(executor.execute(steer, { willRetry: true }));
      }).pipe(
        Effect.provide(
          makeExecutorLayer({
            steer: () => outcome,
            decorateThreads: (threads) => ({
              ...threads,
              getThreadRecords: (id, fields, filter) =>
                Ref.update(reads, (current) => [
                  ...current,
                  fields.some((field) => field === "runs") &&
                  filter?.runForMessageId === undefined &&
                  filter?.runIds === undefined
                    ? ("every run" as const)
                    : ("narrowed" as const),
                ]).pipe(Effect.andThen(threads.getThreadRecords(id, fields, filter))),
            }),
          }),
        ),
      );
      return yield* Ref.get(reads);
    });

    const accepted = yield* readsAfter(Effect.void);
    const turnEnded = yield* readsAfter(
      Effect.fail(
        new ProviderTurnControlService.ProviderTurnControlError({
          threadId,
          operation: "steer",
          providerTurnId,
          turnCompleted: true,
        }),
      ),
    );
    assert.notInclude(accepted, "every run");
    assert.notInclude(turnEnded, "every run");
  }),
);

it.effect.each([
  ["locked", new SqlError.LockTimeoutError({ cause: null })],
  ["full", SqlError.classifySqliteError({ errcode: 13, errno: 13 })],
] as const)("keeps requeueing a failed claim while the database is %s", ([state, reason]) =>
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
                cause: new SqlError.SqlError({ reason }),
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
              cause: `simulated database is ${state}`,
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
