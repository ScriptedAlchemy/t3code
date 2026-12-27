import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { FeatureProjectEvidence } from "@t3tools/plugin-api/feature-evidence";
import {
  FeatureProjectStorage,
  FeatureProjectStorageWriter,
} from "@t3tools/plugin-api/feature-project-storage";
import {
  defineFeatureService,
  resolveFeatureService,
  FeatureServiceInvocation,
  type FeatureServiceError,
} from "@t3tools/plugin-api/feature-services";
import {
  FeatureProjectWorker,
  type FeatureProjectWorkerDeclaration,
  type FeatureProjectWorkerImplementation,
} from "@t3tools/plugin-api/feature-project-workers";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
import type { FeatureState } from "@t3tools/plugin-api/feature-state";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeOS from "node:os";

import {
  makeMessage,
  makeThread,
  messageUpdatedEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as CheckoutIdentity from "./FeatureCheckoutIdentity.ts";
import * as Evidence from "./FeatureEvidenceHost.ts";
import * as ProjectRepositories from "./FeatureProjectRepositories.ts";
import * as Storage from "./FeatureProjectStorageStore.ts";
import * as ProjectWorkers from "./FeatureProjectWorkers.ts";
import { bindFeatureServices } from "./FeatureServiceBindings.ts";
import * as WorkerResources from "./FeatureWorkerResources.ts";
import { workerStagingRootName } from "./FeatureWorkerStaging.ts";

const environmentId = EnvironmentId.make("environment:project-worker-lifecycle");
const projectId = ProjectId.make("project:project-worker-lifecycle");
const at = "2026-11-01T00:00:00.000Z";
const later = "2026-11-02T00:00:00.000Z";
const identity = {
  pluginId: "tracedecay/workspace",
  releaseId: "tracedecay-v36",
  hostApiVersion: "1",
};
const state: FeatureState["Service"] = {
  get snapshot(): never {
    throw new Error("Project worker lifecycle tests use no feature state.");
  },
};
const Checkpoint = Schema.Struct({ cursor: Schema.String });
const decodeCheckpoint = Schema.decodeUnknownEffect(Checkpoint);
const decodePid = Schema.decodeUnknownEffect(Schema.Int.check(Schema.isGreaterThan(0)));

const dependencies = Layer.mergeAll(
  Layer.mergeAll(
    ProjectStore.layer,
    ProjectionStore.layer,
    TaskFolderStore.layer,
    OrchestrationEventStore.layer,
  ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory), Layer.provide(NodeCrypto.layerDigest)),
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  }),
  VcsProcess.layer,
  NodeCrypto.layerDigest,
  SecureRandom.layerWebCrypto,
).pipe(Layer.provideMerge(NodeServices.layer));
const services = Layer.mergeAll(
  Evidence.layer,
  Storage.layer,
  WorkerResources.layer,
  ProjectRepositories.layer,
  CheckoutIdentity.layer,
).pipe(Layer.provideMerge(dependencies));

const git = Effect.fn("FeatureProjectWorkersLifecycleTest.git")(function* (
  cwd: string,
  ...args: ReadonlyArray<string>
) {
  const vcs = yield* VcsProcess.VcsProcess;
  return yield* vcs.run({
    operation: "test.project-worker-lifecycle",
    command: "git",
    cwd,
    spawnCwd: yield* HostProcess.WorkingDirectory,
    args: ["-C", cwd, "-c", "core.hooksPath=.", ...args],
    env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
});

const repository = Effect.fn("FeatureProjectWorkersLifecycleTest.repository")(function* (
  root: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.join(root, "src"), { recursive: true });
  yield* fs.writeFileString(path.join(root, "src", "index.ts"), "export const value = 1;\n");
  yield* git(root, "init", "--template=", "-b", "main");
  yield* git(root, "add", ".");
  yield* git(
    root,
    "-c",
    "user.name=Workers",
    "-c",
    "user.email=workers@example.test",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "-m",
    "initial",
  );
});

/** Appends a project event, projects it, then publishes it to live application streams. */
const publish = Effect.fn("FeatureProjectWorkersLifecycleTest.publish")(function* (
  event: OrchestrationEventStore.UnsequencedProjectEvent,
) {
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const stored = yield* events.appendProjectEvent(event);
  yield* projects.apply(stored);
  yield* events.publishCommitted([stored]);
});

const eventBase = (id: ProjectId, name: string, occurredAt: string) => ({
  aggregateKind: "project" as const,
  aggregateId: id,
  occurredAt,
  eventId: EventId.make(`event:project-worker-lifecycle:${name}`),
  commandId: null,
  causationEventId: null,
  correlationId: null,
  metadata: {},
});

const createProject = Effect.fn("FeatureProjectWorkersLifecycleTest.createProject")(function* (
  id: ProjectId,
  root: string,
) {
  yield* repository(root);
  yield* publish({
    ...eventBase(id, `${id}:created`, at),
    type: "project.created",
    payload: {
      projectId: id,
      title: "Worker project",
      workspaceRoot: root,
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });
});

const archive = (id: ProjectId, archivedAt: string | null) =>
  publish({
    ...eventBase(id, `${id}:archived:${archivedAt}`, later),
    type: "project.meta-updated",
    payload: { projectId: id, archivedAt, updatedAt: later },
  });

type RepositoriesWrapper = (
  real: ProjectRepositories.FeatureProjectRepositories["Service"],
) => ProjectRepositories.FeatureProjectRepositories["Service"];

type PrepareWrapper = (
  real: WorkerResources.FeatureWorkerResources["Service"],
) => WorkerResources.FeatureWorkerResources["Service"];

/** Creates the project and a supervisor whose resource preparation may be wrapped. */
const setup = Effect.fn("FeatureProjectWorkersLifecycleTest.setup")(function* (
  wrap: PrepareWrapper = (real) => real,
  wrapRepositories: RepositoriesWrapper = (real) => real,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tmp = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-worker-lifecycle-" }),
  );
  const root = path.join(tmp, "project");
  yield* createProject(projectId, root);
  const real = yield* WorkerResources.FeatureWorkerResources;
  const repositories = yield* ProjectRepositories.FeatureProjectRepositories;
  const context = yield* Layer.build(
    ProjectWorkers.layerFromCacheRoot(path.join(tmp, "cache")).pipe(
      Layer.provide(Layer.succeed(WorkerResources.FeatureWorkerResources, wrap(real))),
      Layer.provide(
        Layer.succeed(
          ProjectRepositories.FeatureProjectRepositories,
          wrapRepositories(repositories),
        ),
      ),
    ),
  );
  const service = Context.get(context, ProjectWorkers.FeatureProjectWorkers);
  const register = (
    workers: ReadonlyArray<FeatureProjectWorkerImplementation>,
    registration: Scope.Scope,
    {
      loggers,
      ...options
    }: Partial<
      Pick<
        ProjectWorkers.ProjectWorkersRegistration,
        "releaseId" | "projectFolder" | "resourceRoot" | "projectStorage" | "services"
      >
    > & {
      readonly loggers?: ReadonlySet<Logger.Logger<unknown, unknown>>;
      readonly awaitReady?: Effect.Effect<void>;
    } = {},
  ) =>
    service
      .register({
        ...identity,
        workers,
        resourceRoot: undefined,
        state,
        ...(options.awaitReady && { awaitReady: options.awaitReady }),
        isCurrent: () => true,
        ...options,
      })
      .pipe(
        Scope.provide(registration),
        loggers === undefined
          ? (effect) => effect
          : Effect.provideService(Logger.CurrentLoggers, loggers),
      );
  return { tmp, service, register };
});

const statusesFor = (
  service: ProjectWorkers.FeatureProjectWorkers["Service"],
  id: ProjectId = projectId,
) => service.statuses().filter((status) => status.projectId === id);

/** Signals each project's worker start and records the status visible when it is interrupted. */
const observedWorker = Effect.fn("FeatureProjectWorkersLifecycleTest.observedWorker")(function* (
  service: ProjectWorkers.FeatureProjectWorkers["Service"],
  declaration: FeatureProjectWorkerDeclaration,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const started = new Map<string, Deferred.Deferred<string>>();
  const stopped = new Map<string, Deferred.Deferred<ProjectWorkers.ProjectWorkerStatus>>();
  const startedFor = (id: ProjectId) => {
    let deferred = started.get(id);
    if (deferred === undefined) {
      deferred = Deferred.makeUnsafe<string>();
      started.set(id, deferred);
    }
    return deferred;
  };
  const stoppedFor = (id: ProjectId) => {
    let deferred = stopped.get(id);
    if (deferred === undefined) {
      deferred = Deferred.makeUnsafe<ProjectWorkers.ProjectWorkerStatus>();
      stopped.set(id, deferred);
    }
    return deferred;
  };
  const worker: FeatureProjectWorkerImplementation = {
    declaration,
    run: Effect.gen(function* () {
      const context = yield* FeatureProjectWorker;
      const id = context.project.projectId;
      yield* fs.writeFileString(path.join(context.cache.directory, "derived.json"), "{}");
      yield* Deferred.succeed(startedFor(id), context.cache.directory);
      return yield* Effect.never;
    }).pipe(
      Effect.onInterrupt(() =>
        Effect.gen(function* () {
          const context = yield* FeatureProjectWorker;
          const id = context.project.projectId;
          const [status] = statusesFor(service, id);
          if (status !== undefined) yield* Deferred.succeed(stoppedFor(id), status);
        }),
      ),
    ),
  };
  return {
    worker,
    /** Resolves to the worker's cache directory once its run has started. */
    started: (id: ProjectId) => Deferred.await(startedFor(id)),
    stopped: (id: ProjectId) => Deferred.await(stoppedFor(id)),
    /** Forgets a project's start signal so a later restart can be awaited. */
    reset: (id: ProjectId) => started.delete(id),
  };
});

/**
 * The supervisor reconciles project events one at a time, so a later project's worker starting
 * proves every earlier event's reconciliation, including its cache removal, has finished.
 */
const barrier = Effect.fn("FeatureProjectWorkersLifecycleTest.barrier")(function* (
  tmp: string,
  name: string,
  started: (id: ProjectId) => Effect.Effect<string>,
) {
  const path = yield* Path.Path;
  const id = ProjectId.make(`project:project-worker-lifecycle:${name}`);
  yield* createProject(id, path.join(tmp, name));
  yield* started(id);
});

class RunFailed extends Schema.TaggedError<RunFailed>()("RunFailed", {
  run: Schema.Int,
}) {}

const hangingWorker = `
import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.input === "pid") {
    process.stdout.write(JSON.stringify({ id: frame.id, value: process.pid }) + "\\n");
  }
}
`;

/**
 * Keeps saving an index that only its own format can read, recreating the directory if it is gone.
 * A stubborn one also ignores SIGTERM, so only a forced kill ends its writes.
 */
const indexingWorker = (release: string, format: number, stubborn: boolean) => `
import * as fs from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
if (${stubborn}) process.on("SIGTERM", () => {});
let directory;
let restored = null;
const save = () => {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "index.tmp"), JSON.stringify({ format: ${format}, release: "${release}" }));
  fs.renameSync(path.join(directory, "index.tmp"), path.join(directory, "index.json"));
};
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (directory === undefined) {
    directory = frame.cache.directory;
    const index = path.join(directory, "index.json");
    if (fs.existsSync(index)) restored = JSON.parse(fs.readFileSync(index, "utf8"));
    if (restored && restored.format !== ${format}) throw new Error("Unreadable index format");
    save();
    setInterval(save, 5);
    continue;
  }
  process.stdout.write(JSON.stringify({ id: frame.id, value: { pid: process.pid, restored } }) + "\\n");
}
`;
const decodeIndexing = Schema.decodeUnknownEffect(
  Schema.Struct({
    pid: Schema.Int.check(Schema.isGreaterThan(0)),
    restored: Schema.NullOr(Schema.Struct({ format: Schema.Int, release: Schema.String })),
  }),
);

const nodeWorkerDeclaration = Effect.fn("FeatureProjectWorkersLifecycleTest.nodeWorker")(
  function* ({ releaseId = identity.releaseId, version = 1, script = hangingWorker } = {}) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const digest = yield* Digest.Digest;
    const resourceRoot = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-worker-lifecycle-resources-" }),
    );
    const releaseDirectory = path.join(
      resourceRoot,
      featureResourceDirectory(identity.pluginId, releaseId),
    );
    yield* fs.makeDirectory(releaseDirectory, { recursive: true });
    yield* fs.writeFileString(path.join(releaseDirectory, "hang.mjs"), script);
    const bytes = new TextEncoder().encode(script);
    const platform = yield* HostProcess.Platform;
    const architecture = yield* HostProcess.Architecture;
    const declaration: FeatureProjectWorkerDeclaration = {
      localId: "project",
      version,
      resources: [
        {
          localId: "engine",
          kind: "node-worker",
          protocol: "query-v1",
          path: "hang.mjs",
          sha256: yield* digest.digestHex(Digest.sha256, bytes),
          size: bytes.byteLength,
          platforms: [platform as "darwin" | "linux" | "win32"],
          architectures: [architecture as "arm64" | "x64"],
          maxInputBytes: 4096,
          maxFrameBytes: 4096,
        },
      ],
    };
    return { declaration, resourceRoot };
  },
);

/** Stage directories under the process temp root that this process owns. */
const ownedStages = Effect.fn("FeatureProjectWorkersLifecycleTest.ownedStages")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pid = yield* HostProcess.ProcessId;
  const root = path.join(NodeOS.tmpdir(), workerStagingRootName);
  if (!(yield* fs.exists(root))) return new Set<string>();
  const owned = new Set<string>();
  for (const name of yield* fs.readDirectory(root)) {
    const marker = path.join(root, name, ".t3-stage-owner.json");
    if (!(yield* fs.exists(marker))) continue;
    if ((yield* fs.readFileString(marker)).includes(`"pid":${pid}`))
      owned.add(path.join(root, name));
  }
  return owned;
});

/** Wraps real preparation so the test controls when it returns, after staging has happened. */
const gatedPreparation = Effect.fn("FeatureProjectWorkersLifecycleTest.gatedPreparation")(
  function* () {
    const staged = yield* Deferred.make<void>();
    const gate = yield* Deferred.make<void>();
    const wrap: PrepareWrapper = (real) => ({
      prepare: (release, declaration, resourceRoot) =>
        real.prepare(release, declaration, resourceRoot).pipe(
          Effect.tap(() => Deferred.succeed(staged, undefined)),
          Effect.tap(() => Deferred.await(gate)),
        ),
    });
    return { staged, gate, wrap };
  },
);

it.live("resumes project evidence from its stored cursor after an offline message edit", () =>
  Effect.gen(function* () {
    const { service } = yield* setup();
    const evidence = yield* Evidence.FeatureEvidenceHost;
    const storage = yield* Storage.FeatureProjectStorageStore;
    const scope = yield* Effect.scope;
    const sql = yield* SqlClient.SqlClient;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:project-worker-lifecycle");
    const createdAt = DateTime.makeUnsafe(at);
    const message = makeMessage(threadId, MessageId.make("offline-edit"), createdAt, {
      text: "Original evidence",
    });
    const commit = Effect.fn("FeatureProjectWorkersLifecycleTest.commit")(function* (
      ...changes: ReadonlyArray<OrchestrationV2DomainEvent>
    ) {
      const stored = yield* sql.withTransaction(
        Effect.gen(function* () {
          const stored = yield* events.appendAgentEvents({ events: changes });
          yield* Effect.forEach(changes, projections.apply, { discard: true });
          return stored;
        }),
      );
      yield* events.publishCommitted(stored);
    });
    yield* commit(
      threadCreatedEvent("thread-created", makeThread(threadId, createdAt, { projectId })),
      messageUpdatedEvent("message-created", message),
    );

    const ready = yield* Deferred.make<void>();
    const observe = Effect.gen(function* () {
      const feed = yield* FeatureProjectEvidence;
      const writer = yield* FeatureProjectStorageWriter;
      const reader = yield* FeatureProjectStorage;
      const context = yield* Effect.context<FeatureServiceInvocation>();
      const save = (cursor: string, mutationId: string, expectedRevision: number) =>
        writer
          .commit("sync", {
            mutationId,
            expectedRevision,
            changes: [{ type: "put", key: "checkpoint", value: { cursor } }],
          })
          .pipe(Effect.provide(context));
      const saved = yield* reader.read("sync", "checkpoint");
      return { saved, feed, save };
    });
    const observed = yield* Queue.unbounded<Effect.Success<typeof observe>>();
    const projectStorage = storage.bind({
      pluginId: identity.pluginId,
      environmentId,
      isCurrent: () => true,
      collections: [
        {
          declaration: {
            localId: "sync",
            schemaVersion: 1,
            minimumReaderVersion: 1,
            migrations: [],
          },
          schema: Checkpoint,
          migrations: [],
        },
      ],
    });
    const register = Effect.fn("FeatureProjectWorkersLifecycleTest.registerEvidence")(function* () {
      const registration = yield* Scope.fork(scope, "sequential");
      yield* service
        .register({
          ...identity,
          state,
          resourceRoot: undefined,
          evidence,
          awaitReady: Deferred.await(ready),
          projectStorage,
          isCurrent: () => true,
          workers: [
            {
              declaration: { localId: "index", version: 1, evidence: { version: "2" } },
              run: observe.pipe(
                Effect.tap((ports) => Queue.offer(observed, ports)),
                Effect.andThen(Effect.never),
              ),
            },
          ],
        })
        .pipe(Scope.provide(registration));
      return registration;
    });
    const registration = yield* register();
    assert.deepEqual(service.statuses(), []);
    yield* Deferred.succeed(ready, undefined);
    const { feed, save } = yield* Queue.take(observed);
    const first = yield* feed.readChanges({ limit: 10 });
    assert.equal(first.completeness, "resync-required");
    yield* save(first.cursor, "initial", 0);
    yield* Scope.close(registration, Exit.void);
    assert.equal((yield* feed.readChanges({ limit: 10 }).pipe(Effect.flip)).reason, "stale");
    assert.equal((yield* save(first.cursor, "late", 1).pipe(Effect.flip)).reason, "unavailable");

    yield* commit(
      messageUpdatedEvent("message-edited-offline", {
        ...message,
        text: "Edited with the worker stopped",
        updatedAt: DateTime.makeUnsafe(later),
      }),
    );
    const resumed = yield* register();
    const next = yield* Queue.take(observed);
    const checkpoint = yield* decodeCheckpoint(next.saved.record?.value);
    assert.strictEqual(checkpoint.cursor, first.cursor);
    const changes = yield* next.feed.readChanges({ cursor: checkpoint.cursor, limit: 10 });
    assert.strictEqual(changes.completeness, "complete");
    assert.deepEqual(
      changes.items.map(({ threadId, eventType, membership }) => ({
        threadId,
        eventType,
        membership,
      })),
      [{ threadId, eventType: "message.updated", membership: "present" }],
    );
    const thread = yield* next.feed.thread(threadId);
    const page = yield* thread.query({ kind: "message", limit: 1 });
    const record = yield* thread.readRecord({
      kind: "message",
      id: message.id,
      revision: page.revision,
      offset: 0,
      limit: 8192,
    });
    assert.deepInclude(JSON.parse(record.json), { text: "Edited with the worker stopped" });
    yield* Scope.close(resumed, Exit.void);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("holds the plugin's registration until a closing worker finishes its cleanup", () =>
  Effect.gen(function* () {
    const { service, register } = yield* setup();
    const started = yield* Deferred.make<FeatureProjectWorker["Service"]>();
    const closing = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const worker: FeatureProjectWorkerImplementation = {
      declaration: { localId: "index", version: 1 },
      run: Effect.gen(function* () {
        const context = yield* FeatureProjectWorker;
        yield* Effect.addFinalizer(() =>
          Deferred.succeed(closing, undefined).pipe(Effect.andThen(Deferred.await(finish))),
        );
        yield* Deferred.succeed(started, context);
        return yield* Effect.never;
      }).pipe(Effect.scoped),
    };
    const first = yield* Scope.make("parallel");
    yield* register([worker], first);
    const context = yield* Deferred.await(started);
    const unload = yield* Scope.close(first, Exit.void).pipe(Effect.forkChild);
    yield* Deferred.await(closing);

    // Both generations use one cache directory, so they must never overlap.
    const replacement = yield* Scope.fork(yield* Effect.scope, "sequential");
    const idle = { ...worker, run: Effect.never };
    const overlap = yield* register([idle], replacement).pipe(Effect.result);
    const lateRead = yield* context.worktrees({}).pipe(Effect.result);
    yield* Deferred.succeed(finish, undefined);
    yield* Fiber.join(unload);

    assert.deepInclude(overlap, { _tag: "Failure" });
    if (overlap._tag === "Failure") assert.strictEqual(overlap.failure.reason, "duplicate");
    assert.strictEqual(lateRead._tag, "Failure");
    assert.deepEqual(service.statuses(), []);
    yield* register([idle], replacement);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("wakes only the projects a commit touches, including both ends of a thread move", () =>
  Effect.gen(function* () {
    const { tmp, service } = yield* setup();
    const path = yield* Path.Path;
    const sql = yield* SqlClient.SqlClient;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const evidence = yield* Evidence.FeatureEvidenceHost;
    const destinationId = ProjectId.make("project:wake-destination");
    const idleId = ProjectId.make("project:wake-idle");
    yield* createProject(destinationId, path.join(tmp, "destination"));
    yield* createProject(idleId, path.join(tmp, "idle"));
    const commit = Effect.fn("FeatureProjectWorkersLifecycleTest.commitWake")(function* (
      change: OrchestrationV2DomainEvent,
    ) {
      const stored = yield* sql.withTransaction(
        Effect.gen(function* () {
          const stored = yield* events.appendAgentEvents({ events: [change] });
          yield* projections.apply(change);
          return stored;
        }),
      );
      yield* events.publishCommitted(stored);
    });

    const waits = yield* Queue.unbounded<ProjectId>();
    const pages = new Map<ProjectId, Array<ReadonlyArray<readonly [string, string]>>>();
    const registration = yield* Scope.fork(yield* Effect.scope, "sequential");
    yield* service
      .register({
        ...identity,
        state,
        resourceRoot: undefined,
        evidence,
        isCurrent: () => true,
        workers: [
          {
            declaration: { localId: "index", version: 1, evidence: { version: "2" } },
            run: Effect.gen(function* () {
              const { project } = yield* FeatureProjectWorker;
              const feed = yield* FeatureProjectEvidence;
              const id = ProjectId.make(project.projectId);
              const seen: Array<ReadonlyArray<readonly [string, string]>> = [];
              pages.set(id, seen);
              let { cursor } = yield* feed.readChanges({ limit: 10 });
              while (true) {
                yield* Queue.offer(waits, id);
                yield* feed.awaitChange(cursor);
                const page = yield* feed.readChanges({ cursor, limit: 10 });
                seen.push(page.items.map((item) => [item.threadId ?? "", item.membership ?? ""]));
                cursor = page.cursor;
              }
            }),
          },
        ],
      })
      .pipe(Scope.provide(registration));
    const next = (count: number) =>
      Queue.takeN(waits, count).pipe(Effect.map((ids) => [...ids].toSorted()));
    assert.deepEqual(yield* next(3), [projectId, destinationId, idleId].toSorted());

    const createdAt = DateTime.makeUnsafe(at);
    const moved = ThreadId.make("thread:wake-moved");
    const own = ThreadId.make("thread:wake-idle-own");
    const thread = makeThread(moved, createdAt, { projectId });
    yield* commit(threadCreatedEvent("wake:create", thread));
    assert.deepEqual(yield* next(1), [projectId]);
    yield* commit({
      ...threadCreatedEvent("wake:move", { ...thread, projectId: destinationId }),
      type: "thread.metadata-updated",
    });
    assert.deepEqual(yield* next(2), [projectId, destinationId].toSorted());
    assert.deepEqual(pages.get(idleId), []);

    yield* commit(
      threadCreatedEvent("wake:idle", makeThread(own, createdAt, { projectId: idleId })),
    );
    assert.deepEqual(yield* next(1), [idleId]);
    assert.deepEqual(pages.get(projectId), [[[moved, "present"]], [[moved, "removed"]]]);
    // The destination now owns the thread's creation as well as its move.
    assert.deepEqual(pages.get(destinationId), [
      [
        [moved, "present"],
        [moved, "present"],
      ],
    ]);
    assert.deepEqual(pages.get(idleId), [[[own, "present"]]]);
    yield* Scope.close(registration, Exit.void);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live(
  "closing the registration while resources prepare removes the stage and frees the plugin",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { staged, gate, wrap } = yield* gatedPreparation();
      const { service, register } = yield* setup(wrap);
      const { declaration, resourceRoot } = yield* nodeWorkerDeclaration();
      const before = yield* ownedStages();

      const registration = yield* Scope.make("sequential");
      const pending = yield* register([{ declaration, run: Effect.never }], registration, {
        resourceRoot,
      }).pipe(Effect.forkChild);
      yield* Deferred.await(staged);
      const stages = [...(yield* ownedStages())].filter((stage) => !before.has(stage));
      assert.lengthOf(stages, 1);
      assert.isTrue(yield* fs.exists(stages[0]!));

      yield* Scope.close(registration, Exit.void);
      assert.isFalse(yield* fs.exists(stages[0]!));
      assert.deepEqual(service.statuses(), []);

      yield* Deferred.succeed(gate, undefined);
      const refused = yield* Fiber.join(pending).pipe(Effect.flip);
      assert.instanceOf(refused, ProjectWorkers.ProjectWorkersError);
      assert.strictEqual(refused.reason, "unavailable");
      assert.deepEqual(service.statuses(), []);
      assert.deepEqual(
        [...(yield* ownedStages())].filter((stage) => !before.has(stage)),
        [],
      );

      const again = yield* Scope.make("sequential");
      const query = yield* register([{ declaration, run: Effect.never }], again, {
        resourceRoot,
      });
      assert.isFunction(query);
      yield* Scope.close(again, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live(
  "interrupting a registration while resources prepare removes the stage and frees the plugin",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { staged, gate, wrap } = yield* gatedPreparation();
      const { service, register } = yield* setup(wrap);
      const { declaration, resourceRoot } = yield* nodeWorkerDeclaration();
      const before = yield* ownedStages();

      // The registration scope stays open: the interrupted register alone must release its slot.
      const registration = yield* Scope.make("sequential");
      const pending = yield* register([{ declaration, run: Effect.never }], registration, {
        resourceRoot,
      }).pipe(Effect.forkChild);
      yield* Deferred.await(staged);
      const stages = [...(yield* ownedStages())].filter((stage) => !before.has(stage));
      assert.lengthOf(stages, 1);

      const exit = yield* Fiber.interrupt(pending).pipe(Effect.andThen(Fiber.await(pending)));
      assert.isTrue(Exit.hasInterrupts(exit));
      assert.isFalse(yield* fs.exists(stages[0]!));
      assert.deepEqual(service.statuses(), []);

      yield* Deferred.succeed(gate, undefined);
      const again = yield* Scope.make("sequential");
      const noResources = { localId: "project", version: 1 };
      const query = yield* register([{ declaration: noResources, run: Effect.never }], again);
      assert.isFunction(query);
      yield* Scope.close(again, Exit.void);
      yield* Scope.close(registration, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("a failing worker retries, then stays failed after its restart attempts", () =>
  Effect.gen(function* () {
    const { service, register } = yield* setup();
    const declaration: FeatureProjectWorkerDeclaration = {
      localId: "project",
      version: 1,
      restart: { attempts: 1, delayMs: 100 },
    };
    let runs = 0;
    const worker: FeatureProjectWorkerImplementation = {
      declaration,
      run: Effect.suspend(() => {
        runs += 1;
        return Effect.fail(new RunFailed({ run: runs }));
      }),
    };
    // The supervisor logs each stop after recording its status and before any restart delay.
    const observed: Array<ProjectWorkers.ProjectWorkerStatus> = [];
    const finished = yield* Deferred.make<void>();
    const logger = Logger.make(({ message }) => {
      const [text] = Array.isArray(message) ? message : [message];
      if (text !== "Feature project worker stopped") return;
      observed.push(...statusesFor(service));
      if (observed.length === 2) Deferred.doneUnsafe(finished, Exit.void);
    });

    const registration = yield* Scope.make("sequential");
    yield* register([worker], registration, { loggers: new Set([logger]) });
    yield* Deferred.await(finished);

    assert.strictEqual(runs, 2);
    assert.deepEqual(
      observed.map(({ status, reason, attempt }) => ({ status, reason, attempt })),
      [
        { status: "retrying", reason: "failure", attempt: 0 },
        { status: "failed", reason: "failure", attempt: 1 },
      ],
    );
    assert.notStrictEqual(observed[0]!.generation, observed[1]!.generation);
    const [final] = statusesFor(service);
    assert.strictEqual(final?.status, "failed");
    assert.strictEqual(final?.attempt, 1);
    yield* Scope.close(registration, Exit.void);
    assert.deepEqual(service.statuses(), []);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live.each([
  ["whole project", false],
  ["project folder only", true],
] as const)(
  "an attempt that failed for good can no longer write or read its project (%s)",
  ([, projectFolder]) =>
    Effect.gen(function* () {
      const { service, register } = yield* setup();
      const sql = yield* SqlClient.SqlClient;
      const storage = yield* Storage.FeatureProjectStorageStore;
      const projectStorage = storage.bind({
        pluginId: identity.pluginId,
        environmentId,
        isCurrent: () => true,
        collections: [
          {
            declaration: {
              localId: "sync",
              schemaVersion: 1,
              minimumReaderVersion: 1,
              migrations: [],
            },
            schema: Checkpoint,
            migrations: [],
          },
        ],
      });
      const observe = Effect.gen(function* () {
        const writer = yield* FeatureProjectStorageWriter;
        const { worktrees } = yield* FeatureProjectWorker;
        const context = yield* Effect.context<FeatureServiceInvocation>();
        const save = (key: string, expectedRevision: number) =>
          writer
            .commit("sync", {
              mutationId: key,
              expectedRevision,
              changes: [{ type: "put", key, value: { cursor: key } }],
            })
            .pipe(Effect.provide(context));
        return { worktrees, save };
      });
      let ports: Effect.Success<typeof observe> | undefined;
      let readLive = false;
      const worker: FeatureProjectWorkerImplementation = {
        declaration: { localId: "index", version: 1, restart: { attempts: 0, delayMs: 100 } },
        run: Effect.gen(function* () {
          ports = yield* observe;
          yield* ports.save("live", 0);
          yield* ports.worktrees({});
          readLive = true;
          return yield* new RunFailed({ run: 1 });
        }),
      };
      const failed = yield* Deferred.make<void>();
      const logger = Logger.make(({ message }) => {
        const [text] = Array.isArray(message) ? message : [message];
        if (text === "Feature project worker stopped") Deferred.doneUnsafe(failed, Exit.void);
      });
      const registration = yield* Scope.fork(yield* Effect.scope, "sequential");
      yield* register([worker], registration, {
        projectFolder,
        projectStorage,
        loggers: new Set([logger]),
      });
      yield* Deferred.await(failed);

      // The project and plugin are still live, so only the attempt itself can be refused.
      assert.strictEqual(statusesFor(service)[0]?.status, "failed");
      if (ports === undefined) return yield* Effect.die("The worker never ran");
      assert.isTrue(readLive, "the live attempt could read");
      const write = yield* ports.save("late", 1).pipe(Effect.flip);
      assert.strictEqual(write.reason, "unavailable");
      const read = yield* ports.worktrees({}).pipe(Effect.flip);
      assert.strictEqual(read.reason, "unavailable");
      const members = yield* ports.worktrees({ checkouts: false }).pipe(Effect.flip);
      assert.strictEqual(members.reason, "unavailable");
      assert.deepEqual(yield* sql`SELECT record_key AS "key" FROM plugin_project_records`, [
        { key: "live" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("a failed attempt's service call ends before its replacement starts", () =>
  Effect.gen(function* () {
    const { register } = yield* setup();
    const token = { id: "test/lookup", version: "1", target: "node", scope: "project" } as const;
    const definition = defineFeatureService({
      ...token,
      input: Schema.String,
      output: Schema.String,
      error: Schema.String,
    });
    const provider = { pluginId: "test/provider", localId: "lookup" };
    const scope = yield* Effect.scope;
    const entered = yield* Deferred.make<void>();
    const calls: Array<unknown> = [];
    let interrupted = false;
    const bindings = bindFeatureServices({
      pluginId: identity.pluginId,
      environmentId,
      isCurrent: () => true,
      bindings: [{ localId: "read", token, required: true, matches: [], cyclic: false, provider }],
      activations: new Map([
        [
          provider.pluginId,
          {
            releaseId: "one",
            scope: yield* Scope.fork(scope),
            closed: yield* Deferred.make<void>(),
            services: new Map([
              [
                provider.localId,
                {
                  definition,
                  handle: (input: unknown) =>
                    Effect.suspend(() => {
                      calls.push(input);
                      return input === "wait"
                        ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
                        : Effect.succeed("answered");
                    }).pipe(
                      Effect.onInterrupt(() =>
                        Effect.sync(() => {
                          interrupted = true;
                        }),
                      ),
                    ),
                },
              ],
            ]),
          },
        ],
      ]),
    });

    let invokeLate: Effect.Effect<string, string | FeatureServiceError> | undefined;
    let runs = 0;
    const replaced = yield* Deferred.make<boolean>();
    const worker: FeatureProjectWorkerImplementation = {
      declaration: { localId: "index", version: 1, restart: { attempts: 1, delayMs: 100 } },
      run: Effect.gen(function* () {
        runs += 1;
        if (runs === 2) {
          yield* Deferred.succeed(replaced, interrupted);
          return yield* Effect.never;
        }
        const context = yield* Effect.context<FeatureServiceInvocation | Scope.Scope>();
        const lookup = yield* resolveFeatureService("read", definition);
        if (lookup.status === "absent") return yield* Effect.die("Missing declared service");
        invokeLate = lookup.invoke("late").pipe(Effect.provide(context));
        // Detached, so only the host's ownership of the call can end it.
        const call = yield* lookup.invoke("wait").pipe(Effect.provide(context), Effect.forkDetach);
        yield* Effect.raceFirst(Deferred.await(entered), Fiber.join(call));
        return yield* new RunFailed({ run: runs });
      }),
    };
    const registration = yield* Scope.fork(scope, "sequential");
    yield* register([worker], registration, { services: bindings });

    assert.isTrue(yield* Deferred.await(replaced), "the first attempt's call was interrupted");
    if (invokeLate === undefined) return yield* Effect.die("The worker never resolved its service");
    const late = Exit.findErrorOption(yield* Effect.exit(invokeLate));
    assert.deepInclude(Option.getOrUndefined(late), { reason: "unavailable" });
    assert.deepEqual(calls, ["wait"]);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("a release reuses the worker cache only for the same worker version and folder", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { tmp, register } = yield* setup();
    const scope = yield* Effect.scope;
    const projectStorage = (yield* Storage.FeatureProjectStorageStore).bind({
      pluginId: identity.pluginId,
      environmentId,
      isCurrent: () => true,
      collections: [
        {
          declaration: {
            localId: "sync",
            schemaVersion: 1,
            minimumReaderVersion: 1,
            migrations: [],
          },
          schema: Checkpoint,
          migrations: [],
        },
      ],
    });
    const activate = Effect.fn("FeatureProjectWorkersLifecycleTest.activate")(function* (
      releaseId: string,
      version: number,
      stubborn = false,
    ) {
      const { declaration, resourceRoot } = yield* nodeWorkerDeclaration({
        releaseId,
        version,
        script: indexingWorker(releaseId, version, stubborn),
      });
      const observe = Effect.gen(function* () {
        const { cache } = yield* FeatureProjectWorker;
        const writer = yield* FeatureProjectStorageWriter;
        const context = yield* Effect.context<FeatureServiceInvocation>();
        const save = (mutationId: string, expectedRevision: number) =>
          writer
            .commit("sync", {
              mutationId,
              expectedRevision,
              changes: [{ type: "put", key: "checkpoint", value: { cursor: releaseId } }],
            })
            .pipe(Effect.provide(context));
        return { cache, save };
      });
      const started = yield* Deferred.make<Effect.Success<typeof observe>>();
      const registration = yield* Scope.fork(scope, "sequential");
      const query = yield* register(
        [
          {
            declaration,
            run: observe.pipe(
              Effect.tap((ports) => Deferred.succeed(started, ports)),
              Effect.andThen(Effect.never),
            ),
          },
        ],
        registration,
        { releaseId, resourceRoot, projectStorage },
      );
      const ports = yield* Deferred.await(started);
      const ask = query(projectId, null, "project", "engine", null);
      const { pid, restored } = yield* ask.pipe(Effect.flatMap(decodeIndexing));
      const revisions = yield* fs.readDirectory(path.dirname(ports.cache.directory));
      assert.deepEqual(revisions, [ports.cache.revision], "only this worker's cache remains");
      const retire = Scope.close(registration, Exit.void).pipe(
        Effect.andThen(Effect.sync(() => assert.throws(() => process.kill(pid, 0), /ESRCH/))),
      );
      return { ...ports, ask, restored, retire };
    });

    const first = yield* activate("one", 1);
    assert.isNull(first.restored);
    yield* first.retire;

    const patched = yield* activate("two", 1, true);
    assert.deepEqual(patched.restored, { format: 1, release: "one" });
    assert.strictEqual(patched.cache.directory, first.cache.directory);
    yield* patched.save("two", 0);
    yield* patched.retire;

    const upgraded = yield* activate("three", 2);
    assert.isNull(upgraded.restored);
    yield* upgraded.save("three", 1);
    const lateSave = yield* patched.save("late", 2).pipe(Effect.flip);
    assert.strictEqual(lateSave.reason, "unavailable");
    assert.strictEqual((yield* patched.ask.pipe(Effect.flip)).reason, "unavailable");
    yield* upgraded.retire;

    // Back to a release that cannot read the newer index. Its own was removed, so it rebuilds.
    const rolledBack = yield* activate("two", 1);
    assert.isNull(rolledBack.restored);
    assert.strictEqual(rolledBack.cache.directory, first.cache.directory);
    assert.deepEqual(yield* rolledBack.save("rolled-back", 2), { revision: 3, replayed: false });
    yield* rolledBack.retire;

    const moved = path.join(tmp, "moved");
    yield* repository(moved);
    yield* publish({
      ...eventBase(projectId, "moved-offline", later),
      type: "project.meta-updated",
      payload: { projectId, workspaceRoot: moved, updatedAt: later },
    });
    const relocated = yield* activate("two", 1);
    assert.isNull(relocated.restored);
    assert.notStrictEqual(relocated.cache.revision, rolledBack.cache.revision);
    yield* relocated.retire;
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("deleting the project stops its worker fiber and process and removes its cache", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { tmp, service, register } = yield* setup();
    const { declaration, resourceRoot } = yield* nodeWorkerDeclaration();
    const observed = yield* observedWorker(service, declaration);
    const registration = yield* Scope.fork(yield* Effect.scope, "sequential");
    const query = yield* register([observed.worker], registration, { resourceRoot });
    const cacheDirectory = yield* observed.started(projectId);
    const pid = yield* query(projectId, null, "project", "engine", "pid").pipe(
      Effect.flatMap(decodePid),
    );
    assert.doesNotThrow(() => process.kill(pid, 0));
    assert.isTrue(yield* fs.exists(path.join(cacheDirectory, "derived.json")));
    const projectDirectory = path.join(
      tmp,
      "cache",
      featureResourceDirectory(identity.pluginId, projectId),
    );
    assert.isTrue(cacheDirectory.startsWith(projectDirectory + path.sep));

    yield* publish({
      ...eventBase(projectId, "deleted", later),
      type: "project.deleted",
      payload: { projectId, deletedAt: later },
    });
    const stopped = yield* observed.stopped(projectId);
    assert.strictEqual(stopped.status, "stopped");
    assert.strictEqual(stopped.reason, "deleted");

    yield* barrier(tmp, "after-delete", observed.started);
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
    assert.deepEqual(statusesFor(service), []);
    assert.isFalse(yield* fs.exists(cacheDirectory));
    assert.isFalse(yield* fs.exists(projectDirectory));
    yield* Scope.close(registration, Exit.void);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("a project deleted while the plugin was off loses its cache at the next start", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // The host cleans up for plugins that are not loaded. It starts here only once this one is
    // loaded, so the plugin's own start has to remove the cache.
    const hostCleanup = yield* Deferred.make<void>();
    const { tmp, service, register } = yield* setup().pipe(
      Effect.provideService(ServerActivation, Deferred.await(hostCleanup)),
    );
    const observed = yield* observedWorker(service, { localId: "project", version: 1 });
    const scope = yield* Effect.scope;
    const first = yield* Scope.fork(scope, "sequential");
    yield* register([observed.worker], first);
    const cacheDirectory = yield* observed.started(projectId);
    yield* Scope.close(first, Exit.void);
    assert.isTrue(yield* fs.exists(path.join(cacheDirectory, "derived.json")));

    yield* publish({
      ...eventBase(projectId, "deleted-offline", later),
      type: "project.deleted",
      payload: { projectId, deletedAt: later },
    });
    yield* register([observed.worker], yield* Scope.fork(scope, "sequential"));
    yield* Deferred.succeed(hostCleanup, undefined);
    yield* barrier(tmp, "after-offline-delete", observed.started);
    assert.isFalse(yield* fs.exists(cacheDirectory));
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("deleting a project removes the caches of plugins that are not loaded", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tmp = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-worker-unloaded-" }),
    );
    const cache = path.join(tmp, "cache");
    const earlier = ProjectId.make("project:deleted-while-stopped");
    // Long ids span nested directories, so this project's cache sits inside the deleted one's.
    const longer = ProjectId.make(`${"l".repeat(125)}-kept`);
    const prefix = ProjectId.make("l".repeat(125));
    // The first plugin id is a complete directory prefix of the second.
    const pluginIds = ["p".repeat(125), `${"p".repeat(125)}/nested`, "test/disabled"];
    const cacheFile = (pluginId: string, id: ProjectId) =>
      path.join(cache, featureResourceDirectory(pluginId, id), "plugin", "worker", "map.json");
    const remaining = Effect.fnUntraced(function* (id: ProjectId) {
      const found = yield* Effect.forEach(pluginIds, (pluginId) =>
        fs.exists(cacheFile(pluginId, id)),
      );
      return found.filter(Boolean).length;
    });
    for (const id of [earlier, projectId, prefix, longer]) {
      yield* createProject(id, path.join(tmp, `root-${id.slice(-12).replaceAll(":", "-")}`));
      for (const pluginId of pluginIds) {
        const file = cacheFile(pluginId, id);
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "{}");
      }
    }
    const remove = (id: ProjectId) =>
      publish({
        ...eventBase(id, `deleted:${id}`, later),
        type: "project.deleted",
        payload: { projectId: id, deletedAt: later },
      });
    const removed = yield* Queue.unbounded<string>();
    const files = FileSystem.FileSystem.of({
      ...fs,
      remove: (target, options) =>
        fs.remove(target, options).pipe(Effect.tap(() => Queue.offer(removed, target))),
    });
    /** Waits until each plugin has dropped the project. */
    const gone = Effect.fnUntraced(function* (id: ProjectId) {
      const waiting = new Set(
        pluginIds.map((pluginId) =>
          path.join(cache, featureResourceDirectory(pluginId, id), "plugin"),
        ),
      );
      while (waiting.size > 0) waiting.delete(yield* Queue.take(removed));
      assert.equal(yield* remaining(id), 0);
    });

    yield* remove(earlier);
    yield* Layer.build(ProjectWorkers.layerFromCacheRoot(cache)).pipe(
      Effect.provideService(FileSystem.FileSystem, files),
    );
    yield* gone(earlier);
    assert.equal(yield* remaining(projectId), pluginIds.length);

    yield* remove(prefix);
    yield* gone(prefix);
    assert.equal(yield* remaining(projectId), pluginIds.length);
    assert.equal(yield* remaining(longer), pluginIds.length);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live(
  "archiving the project stops a worker that excludes archives, and unarchiving resumes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { tmp, service, register } = yield* setup();
      const observed = yield* observedWorker(service, { localId: "project", version: 1 });
      const registration = yield* Scope.make("sequential");
      yield* register([observed.worker], registration);
      const cacheDirectory = yield* observed.started(projectId);
      const [running] = statusesFor(service);
      assert.strictEqual(running?.status, "running");

      yield* publish({
        ...eventBase(projectId, "archived", later),
        type: "project.meta-updated",
        payload: { projectId, archivedAt: later, updatedAt: later },
      });
      const stopped = yield* observed.stopped(projectId);
      assert.strictEqual(stopped.status, "stopped");
      assert.strictEqual(stopped.reason, "archived");

      yield* barrier(tmp, "after-archive", observed.started);
      assert.deepEqual(statusesFor(service), []);
      // Archiving is reversible, so the derived cache survives it.
      assert.isTrue(yield* fs.exists(path.join(cacheDirectory, "derived.json")));

      observed.reset(projectId);
      yield* publish({
        ...eventBase(projectId, "unarchived", later),
        type: "project.meta-updated",
        payload: { projectId, archivedAt: null, updatedAt: later },
      });
      assert.strictEqual(yield* observed.started(projectId), cacheDirectory);
      const [resumed] = statusesFor(service);
      assert.strictEqual(resumed?.status, "running");
      assert.notStrictEqual(resumed?.generation, running?.generation);
      yield* Scope.close(registration, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(services)),
);

/** Workers that wait for the others inside their own run, and what each of them was told. */
const waitingWorker = Effect.fn("FeatureProjectWorkersLifecycleTest.waitingWorker")(function* (
  declaration: Partial<FeatureProjectWorkerDeclaration> = {},
  failing: () => ProjectId | undefined = () => undefined,
) {
  const begun: Array<string> = [];
  const waiting = yield* Queue.unbounded<string>();
  const told = yield* Queue.unbounded<{ readonly outcome: string; readonly begun: number }>();
  const worker: FeatureProjectWorkerImplementation = {
    declaration: { localId: "project", version: 1, ...declaration },
    run: Effect.gen(function* () {
      const { project, projectsStarted } = yield* FeatureProjectWorker;
      if (project.projectId === failing()) return yield* new RunFailed({ run: 1 });
      begun.push(project.projectId);
      yield* Queue.offer(waiting, project.projectId).pipe(
        Effect.andThen(projectsStarted ?? Effect.die("missing")),
        Effect.as("everyone"),
        Effect.catch((error) => Effect.succeed(error.reason)),
        Effect.flatMap((outcome) => Queue.offer(told, { outcome, begun: begun.length })),
        // A plugin may not let itself be interrupted here, and must not hold up a shutdown.
        Effect.uninterruptible,
      );
      return yield* Effect.never;
    }),
  };
  return { worker, begun, told, waiting: (count: number) => Queue.takeN(waiting, count) };
});

const startupProjects = Effect.fn("FeatureProjectWorkersLifecycleTest.startupProjects")(function* (
  tmp: string,
  ...names: ReadonlyArray<string>
) {
  const path = yield* Path.Path;
  const ids = names.map((name) => ProjectId.make(`project:startup-${name}`));
  for (const [index, id] of ids.entries()) yield* createProject(id, path.join(tmp, names[index]!));
  return ids;
});

/** Holds a project's inventory, which T3 reads before it starts that project's worker. */
const heldInventory = Effect.fn("FeatureProjectWorkersLifecycleTest.heldInventory")(function* () {
  const reached = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  let held: ProjectId | undefined;
  const wrapRepositories: RepositoriesWrapper = (real) => ({
    ...real,
    projectInventory: (project) =>
      project.projectId === held
        ? Deferred.succeed(reached, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(real.projectInventory(project)),
          )
        : real.projectInventory(project),
  });
  return { reached, release, wrapRepositories, hold: (id: ProjectId) => void (held = id) };
});

it.live.each(["failed", "retry", "recheck", "missing"] as const)(
  "settles scoped worker startup after a %s inventory",
  (mode) =>
    Effect.gen(function* () {
      let affected: ProjectId | undefined;
      let calls = 0;
      const unavailable = Effect.fail(
        new ProjectRepositories.FeatureProjectRepositoryError({ reason: "unavailable" }),
      );
      const { tmp, register } = yield* setup(undefined, (real) => ({
        ...real,
        projectInventory: (row, scoped) =>
          Effect.suspend(() => {
            if (row.projectId !== affected) return real.projectInventory(row, scoped);
            calls++;
            if (mode === "failed" || (mode === "retry" && calls === 1)) return unavailable;
            return real
              .projectInventory(row, scoped)
              .pipe(
                Effect.map((value) =>
                  mode === "recheck" && calls === 1 ? { ...value, verify: unavailable } : value,
                ),
              );
          }),
      }));
      [affected] = yield* startupProjects(tmp, "affected");
      if (mode === "missing") {
        const path = yield* Path.Path;
        yield* (yield* FileSystem.FileSystem).remove(path.join(tmp, "affected"), {
          recursive: true,
        });
      }
      const { worker, told } = yield* waitingWorker({ restart: { attempts: 1, delayMs: 100 } });
      const registration = yield* Scope.fork(yield* Effect.scope, "sequential");
      yield* register([worker], registration, { projectFolder: true });
      const result = yield* Queue.take(told).pipe(Effect.timeout("3 seconds"));
      assert.deepEqual(
        result,
        mode === "failed"
          ? { outcome: "unavailable", begun: 1 }
          : { outcome: "everyone", begun: 2 },
      );
      assert.strictEqual(calls, mode === "missing" ? 1 : 2);
      yield* Scope.close(registration, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live(
  "keeps scoped worker metadata live and redacts unavailable checkouts without losing history",
  () =>
    Effect.gen(function* () {
      let checkoutReads = 0;
      const { tmp, register } = yield* setup(undefined, (real) => ({
        ...real,
        projectInventory: (...args) =>
          real.projectInventory(...args).pipe(
            Effect.map((inventory) => ({
              ...inventory,
              checkouts: (paths) => {
                checkoutReads++;
                return inventory.checkouts(paths);
              },
            })),
          ),
      }));
      const started = yield* Queue.unbounded<FeatureProjectWorker["Service"]>();
      const worker = {
        declaration: { localId: "project", version: 1, includeArchived: true },
        run: Effect.gen(function* () {
          yield* Queue.offer(started, yield* FeatureProjectWorker);
          return yield* Effect.never;
        }),
      };
      const registration = yield* Scope.fork(yield* Effect.scope, "sequential");
      yield* register([worker], registration, { projectFolder: true });
      const first = yield* Queue.take(started);
      yield* publish({
        ...eventBase(projectId, "renamed", later),
        type: "project.meta-updated",
        payload: { projectId, title: "Renamed", archivedAt: later, updatedAt: later },
      });
      yield* startupProjects(tmp, "barrier");
      yield* Queue.take(started);
      assert.strictEqual(first.project.title, "Renamed");
      assert.strictEqual(first.project.archived, true);
      const threadId = ThreadId.make("thread:missing");
      const thread = makeThread(threadId, DateTime.makeUnsafe(at), {
        projectId,
        worktreePath: (yield* Path.Path).join(tmp, "gone"),
        branch: "topic",
      });
      yield* (yield* ProjectionStore.ProjectionStoreV2).apply(
        threadCreatedEvent("missing", thread),
      );
      assert.deepEqual(yield* first.worktrees({ checkouts: false }), {
        items: [{ threadId, archived: false }],
        complete: true,
      });
      assert.strictEqual(checkoutReads, 0);
      assert.deepEqual(yield* first.worktrees({}), {
        items: [
          {
            threadId,
            archived: false,
            worktreePath: null,
            branch: null,
            checkoutUnavailable: true,
            repositories: [],
          },
        ],
        complete: true,
      });
      yield* Scope.close(registration, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("tells waiting workers when every existing project's worker has begun", () =>
  Effect.gen(function* () {
    const held = yield* heldInventory();
    const { tmp, register } = yield* setup(undefined, held.wrapRepositories);
    const [archived, slow] = yield* startupProjects(tmp, "archived", "slow");
    yield* archive(slow!, later);
    yield* archive(archived!, later);
    held.hold(slow!);
    const { worker, begun, told, waiting } = yield* waitingWorker({ includeArchived: true });
    const registration = yield* Scope.fork(yield* Effect.scope, "sequential");
    yield* register([worker], registration);
    yield* Deferred.await(held.reached);
    // The others wait in their own run, and the last one is not here yet.
    yield* waiting(2);
    assert.notInclude(begun, slow!);
    assert.strictEqual(yield* Queue.size(told), 0);
    yield* Deferred.succeed(held.release, undefined);
    for (const answer of yield* Queue.takeN(told, 3))
      assert.deepEqual(answer, { outcome: "everyone", begun: 3 });

    // It stays completed for a project added later.
    yield* startupProjects(tmp, "later");
    assert.deepEqual(yield* Queue.take(told), { outcome: "everyone", begun: 4 });
    yield* Scope.close(registration, Exit.void);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("waits for no worker T3 will not start", () =>
  Effect.gen(function* () {
    const held = yield* heldInventory();
    const { tmp, register } = yield* setup(undefined, held.wrapRepositories);
    const [archived, deleted, slow] = yield* startupProjects(tmp, "archived", "deleted", "slow");
    yield* archive(archived!, later);
    yield* publish({
      ...eventBase(deleted!, "startup:deleted", later),
      type: "project.deleted",
      payload: { projectId: deleted!, deletedAt: later },
    });
    held.hold(slow!);
    const { worker, told } = yield* waitingWorker();
    const registration = yield* Scope.fork(yield* Effect.scope, "sequential");
    yield* register([worker], registration);
    yield* Deferred.await(held.reached);
    yield* Deferred.succeed(held.release, undefined);
    for (const answer of yield* Queue.takeN(told, 2))
      assert.deepEqual(answer, { outcome: "everyone", begun: 2 });
    yield* Scope.close(registration, Exit.void);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

/** Fails to bind one project's resources, so its run never begins, however often it is retried. */
const unbindable =
  (refused: () => ProjectId | undefined, attempts: () => void): PrepareWrapper =>
  (real) => ({
    ...real,
    prepare: (...input) =>
      real.prepare(...input).pipe(
        Effect.map((prepared) => ({
          ...prepared,
          bind: (...bound: Parameters<typeof prepared.bind>) => {
            if (bound[0].project.projectId === refused()) {
              attempts();
              throw new Error("Resources could not be bound.");
            }
            return prepared.bind(...bound);
          },
        })),
      ),
  });

it.live("does not call everyone here when a worker could never begin", () =>
  Effect.gen(function* () {
    let refused: ProjectId | undefined;
    let attempts = 0;
    const { tmp, register } = yield* setup(
      unbindable(
        () => refused,
        () => void (attempts += 1),
      ),
    );
    [refused] = yield* startupProjects(tmp, "unbindable");
    const { worker, told } = yield* waitingWorker({ restart: { attempts: 1, delayMs: 100 } });
    const registration = yield* Scope.fork(yield* Effect.scope, "sequential");
    yield* register([worker], registration);
    // Told only once it has been given up, and nothing about which project it was.
    assert.deepEqual(yield* Queue.take(told), { outcome: "unavailable", begun: 1 });
    assert.strictEqual(attempts, 2);
    yield* Scope.close(registration, Exit.void);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("stops waiting for a deleted project, and waits for a moved one's new worker", () =>
  Effect.gen(function* () {
    for (const how of ["deleted", "moved"] as const) {
      yield* Effect.gen(function* () {
        let refused: ProjectId | undefined;
        const attempted = yield* Deferred.make<void>();
        const held = yield* heldInventory();
        const { tmp, register } = yield* setup(
          unbindable(
            () => refused,
            () => Deferred.doneUnsafe(attempted, Exit.void),
          ),
          held.wrapRepositories,
        );
        const [id] = yield* startupProjects(tmp, "unbindable");
        refused = id;
        // It would be tried again long after this test.
        const { worker, told, waiting } = yield* waitingWorker({
          restart: { attempts: 1, delayMs: 30_000 },
        });
        const registration = yield* Scope.fork(yield* Effect.scope, "sequential");
        yield* register([worker], registration);
        yield* Deferred.await(attempted);
        yield* waiting(1);
        assert.strictEqual(yield* Queue.size(told), 0);
        if (how === "deleted") {
          yield* publish({
            ...eventBase(id!, "startup:deleted-later", later),
            type: "project.deleted",
            payload: { projectId: id!, deletedAt: later },
          });
        } else {
          const path = yield* Path.Path;
          const root = path.join(tmp, "moved");
          yield* repository(root);
          refused = undefined;
          held.hold(id!);
          yield* publish({
            ...eventBase(id!, "startup:moved", later),
            type: "project.meta-updated",
            payload: { projectId: id!, workspaceRoot: root, updatedAt: later },
          });
          yield* Deferred.await(held.reached);
          assert.strictEqual(yield* Queue.size(told), 0);
          yield* Deferred.succeed(held.release, undefined);
        }
        assert.deepEqual(yield* Queue.take(told), {
          outcome: "everyone",
          begun: how === "deleted" ? 1 : 2,
        });
        yield* Scope.close(registration, Exit.void);
      }).pipe(Effect.scoped, Effect.provide(services));
    }
  }),
);

it.live("does not wait for a project deleted while T3 is still preparing it", () =>
  Effect.gen(function* () {
    let refused: ProjectId | undefined;
    const held = yield* heldInventory();
    const { tmp, register } = yield* setup(
      unbindable(
        () => refused,
        () => undefined,
      ),
      held.wrapRepositories,
    );
    const [id] = yield* startupProjects(tmp, "leaving");
    held.hold(id!);
    // Even with a worker that can never begin and would be tried again long after this test.
    refused = id;
    const { worker, told } = yield* waitingWorker({ restart: { attempts: 1, delayMs: 30_000 } });
    const registration = yield* Scope.fork(yield* Effect.scope, "sequential");
    yield* register([worker], registration);
    yield* Deferred.await(held.reached);
    yield* publish({
      ...eventBase(id!, "startup:deleted-while-held", later),
      type: "project.deleted",
      payload: { projectId: id!, deletedAt: later },
    });
    yield* Deferred.succeed(held.release, undefined);
    assert.deepEqual(yield* Queue.take(told), { outcome: "everyone", begun: 1 });
    yield* Scope.close(registration, Exit.void);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("counts a worker that began and then failed", () =>
  Effect.gen(function* () {
    const { tmp, register } = yield* setup();
    const [failing] = yield* startupProjects(tmp, "failing");
    const { worker, told } = yield* waitingWorker(
      { restart: { attempts: 0, delayMs: 100 } },
      () => failing,
    );
    const registration = yield* Scope.fork(yield* Effect.scope, "sequential");
    yield* register([worker], registration);
    assert.deepEqual(yield* Queue.take(told), { outcome: "everyone", begun: 1 });
    yield* Scope.close(registration, Exit.void);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live.each(["start-up fails", "the plugin is taken back"] as const)(
  "ends the wait when %s",
  (how) =>
    Effect.gen(function* () {
      const held = yield* heldInventory();
      const broken: RepositoriesWrapper = (real) => {
        const wrapped = held.wrapRepositories(real);
        return {
          ...wrapped,
          projectInventory: (project, ...rest) =>
            wrapped
              .projectInventory(project, ...rest)
              .pipe(
                Effect.tap(() =>
                  how === "start-up fails" && project.projectId.includes("slow")
                    ? Effect.die("The inventory broke.")
                    : Effect.void,
                ),
              ),
        };
      };
      yield* Effect.gen(function* () {
        const { tmp, service, register } = yield* setup(undefined, broken);
        const [slow] = yield* startupProjects(tmp, "slow");
        held.hold(slow!);
        const { worker, told, waiting } = yield* waitingWorker({
          restart: { attempts: 0, delayMs: 100 },
        });
        const registration = yield* Scope.fork(yield* Effect.scope, "sequential");
        yield* register([worker], registration);
        yield* Deferred.await(held.reached);
        yield* waiting(1);
        assert.strictEqual(yield* Queue.size(told), 0);
        if (how === "the plugin is taken back") yield* Scope.close(registration, Exit.void);
        else yield* Deferred.succeed(held.release, undefined);
        assert.deepEqual(yield* Queue.take(told), { outcome: "unavailable", begun: 1 });
        yield* Scope.close(registration, Exit.void);
        assert.deepEqual(service.statuses(), []);
      }).pipe(Effect.scoped, Effect.provide(services));
    }),
);

it.live("starts no worker and leaves nobody waiting when the plugin is never published", () =>
  Effect.gen(function* () {
    const { register, service } = yield* setup();
    const { worker, begun } = yield* waitingWorker();
    const registration = yield* Scope.fork(yield* Effect.scope, "sequential");
    yield* register([worker], registration, { awaitReady: Effect.never });
    yield* Scope.close(registration, Exit.void);
    assert.deepEqual([begun, service.statuses()], [[], []]);
  }).pipe(Effect.scoped, Effect.provide(services)),
);
