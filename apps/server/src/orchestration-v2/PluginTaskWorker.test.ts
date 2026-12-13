import { assert, it } from "@effect/vitest";
import { CommandId, EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import {
  defineFeatureDomainCommand,
  defineFeatureTask,
  type FeatureDomainImplementation,
  type FeatureDomainPlan,
  type FeatureTaskDeclaration,
  type FeatureTaskHandler,
} from "@t3tools/plugin-api/feature-domain";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DomainCommit from "../plugins/DomainCommit.ts";
import * as DomainRegistry from "../plugins/DomainRegistry.ts";
import * as TaskRegistry from "../plugins/TaskRegistry.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";

const pluginId = "example/task-worker";
const domainId = "maintenance";
const releaseId = "release-1";
const generation = "generation-1";
const scope = {
  environmentId: EnvironmentId.make("environment:task-worker"),
  projectId: ProjectId.make("project:task-worker"),
  threadId: ThreadId.make("thread:task-worker"),
};
const policy: FeatureTaskDeclaration = {
  localId: "maintain",
  version: 1,
  lane: "maintenance",
  recovery: "replay-safe",
  maxAttempts: 3,
  timeoutMs: 10,
  retryDelayMs: 0,
};
const plan: FeatureDomainPlan = { state: null, events: [], intents: [], jobs: [], result: null };
const preparation: DomainCommit.TaskPreparation = {
  commandScopeFence: {
    projectRoot: "/fixture",
    projectCreatedAt: "2026-11-30T00:00:00.000Z",
    projectUpdatedAt: "2026-11-30T00:00:00.000Z",
    projectArchivedAt: null,
    projectSequence: 1,
    threadCreatedAt: "2026-11-30T00:00:00.000Z",
    threadArchivedAt: null,
    threadRevision: 0,
    branch: null,
    worktreePath: null,
  },
  snapshot: { pluginId, domainId, scope, stateVersion: 1, revision: 0, state: null, relations: [] },
  logicalTime: "2026-11-30T00:00:00.000Z",
  allocatedIds: [],
  coreRevisions: [],
};
const unusedCommits = DomainCommit.DomainCommit.of({
  execute: () => Effect.die("Unexpected command execution."),
  snapshot: () => Effect.succeed(preparation.snapshot),
  readCommitted: () => Effect.succeed([]),
  prepareTask: () => Effect.succeed(preparation),
  completeTask: () => Effect.die("The task must not reach completion."),
});
const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));
const layerRegistries = Layer.merge(DomainRegistry.layer, TaskRegistry.layer);

const eligibility = (declaration = policy): EffectOutbox.PluginTaskEligibility => ({
  pluginId,
  domainId,
  stateVersion: 1,
  generation,
  policy: declaration,
});

function task(id: string, declaration = policy): EffectOutbox.PendingOrchestrationEffectV2 {
  return {
    id,
    commandId: CommandId.make(`command:${id}`),
    threadId: scope.threadId,
    request: {
      type: "plugin.task",
      pluginId,
      releaseId,
      domainId,
      stateVersion: 1,
      scope,
      policy: declaration,
      task: {
        localId: declaration.localId,
        version: declaration.version,
        key: id,
        serializationKey: id,
        payload: null,
      },
    },
  };
}

function domain(handler: FeatureTaskHandler): FeatureDomainImplementation {
  return {
    declaration: {
      localId: domainId,
      stateVersion: 1,
      commands: [{ localId: "maintain", version: "1" }],
      events: [],
      tasks: [handler],
    },
    state: Schema.Null,
    initialState: null,
    commands: [
      defineFeatureDomainCommand({
        localId: "maintain",
        version: "1",
        input: Schema.Null,
        output: Schema.Null,
        error: Schema.Never,
        decide: () => Result.succeed(plan),
      }),
    ],
    events: [],
    tasks: [handler],
  };
}

it.effect("keeps the new claim's cancellation signal when a deferred worker finishes", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const deferred = yield* Deferred.make<void>();
    const finishDeferral = yield* Deferred.make<void>();
    const taskId = "task-deferral-cancellation";
    const workerId = "task-deferral-worker";
    yield* outbox.enqueue([task(taskId)]);
    const missingHandler = TaskRegistry.TaskRegistry.of({
      available: () => [eligibility()],
      get: () => undefined,
      register: () => Effect.void,
      awaitAvailable: Effect.never,
      notifyAvailable: Effect.void,
    });
    const layerWorker = EffectWorker.layerWithTasksAndOptions({ workerId }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(EffectOutbox.EffectOutboxV2, {
            ...outbox,
            deferFenced: (fence) =>
              outbox.deferFenced(fence).pipe(
                Effect.tap(() => Deferred.succeed(deferred, undefined)),
                Effect.tap(() => Deferred.await(finishDeferral)),
              ),
          }),
          Layer.succeed(TaskRegistry.TaskRegistry, missingHandler),
          Layer.succeed(DomainCommit.DomainCommit, unusedCommits),
          Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
            execute: () => Effect.die("Unexpected core work."),
          }),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const oldWorker = yield* worker.runOnce().pipe(Effect.forkChild);
      yield* Deferred.await(deferred);
      const reclaimed = yield* outbox.claimNext({ workerId, pluginTasks: [eligibility()] });
      assert.equal(Option.getOrThrow(reclaimed).attemptCount, 1);
      const newCancellation = yield* outbox.awaitCancellation(taskId).pipe(Effect.forkChild);
      yield* Deferred.succeed(finishDeferral, undefined);
      assert.isTrue(yield* Fiber.join(oldWorker));
      const cancelled = yield* outbox.cancelUnsettled({
        threadId: scope.threadId,
        effectTypes: ["plugin.task"],
        reason: "Stop the reclaimed task.",
      });
      assert.deepEqual(cancelled, [taskId]);
      yield* outbox.signalCancellations(cancelled);
      yield* Fiber.join(newCancellation);
    }).pipe(Effect.provide(layerWorker));
  }).pipe(Effect.provide(layerOutbox), Effect.scoped),
);

it.effect("bounds payload decoding by the task timeout while core turns can proceed", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const domains = yield* DomainRegistry.DomainRegistry;
    const tasks = yield* TaskRegistry.TaskRegistry;
    const decoding = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const taskId = "task-payload-timeout";
    const declaration = { ...policy, maxAttempts: 1 };
    let handlerCalls = 0;
    let coreCalls = 0;
    const payload = Schema.Null.pipe(
      Schema.decodeTo(Schema.Null, {
        decode: SchemaGetter.checkEffect(() =>
          Deferred.succeed(decoding, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          ),
        ),
        encode: SchemaGetter.passthrough(),
      }),
    );
    const registration = yield* domains.register({
      pluginId,
      releaseId,
      generation,
      domain: domain(
        defineFeatureTask({
          ...declaration,
          payload,
          error: Schema.Never,
          run: () =>
            Effect.sync(() => {
              handlerCalls++;
              return plan;
            }),
        }),
      ),
    });
    yield* tasks.register(registration);
    yield* outbox.enqueue([task(taskId, declaration)]);
    const layerWorker = EffectWorker.layerWithTasksAndOptions({ workerId: "timeout-worker" }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(EffectOutbox.EffectOutboxV2, outbox),
          Layer.succeed(TaskRegistry.TaskRegistry, tasks),
          Layer.succeed(DomainCommit.DomainCommit, unusedCommits),
          Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
            execute: () =>
              Effect.sync(() => {
                coreCalls++;
              }),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const pending = yield* worker.runOnce().pipe(Effect.forkChild);
      yield* Deferred.await(decoding);
      yield* outbox.enqueue([
        {
          id: "core-turn-beside-task",
          commandId: CommandId.make("command:core-turn-beside-task"),
          threadId: scope.threadId,
          request: { type: "provider-turn.start", runId: RunId.make("run:beside-task") },
        },
      ]);
      assert.isTrue(yield* worker.runOnce());
      assert.equal(coreCalls, 1);
      yield* TestClock.adjust(Duration.millis(declaration.timeoutMs));
      assert.isTrue(yield* Fiber.join(pending));
      yield* Deferred.await(interrupted);
      assert.equal(handlerCalls, 0);
      const stored = Option.getOrThrow(yield* outbox.get(taskId));
      assert.equal(stored.status, "failed");
      assert.equal(stored.attemptCount, 1);
      assert.isFalse(yield* worker.runOnce());
    }).pipe(Effect.provide(layerWorker));
  }).pipe(Effect.provide(Layer.merge(layerOutbox, layerRegistries)), Effect.scoped),
);

it.effect("recovers only replay-safe plugin tasks that still have attempts", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const replaySafe = { ...policy, localId: "replay-safe" };
    const processBound = {
      ...policy,
      localId: "process-bound",
      recovery: "process-bound" as const,
    };
    const exhausted = { ...policy, localId: "exhausted", maxAttempts: 1 };
    const eligible = [replaySafe, processBound, exhausted].map(eligibility);
    const ids = ["task-replay-safe", "task-process-bound", "task-exhausted"] as const;
    yield* outbox.enqueue([
      task(ids[0], replaySafe),
      task(ids[1], processBound),
      task(ids[2], exhausted),
    ]);
    for (let count = 0; count < ids.length; count++) {
      assert.isTrue(
        Option.isSome(
          yield* outbox.claimNext({
            workerId: "lost-worker",
            pluginTasks: eligible,
          }),
        ),
      );
    }
    assert.deepEqual(yield* outbox.reconcileAfterProcessLoss, { requeued: 1, cancelled: 1 });
    for (const [id, status] of [
      [ids[0], "pending"],
      [ids[1], "cancelled"],
      [ids[2], "failed"],
    ] as const) {
      const stored = Option.getOrThrow(yield* outbox.get(id));
      assert.equal(stored.status, status);
      assert.equal(stored.attemptCount, 1);
    }
    assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId: "restored-worker" })));
    const restored = yield* outbox.claimNext({
      workerId: "restored-worker",
      pluginTasks: eligible,
    });
    const claim = Option.getOrThrow(restored);
    assert.equal(claim.id, "task-replay-safe");
    assert.equal(claim.attemptCount, 2);
    assert.isFalse(
      yield* outbox.succeedFenced({
        effectId: ids[0],
        workerId: "lost-worker",
        attemptCount: 1,
      }),
    );
    assert.isTrue(
      yield* outbox.succeedFenced({
        effectId: "task-replay-safe",
        workerId: "restored-worker",
        attemptCount: 2,
      }),
    );
    assert.equal(Option.getOrThrow(yield* outbox.get("task-replay-safe")).status, "succeeded");
  }).pipe(Effect.provide(layerOutbox)),
);
