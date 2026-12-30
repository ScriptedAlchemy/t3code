import { assert, it } from "effect-rstest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  defineFeatureDomainCommand,
  defineFeatureTask,
  type FeatureDomainImplementation,
  type FeatureDomainPlan,
  type FeatureTaskDeclaration,
  type FeatureTaskHandler,
} from "@t3tools/plugin-api/feature-domain";
import { FeatureGeneration, FeatureGenerationError } from "@t3tools/plugin-api/feature-generation";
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
import type * as DomainCommit from "../plugins/DomainCommit.ts";
import * as DomainRegistry from "../plugins/DomainRegistry.ts";
import { DomainError } from "../plugins/DomainStore.ts";
import { FinalizationError } from "../plugins/FinalizationContributions.ts";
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
const taskCommits = {
  watchTaskSources: () => Effect.die("Unexpected generation task."),
  prepareTask: () => Effect.succeed(preparation),
  completeTask: () => Effect.die("The task must not reach completion."),
};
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
    const layerWorker = EffectWorker.layerWithTaskCommits({ workerId }, taskCommits).pipe(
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
    const layerWorker = EffectWorker.layerWithTaskCommits(
      { workerId: "timeout-worker" },
      taskCommits,
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(EffectOutbox.EffectOutboxV2, outbox),
          Layer.succeed(TaskRegistry.TaskRegistry, tasks),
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
        commandId: claim.commandId,
        workerId: "lost-worker",
        claimId: "lost-claim",
        attemptCount: 1,
      }),
    );
    assert.isTrue(yield* outbox.succeedFenced(EffectOutbox.claimFence(claim, "restored-worker")));
    assert.equal(Option.getOrThrow(yield* outbox.get("task-replay-safe")).status, "succeeded");
  }).pipe(Effect.provide(layerOutbox)),
);

const finalizationScenarios = [
  { key: "stale", status: "stale", outcome: "cancelled", calls: 0 },
  {
    key: "replacement",
    status: "current",
    queuedRelease: "old-release",
    outcome: "cancelled",
    calls: 0,
  },
  { key: "lookup-error", status: "error", outcome: "failed", calls: 0 },
  { key: "current", status: "current", outcome: "succeeded", calls: 1 },
  {
    key: "ordinary",
    status: "not-finalization",
    queuedRelease: "old-release",
    outcome: "succeeded",
    calls: 1,
  },
  {
    key: "changed-after-claim",
    status: "current",
    revokeBeforeHandler: true,
    outcome: "cancelled",
    calls: 0,
  },
] as const;

it.effect.each(finalizationScenarios)("fences finalization admission for $key", (scenario) =>
  Effect.gen(function* () {
    const domains = yield* DomainRegistry.DomainRegistry;
    const tasks = yield* TaskRegistry.TaskRegistry;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const declaration = { ...policy, maxAttempts: 1 };
    const pending = task(scenario.key, declaration);
    if (pending.request.type !== "plugin.task") return yield* Effect.die("Expected a task.");
    const queuedRelease = "queuedRelease" in scenario ? scenario.queuedRelease : releaseId;
    let status: (typeof scenario)["status"] | "stale" = scenario.status;
    let handlerCalls = 0;
    const registration = yield* domains.register({
      pluginId,
      releaseId,
      generation,
      domain: domain(
        defineFeatureTask({
          ...declaration,
          payload: Schema.Null,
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
    yield* outbox.enqueue([
      { ...pending, request: { ...pending.request, releaseId: queuedRelease } },
    ]);
    const workerLayer = EffectWorker.layerWithTaskCommits(
      { workerId: "admission-worker" },
      {
        watchTaskSources: taskCommits.watchTaskSources,
        prepareTask: () =>
          Effect.sync(() => {
            if ("revokeBeforeHandler" in scenario) status = "stale";
            return preparation;
          }),
        completeTask: ({ claim }) =>
          outbox.succeedFenced(EffectOutbox.taskClaimFence(claim)).pipe(Effect.orDie),
      },
      {
        admitFinalization: (input) =>
          Effect.suspend(() => {
            assert.deepEqual(input, { pluginId, releaseId: queuedRelease, taskKey: scenario.key });
            return status === "error"
              ? Effect.fail(new FinalizationError({ operation: "admit", reason: "storage" }))
              : Effect.succeed(status);
          }),
      },
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(EffectOutbox.EffectOutboxV2, outbox),
          Layer.succeed(TaskRegistry.TaskRegistry, tasks),
          Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
            execute: () => Effect.die("Unexpected core work."),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      assert.isTrue(yield* worker.runOnce());
    }).pipe(Effect.provide(workerLayer));
    assert.equal(Option.getOrThrow(yield* outbox.get(scenario.key)).status, scenario.outcome);
    assert.equal(handlerCalls, scenario.calls);
  }).pipe(Effect.provide(Layer.merge(layerOutbox, layerRegistries)), Effect.scoped),
);

const generationScenarios = [
  "general",
  "generation",
  "withdrawn",
  "own-write",
  "prepared-own",
  "prepared-source",
  "already-read",
] as const;

it.effect.each(generationScenarios)(
  "scopes task generation and rechecks admission for %s",
  (scenario) =>
    Effect.gen(function* () {
      const domains = yield* DomainRegistry.DomainRegistry;
      const tasks = yield* TaskRegistry.TaskRegistry;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const resourceClass = scenario === "general" ? "general" : "generation";
      const declaration = { ...policy, resourceClass, maxAttempts: 1 } as const;
      let changed: Deferred.Deferred<void> | undefined;
      const withdrawn = scenario === "withdrawn" || scenario === "prepared-source";
      const ownWrite = scenario === "own-write" || scenario === "prepared-own";
      const duringPreparation = scenario === "prepared-source" || scenario === "prepared-own";
      let discoveryStarted = false;
      const taskId = "generation-admission";
      let current = true;
      let generationBindings = 0;
      const readWorkspace = () => Effect.succeed({ checkout: undefined, verify: Effect.void });
      let latest: Effect.Effect<DomainCommit.TaskPreparation, DomainError> =
        Effect.succeed(preparation);
      let revalidate: ((phase: "dispatch" | "delivery") => Effect.Effect<boolean>) | undefined;
      const invalidate = Effect.gen(function* () {
        latest = withdrawn
          ? Effect.fail(new DomainError({ operation: "task-sources", reason: "stale" }))
          : Effect.succeed({
              ...preparation,
              snapshot: { ...preparation.snapshot, revision: 1 },
            });
        if (changed) yield* Deferred.succeed(changed, undefined);
      });
      const registration = yield* domains.register({
        workspaceAccess: readWorkspace,
        pluginId,
        releaseId,
        generation,
        domain: domain(
          defineFeatureTask({
            ...declaration,
            payload: Schema.Null,
            error: Schema.String,
            run: () =>
              Effect.gen(function* () {
                const generationService = yield* FeatureGeneration;
                const models = generationService.provider!.models;
                if (resourceClass === "generation") {
                  if (duringPreparation) {
                    yield* models.pipe(Effect.mapError(() => "Generation interrupted"));
                    return plan;
                  }
                  assert.deepEqual(yield* models, []);
                  assert.isDefined(changed);
                  assert.isDefined(revalidate);
                  if (scenario === "already-read") return plan;
                  if (withdrawn || ownWrite) {
                    yield* invalidate;
                    return yield* Effect.fail("Generation interrupted");
                  }
                  assert.isTrue(yield* revalidate("dispatch"));
                  latest = Effect.succeed({
                    ...preparation,
                    commandScopeFence: { ...preparation.commandScopeFence, threadRevision: 1 },
                    coreRevisions: [{ threadId: scope.threadId, revision: 1 }],
                  });
                  assert.isFalse(yield* revalidate("dispatch"));
                  assert.isTrue(yield* revalidate("delivery"));
                  latest = Effect.succeed({
                    ...preparation,
                    snapshot: { ...preparation.snapshot, revision: 1 },
                  });
                  assert.isFalse(yield* revalidate("dispatch"));
                  assert.isFalse(yield* revalidate("delivery"));
                  latest = Effect.fail(
                    new DomainError({ operation: "task-sources", reason: "stale" }),
                  );
                  assert.isFalse(yield* revalidate("dispatch"));
                  latest = Effect.succeed(preparation);
                } else {
                  const unavailable = yield* generationService
                    .withDispatchAdmission(Effect.die("No dispatch to reserve"), models)
                    .pipe(Effect.flip);
                  assert.strictEqual(unavailable.code, "unavailable");
                }
                current = false;
                const result = yield* Effect.result(models);
                assert.isTrue(Result.isFailure(result));
                if (Result.isFailure(result)) {
                  assert.equal(
                    result.failure.code,
                    resourceClass === "generation" ? "stale" : "unavailable",
                  );
                }
                return plan;
              }),
          }),
        ),
      });
      yield* tasks.register(registration);
      const pending = task(taskId, declaration);
      if (pending.request.type !== "plugin.task") return yield* Effect.die("Expected a task.");
      const sources = [{ domainId: "source", stateVersion: 1, revision: 1 }] as const;
      yield* outbox.enqueue([
        {
          ...pending,
          request: { ...pending.request, task: { ...pending.request.task, sources } },
        },
      ]);
      let initial = true;
      const workerLayer = EffectWorker.layerWithTaskCommits(
        { workerId: "generation-worker" },
        {
          watchTaskSources: (claim) =>
            Effect.acquireRelease(
              Effect.sync(() => {
                assert.deepEqual(claim.sources, sources);
                changed = Deferred.makeUnsafe<void>();
                return changed;
              }),
              () =>
                Effect.sync(() => {
                  changed = undefined;
                }),
            ),
          prepareTask: () =>
            Effect.gen(function* () {
              if (!initial) return yield* latest;
              initial = false;
              if (scenario === "already-read") yield* invalidate;
              const snapshot = yield* latest;
              if (duringPreparation) yield* invalidate;
              return snapshot;
            }),
          completeTask: ({ claim }) =>
            outbox.succeedFenced(EffectOutbox.taskClaimFence(claim)).pipe(Effect.orDie),
        },
        {
          admitFinalization: () => Effect.sync(() => (current ? "current" : "stale")),
          generation: {
            forTask: ({ admitted, sourcesCurrent, sourcesChanged, workspaceAccess }) =>
              Effect.sync(() => {
                assert.isDefined(sourcesChanged);
                assert.strictEqual(workspaceAccess, readWorkspace);
                revalidate = sourcesCurrent;
                generationBindings++;
                const unsupported = () =>
                  Effect.fail(
                    new FeatureGenerationError({ code: "unsupported", retryable: false }),
                  );
                return FeatureGeneration.of({
                  withDispatchAdmission: (_check, operation) => operation,
                  capabilities: unsupported,
                  generate: unsupported,
                  provider: {
                    models: admitted.pipe(
                      Effect.flatMap((allowed) =>
                        allowed && !Deferred.isDoneUnsafe(sourcesChanged)
                          ? Effect.sync(() => {
                              discoveryStarted = true;
                              return [];
                            })
                          : Effect.fail(
                              new FeatureGenerationError({ code: "stale", retryable: false }),
                            ),
                      ),
                    ),
                    generate: unsupported,
                  },
                });
              }),
          },
        },
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(EffectOutbox.EffectOutboxV2, outbox),
            Layer.succeed(TaskRegistry.TaskRegistry, tasks),
            Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
              execute: () => Effect.die("Unexpected core work."),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        assert.isTrue(yield* worker.runOnce());
      }).pipe(Effect.provide(workerLayer));
      assert.isUndefined(changed);
      assert.equal(discoveryStarted, resourceClass === "generation" && !duringPreparation);
      assert.equal(
        Option.getOrThrow(yield* outbox.get(taskId)).status,
        withdrawn ? "cancelled" : ownWrite ? "failed" : "succeeded",
      );
      assert.equal(generationBindings, resourceClass === "generation" ? 1 : 0);
    }).pipe(Effect.provide(Layer.merge(layerOutbox, layerRegistries)), Effect.scoped),
);
