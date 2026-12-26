import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import { EnvironmentId, EventId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  type FeatureProjectStorageError,
  FeatureProjectStorageWriter,
} from "@t3tools/plugin-api/feature-project-storage";
import type { FeatureProjectWorkerImplementation } from "@t3tools/plugin-api/feature-project-workers";
import type { FeatureState } from "@t3tools/plugin-api/feature-state";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scheduler from "effect/Scheduler";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as ProjectRepositories from "./FeatureProjectRepositories.ts";
import * as Storage from "./FeatureProjectStorageStore.ts";
import * as ProjectWorkers from "./FeatureProjectWorkers.ts";
import * as WorkerResources from "./FeatureWorkerResources.ts";
import { BeforeCommit, pausableSql } from "./testing/pausableCommit.fixture.ts";

const environmentId = EnvironmentId.make("environment:worker-commits");
const projectId = ProjectId.make("project:worker-commits");
const at = "2026-11-01T00:00:00.000Z";
const identity = { pluginId: "test/worker-commits", releaseId: "test-v1", hostApiVersion: "1" };
const state: FeatureState["Service"] = {
  get snapshot(): never {
    throw new Error("Worker commit tests use no feature state.");
  },
};
class RunFailed extends Schema.TaggedError<RunFailed>()("RunFailed", {}) {}

const servicesOver = <E, R>(database: Layer.Layer<SqlClient.SqlClient, E, R>) => {
  const dependencies = Layer.mergeAll(
    Layer.mergeAll(
      ProjectStore.layer,
      ProjectionStore.layer,
      TaskFolderStore.layer,
      OrchestrationEventStore.layer,
    ).pipe(Layer.provideMerge(database), Layer.provide(NodeCrypto.layerDigest)),
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
    VcsProcess.layer,
    NodeCrypto.layerDigest,
    SecureRandom.layerWebCrypto,
  ).pipe(Layer.provideMerge(NodeServices.layer));
  return Layer.mergeAll(
    WorkerResources.layer,
    ProjectRepositories.layer,
    Storage.layer.pipe(Layer.provide(pausableSql)),
  ).pipe(Layer.provideMerge(dependencies));
};
const services = servicesOver(SqlitePersistence.layerMemory);
/** Reads do not wait behind a held COMMIT here, as they would in memory. */
const fileServices = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-worker-commits-db-" });
    return servicesOver(SqlitePersistence.layerFromPath(path.join(directory, "state.sqlite")));
  }),
).pipe(Layer.provide(NodeServices.layer));

const Checkpoint = Schema.Struct({ cursor: Schema.String });
const saveAs = (key: string, expectedRevision: number) =>
  Effect.flatMap(FeatureProjectStorageWriter, (writer) =>
    writer.commit("sync", {
      mutationId: key,
      expectedRevision,
      changes: [{ type: "put", key, value: { cursor: "one" } }],
    }),
  );
const save = saveAs("checkpoint", 0);
const makeResult = Deferred.make<Effect.Success<typeof save>, FeatureProjectStorageError>();
const savedKeys = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) => sql<{ readonly key: string }>`SELECT record_key AS "key" FROM plugin_project_records`,
).pipe(Effect.map((rows) => rows.map(({ key }) => key)));

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-worker-commits-" });
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const stored = yield* events.appendProjectEvent({
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    eventId: EventId.make("event:worker-commits"),
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: "Worker commits",
      workspaceRoot: tmp,
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
  yield* projects.apply(stored);
  const context = yield* Layer.build(ProjectWorkers.layerFromCacheRoot(path.join(tmp, "cache")));
  const service = Context.get(context, ProjectWorkers.FeatureProjectWorkers);
  const projectStorage = (yield* Storage.FeatureProjectStorageStore).bind({
    pluginId: identity.pluginId,
    environmentId,
    isCurrent: () => true,
    collections: [
      {
        declaration: { localId: "sync", schemaVersion: 1, minimumReaderVersion: 1, migrations: [] },
        schema: Checkpoint,
        migrations: [],
      },
    ],
  });
  const failed = yield* Deferred.make<void>();
  const held = yield* Deferred.make<void>();
  let heldStarts = 0;
  const logger = Logger.make(({ message }) => {
    const [text] = Array.isArray(message) ? message : [message];
    if (text === "Project worker waits for an earlier save before it starts") {
      heldStarts += 1;
      Deferred.doneUnsafe(held, Exit.void);
    }
    if (text === "Feature project worker stopped") Deferred.doneUnsafe(failed, Exit.void);
  });
  const committing = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  const owner = yield* Effect.scope;
  return {
    service,
    /** Resolves once the host has said that a start is waiting. */
    held: Deferred.await(held),
    heldStarts: () => heldStarts,
    /** Registers the plugin with one worker. */
    turnOn: Effect.fnUntraced(function* (run: FeatureProjectWorkerImplementation["run"]) {
      const scope = yield* Scope.fork(owner, "sequential");
      const query = yield* service
        .register({
          ...identity,
          workers: [
            {
              declaration: {
                localId: "index",
                version: 1,
                restart: { attempts: 1, delayMs: 100 },
              },
              // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- A worker may fail with any error.
              run,
            },
          ],
          resourceRoot: undefined,
          state,
          projectStorage,
          isCurrent: () => true,
        })
        .pipe(
          Scope.provide(scope),
          Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
        );
      // Runs before the plugin turns off, so a failed test never waits on its own held COMMIT.
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
      return { turnOff: Scope.close(scope, Exit.void), query };
    }),
    /** Resolves once the host has recorded a failed attempt. */
    failed: Deferred.await(failed),
    committing: Deferred.await(committing),
    release: Deferred.succeed(release, undefined),
    /** Saves the checkpoint, holding its COMMIT until `release`. */
    heldSave: (then: Effect.Effect<void, SqlError.SqlError> = Effect.void, write = save) =>
      Effect.provideService(
        write,
        BeforeCommit,
        Deferred.succeed(committing, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(then),
        ),
      ),
  };
});

it.live("an attempt that fails before its write reaches COMMIT saves nothing", () =>
  Effect.gen(function* () {
    const { turnOn, failed } = yield* setup;
    const writing = yield* Deferred.make<void>();
    const result = yield* makeResult;
    yield* turnOn(
      Effect.gen(function* () {
        // Detached, so only the host can stop it. Its receipt waits until the attempt has failed.
        yield* save.pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            const [text] = statement.compile();
            return text.includes("INSERT INTO plugin_project_commits")
              ? Deferred.succeed(writing, undefined).pipe(
                  Effect.andThen(failed),
                  Effect.as(statement),
                )
              : Effect.succeed(statement);
          }),
          Effect.onExit((exit) => Deferred.done(result, exit)),
          Effect.forkDetach,
        );
        yield* Deferred.await(writing);
        return yield* new RunFailed();
      }),
    );
    const exit = yield* Effect.exit(Deferred.await(result));
    assert.deepEqual(yield* savedKeys, []);
    assert.deepInclude(Option.getOrUndefined(Exit.findErrorOption(exit)), { reason: "stale" });
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live.each(["lands", "fails"] as const)(
  "a replacement waits for its predecessor's COMMIT, which then %s",
  (outcome) =>
    Effect.gen(function* () {
      const { turnOn, committing, release, heldSave } = yield* setup;
      const replaced = yield* Deferred.make<void>();
      const first = yield* makeResult;
      const second = yield* makeResult;
      const order: Array<string> = [];
      const writerExited = Effect.fail(
        new SqlError.SqlError({
          reason: new SqlError.UnknownError({ cause: "Database writer exited" }),
        }),
      );
      let runs = 0;
      yield* turnOn(
        Effect.gen(function* () {
          runs += 1;
          if (runs === 1) {
            yield* heldSave(outcome === "lands" ? Effect.void : writerExited).pipe(
              Effect.onExit((exit) => {
                order.push("first write settled");
                return Deferred.done(first, exit);
              }),
              Effect.forkDetach,
            );
            yield* committing;
            return yield* new RunFailed();
          }
          order.push("replacement started");
          yield* Deferred.succeed(replaced, undefined);
          yield* save.pipe(Effect.onExit((exit) => Deferred.done(second, exit)));
          return yield* Effect.never;
        }),
      );
      yield* committing;
      // Without the wait, the replacement starts after its 100 ms delay and ends this early.
      yield* Effect.timeoutOption(Deferred.await(replaced), "400 millis");
      yield* release;

      const saved = yield* Effect.exit(Deferred.await(first));
      const retried = yield* Deferred.await(second);
      assert.deepEqual(order, ["first write settled", "replacement started"]);
      if (outcome === "lands")
        assert.deepEqual(saved, Exit.succeed({ revision: 1, replayed: false }));
      else
        assert.deepInclude(Option.getOrUndefined(Exit.findErrorOption(saved)), {
          reason: "storage",
        });
      // The same mutation ID returns the saved result, or saves it if the first try did not.
      assert.deepEqual(retried, { revision: 1, replayed: outcome === "lands" });
      assert.deepEqual(yield* savedKeys, ["checkpoint"]);
    }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect("a stuck COMMIT ends its attempt after five seconds but still holds back the retry", () =>
  Effect.gen(function* () {
    const { service, turnOn, committing, failed, release, heldSave } = yield* setup;
    const replaced = yield* Deferred.make<void>();
    const retried = yield* makeResult;
    let runs = 0;
    yield* turnOn(
      Effect.gen(function* () {
        runs += 1;
        if (runs === 1) {
          yield* Effect.forkDetach(heldSave());
          yield* committing;
          return yield* new RunFailed();
        }
        yield* Deferred.succeed(replaced, undefined);
        yield* save.pipe(Effect.onExit((exit) => Deferred.done(retried, exit)));
        return yield* Effect.never;
      }),
    );
    yield* committing;
    yield* TestClock.adjust("4 seconds");
    assert.strictEqual(service.statuses()[0]?.status, "running", "the COMMIT gets time to settle");
    yield* TestClock.adjust("1 second");
    yield* failed;
    yield* TestClock.adjust("1 second");
    const early = yield* TestClock.withLive(
      Effect.timeoutOption(Deferred.await(replaced), "200 millis"),
    );
    assert.isTrue(Option.isNone(early), "the retry waits for the COMMIT");
    yield* release;
    assert.deepEqual(yield* Deferred.await(retried), { revision: 1, replayed: true });
    assert.deepEqual(yield* savedKeys, ["checkpoint"]);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect("a stuck COMMIT in the worker's own fiber does not stop the plugin turning off", () =>
  Effect.gen(function* () {
    const { service, turnOn, committing, release, heldSave } = yield* setup;
    const plugin = yield* turnOn(heldSave());
    yield* committing;
    const closing = yield* Effect.forkChild(plugin.turnOff);
    yield* TestClock.adjust("5 seconds");
    const closed = yield* TestClock.withLive(
      Effect.timeoutOption(Fiber.join(closing), "5 seconds"),
    );
    yield* release;
    assert.isTrue(Option.isSome(closed), "the plugin turned off while the COMMIT was stuck");
    assert.deepEqual(service.statuses(), []);

    // Whether or not the interrupted write landed, saving it again leaves one saved result.
    const saved = yield* makeResult;
    yield* turnOn(
      save.pipe(
        Effect.onExit((exit) => Deferred.done(saved, exit)),
        Effect.andThen(Effect.never),
      ),
    );
    assert.strictEqual((yield* Deferred.await(saved)).revision, 1);
    assert.deepEqual(yield* savedKeys, ["checkpoint"]);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.effect("a worker held behind a stuck COMMIT says so and refuses queries until it starts", () =>
  Effect.gen(function* () {
    const { service, turnOn, committing, release, heldSave, held, heldStarts } = yield* setup;
    const started = yield* Deferred.make<void>();
    let runs = 0;
    const run = Effect.gen(function* () {
      runs += 1;
      if (runs === 1) yield* Effect.forkDetach(heldSave());
      else yield* Deferred.succeed(started, undefined);
      return yield* Effect.never;
    });
    const first = yield* turnOn(run);
    yield* committing;
    const closing = yield* Effect.forkChild(first.turnOff);
    yield* TestClock.adjust("5 seconds");
    yield* Fiber.join(closing);

    const second = yield* turnOn(run);
    // The query first waits for the plugin's projects to load, so the worker is known here.
    const refused = yield* TestClock.withLive(
      Effect.timeoutOption(
        Effect.flip(second.query(projectId, null, "index", "engine", null)),
        "10 seconds",
      ),
    );
    assert.strictEqual(Option.getOrUndefined(refused)?.reason, "unavailable");
    assert.deepEqual(
      service.statuses().map(({ status, attempt }) => ({ status, attempt })),
      [{ status: "retrying", attempt: 0 }],
    );
    yield* held;
    assert.strictEqual(runs, 1);
    yield* release;
    yield* Deferred.await(started);
    assert.strictEqual(service.statuses()[0]?.status, "running");
    assert.strictEqual(heldStarts(), 1);
  }).pipe(Effect.scoped, Effect.provide(fileServices)),
);

it.effect("a plugin turned off and on again does not run beside its earlier write", () =>
  Effect.gen(function* () {
    const { turnOn, committing, release, heldSave, held } = yield* setup;
    const order: Array<string> = [];
    const started = yield* Deferred.make<void>();
    const retried = yield* makeResult;
    let runs = 0;
    const run = Effect.gen(function* () {
      runs += 1;
      if (runs === 1) yield* Effect.forkDetach(heldSave());
      else {
        order.push("new worker started");
        yield* Deferred.succeed(started, undefined);
        yield* save.pipe(Effect.onExit((exit) => Deferred.done(retried, exit)));
      }
      return yield* Effect.never;
    });
    const first = yield* turnOn(run);
    yield* committing;
    const closing = yield* Effect.forkChild(first.turnOff);
    yield* TestClock.adjust("5 seconds");
    yield* Fiber.join(closing);

    yield* turnOn(run);
    // One of these always happens: the host holds the new worker back, or the worker starts.
    yield* Effect.raceFirst(held, Deferred.await(started));
    order.push("COMMIT released");
    yield* release;
    assert.deepEqual(yield* Deferred.await(retried), { revision: 1, replayed: true });
    assert.deepEqual(order, ["COMMIT released", "new worker started"]);
  }).pipe(Effect.scoped, Effect.provide(fileServices)),
);

it("remembers an owner only while its COMMIT is pending", () => {
  const commits = Storage.trackCommitsByOwner();
  // Projects that come and go leave nothing behind, whether or not their workers saved.
  for (const owner of ["a", "b", "c", "d", "e"]) {
    commits.forOwner(owner);
    commits.forOwner(owner).claim()();
  }
  assert.deepEqual(commits.pendingOwners(), []);

  const first = commits.forOwner("a");
  const settleFirst = first.claim();
  assert.strictEqual(commits.forOwner("a"), first, "a replacement waits on the same COMMIT");
  assert.notStrictEqual(commits.forOwner("b"), first);
  const settleSecond = first.claim();
  settleFirst();
  assert.strictEqual(commits.forOwner("a"), first, "a later COMMIT is still pending");
  settleSecond();
  assert.deepEqual(commits.pendingOwners(), []);

  // A worker that keeps running is found again when it saves again.
  const settleAgain = first.claim();
  assert.strictEqual(commits.forOwner("a"), first);
  settleAgain();
  assert.deepEqual(commits.pendingOwners(), []);
});

it.live("a save that settles late does not hide the next save's COMMIT", () =>
  Effect.gen(function* () {
    const { turnOn, committing, release, heldSave } = yield* setup;
    const replaced = yield* Deferred.make<void>();
    const saved = yield* makeResult;
    const writing = yield* Deferred.make<void>();
    let runs = 0;
    yield* turnOn(
      Effect.gen(function* () {
        runs += 1;
        if (runs > 1) {
          yield* Deferred.succeed(replaced, undefined);
          return yield* Effect.never;
        }
        // Yielding after every step lets the queued save claim COMMIT before this one settles.
        yield* save.pipe(
          Effect.provideService(Scheduler.MaxOpsBeforeYield, 1),
          Effect.provideService(BeforeCommit, Deferred.succeed(writing, undefined)),
          Effect.onExit((exit) => Deferred.done(saved, exit)),
          Effect.forkDetach,
        );
        yield* Deferred.await(writing);
        yield* Effect.forkDetach(heldSave(Effect.void, saveAs("next", 1)));
        yield* committing;
        yield* Effect.exit(Deferred.await(saved));
        return yield* new RunFailed();
      }),
    );
    yield* Deferred.await(saved);
    const early = yield* Effect.timeoutOption(Deferred.await(replaced), "400 millis");
    yield* release;
    assert.isTrue(Option.isNone(early), "the replacement waits for the second COMMIT");
    yield* Deferred.await(replaced);
  }).pipe(Effect.scoped, Effect.provide(services)),
);
