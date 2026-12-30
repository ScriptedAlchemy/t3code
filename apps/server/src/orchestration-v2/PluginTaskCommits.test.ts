import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "effect-rstest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  defineFeatureTask,
  type FeatureDomainImplementation,
  type FeatureTaskDeclaration,
} from "@t3tools/plugin-api/feature-domain";
import {
  FeatureProjectStorageError,
  FeatureProjectStorageWriter,
} from "@t3tools/plugin-api/feature-project-storage";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import type * as DomainCommit from "../plugins/DomainCommit.ts";
import * as DomainRegistry from "../plugins/DomainRegistry.ts";
import * as Storage from "../plugins/FeatureProjectStorageStore.ts";
import * as TaskRegistry from "../plugins/TaskRegistry.ts";
import { BeforeCommit, pausableSql } from "../plugins/testing/pausableCommit.fixture.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";

const pluginId = "example/task-commits";
const domainId = "maintenance";
const at = "2026-11-30T00:00:00.000Z";
const scope = {
  environmentId: EnvironmentId.make("environment:task-commits"),
  projectId: ProjectId.make("project:task-commits"),
  threadId: ThreadId.make("thread:task-commits"),
};
const policy: FeatureTaskDeclaration = {
  localId: "maintain",
  version: 1,
  lane: "maintenance",
  recovery: "replay-safe",
  maxAttempts: 1,
  timeoutMs: 30_000,
  retryDelayMs: 0,
};
const preparation: DomainCommit.TaskPreparation = {
  commandScopeFence: {
    projectRoot: "/fixture",
    projectCreatedAt: at,
    projectUpdatedAt: at,
    projectArchivedAt: null,
    projectSequence: 1,
    threadCreatedAt: at,
    threadArchivedAt: null,
    threadRevision: 0,
    branch: null,
    worktreePath: null,
  },
  snapshot: { pluginId, domainId, scope, stateVersion: 1, revision: 0, state: null, relations: [] },
  logicalTime: at,
  allocatedIds: [],
  coreRevisions: [],
};
class TaskFailed extends Schema.TaggedError<TaskFailed>()("TaskFailed", {}) {}

const stores = Layer.mergeAll(ProjectStore.layer, EffectOutbox.layer, ProjectionStore.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(NodeCrypto.layerDigest),
);
const services = Layer.mergeAll(
  Storage.layer.pipe(Layer.provide(pausableSql)),
  EffectWorker.layerWithTaskCommits(
    { workerId: "task-commits" },
    {
      watchTaskSources: () => Effect.die("Unexpected generation task."),
      prepareTask: () => Effect.succeed(preparation),
      completeTask: () => Effect.die("The task must not reach completion."),
    },
  ).pipe(
    Layer.provide(
      Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
        execute: () => Effect.die("Unexpected core work."),
      }),
    ),
  ),
).pipe(
  Layer.provideMerge(Layer.merge(DomainRegistry.layer, TaskRegistry.layer)),
  Layer.provideMerge(stores),
);

const save = Effect.flatMap(FeatureProjectStorageWriter, (writer) =>
  writer.commit("facts", {
    mutationId: "fact",
    expectedRevision: 0,
    changes: [{ type: "put", key: "fact", value: 1 }],
  }),
);
const savedKeys = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => sql<{ readonly key: string }>`SELECT record_key AS "key" FROM plugin_project_records`,
).pipe(Effect.map((rows) => rows.map(({ key }) => key)));

/** Starts one task whose handler is `run`, and returns the scope that turns its plugin off. */
const startTask = Effect.fnUntraced(function* (
  run: Effect.Effect<never, TaskFailed | FeatureProjectStorageError, Effect.Services<typeof save>>,
  release: Effect.Effect<unknown> = Effect.void,
  logger: Logger.Logger<unknown, unknown> = Logger.make(() => {}),
) {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  yield* projects.apply({
    sequence: 1,
    eventId: EventId.make("created:task-commits"),
    aggregateKind: "project",
    aggregateId: scope.projectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId: scope.projectId,
      title: "Task commits",
      workspaceRoot: "/fixture",
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  const thread = makeThread(scope.threadId, DateTime.makeUnsafe(at), {
    projectId: scope.projectId,
  });
  yield* (yield* ProjectionStore.ProjectionStoreV2).apply(
    threadCreatedEvent("created:thread", thread),
  );
  const plugin = yield* Scope.fork(yield* Effect.scope, "sequential");
  const handler = defineFeatureTask({
    ...policy,
    payload: Schema.Null,
    error: Schema.Union([TaskFailed, FeatureProjectStorageError]),
    run: () => run,
  });
  const domain: FeatureDomainImplementation = {
    declaration: { localId: domainId, stateVersion: 1, commands: [], events: [], tasks: [handler] },
    state: Schema.Null,
    initialState: null,
    commands: [],
    events: [],
    tasks: [handler],
  };
  const registration = yield* (yield* DomainRegistry.DomainRegistry)
    .register({ pluginId, releaseId: "release-1", generation: "generation-1", domain })
    .pipe(Scope.provide(plugin));
  const projectStorage = (yield* Storage.FeatureProjectStorageStore).bind({
    pluginId,
    environmentId: scope.environmentId,
    isCurrent: registration.isCurrent,
    collections: [
      {
        declaration: {
          localId: "facts",
          schemaVersion: 1,
          minimumReaderVersion: 1,
          migrations: [],
        },
        schema: Schema.Int,
        migrations: [],
      },
    ],
  });
  yield* (yield* TaskRegistry.TaskRegistry).register(
    registration,
    undefined,
    undefined,
    projectStorage,
  );
  yield* outbox.enqueue([
    {
      id: "task-commits",
      commandId: CommandId.make("command:task-commits"),
      threadId: scope.threadId,
      request: {
        type: "plugin.task",
        pluginId,
        releaseId: "release-1",
        domainId,
        stateVersion: 1,
        scope,
        policy,
        task: {
          localId: policy.localId,
          version: policy.version,
          key: "task-commits",
          serializationKey: "task-commits",
          payload: null,
        },
      },
    },
  ]);
  yield* worker
    .runOnce()
    .pipe(Effect.provideService(Logger.CurrentLoggers, new Set([logger])), Effect.forkChild);
  // Runs before the plugin turns off, so a failed test never waits on its own held COMMIT.
  yield* Effect.addFinalizer(() => release);
  return { turnOff: Scope.close(plugin, Exit.void) };
});

it.live.each(["its plugin turns off", "it fails"] as const)(
  "a task's write that has not reached COMMIT is refused once %s",
  (ending) =>
    Effect.gen(function* () {
      const writing = yield* Deferred.make<void>();
      const ended = yield* Deferred.make<void>();
      const result = yield* Deferred.make<
        Effect.Success<typeof save>,
        FeatureProjectStorageError
      >();
      const task = yield* startTask(
        Effect.gen(function* () {
          // Detached, so only the host can stop it. Its receipt waits until the task has ended.
          yield* save.pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) => {
              const [text] = statement.compile();
              return text.includes("INSERT INTO plugin_project_commits")
                ? Deferred.succeed(writing, undefined).pipe(
                    Effect.andThen(Deferred.await(ended)),
                    Effect.as(statement),
                  )
                : Effect.succeed(statement);
            }),
            Effect.onExit((exit) => Deferred.done(result, exit)),
            Effect.forkDetach,
          );
          yield* Deferred.await(writing);
          if (ending === "it fails") return yield* new TaskFailed();
          return yield* Effect.never;
        }),
        Effect.void,
        // The host logs this once it has closed the failed task.
        Logger.make(({ message }) => {
          const [text] = Array.isArray(message) ? message : [message];
          if (text === "Plugin task execution failed") Deferred.doneUnsafe(ended, Exit.void);
        }),
      );
      yield* Deferred.await(writing);
      if (ending === "its plugin turns off") {
        yield* task.turnOff;
        yield* Deferred.succeed(ended, undefined);
      }
      const exit = yield* Effect.exit(Deferred.await(result));
      assert.deepEqual(yield* savedKeys, []);
      assert.deepInclude(Option.getOrUndefined(Exit.findErrorOption(exit)), { reason: "stale" });
    }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("turning a plugin off waits for its task's COMMIT", () =>
  Effect.gen(function* () {
    const committing = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const held = Deferred.succeed(committing, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
    );
    const task = yield* startTask(
      save.pipe(
        Effect.provideService(BeforeCommit, held),
        Effect.forkDetach,
        Effect.andThen(Effect.never),
      ),
      Deferred.succeed(release, undefined),
    );
    yield* Deferred.await(committing);
    const closing = yield* Effect.forkChild(task.turnOff);
    const early = yield* Effect.timeoutOption(Fiber.await(closing), "200 millis");
    yield* Deferred.succeed(release, undefined);
    assert.isTrue(Option.isNone(early), "the plugin is still turning off");
    yield* Fiber.join(closing);
    assert.deepEqual(yield* savedKeys, ["fact"]);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect("a stuck COMMIT in a task's own fiber does not stop its plugin turning off", () =>
  Effect.gen(function* () {
    const committing = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const held = Deferred.succeed(committing, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
    );
    const task = yield* startTask(
      Effect.andThen(Effect.provideService(save, BeforeCommit, held), Effect.never),
      Deferred.succeed(release, undefined),
    );
    yield* Deferred.await(committing);
    const closing = yield* Effect.forkChild(task.turnOff);
    yield* TestClock.adjust("5 seconds");
    const closed = yield* TestClock.withLive(
      Effect.timeoutOption(Fiber.join(closing), "5 seconds"),
    );
    yield* Deferred.succeed(release, undefined);
    assert.isTrue(Option.isSome(closed), "the plugin turned off while the COMMIT was stuck");
  }).pipe(Effect.scoped, Effect.provide(services)),
);
