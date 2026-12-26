import * as NodeNet from "node:net";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import { EnvironmentId, EventId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  FeatureProjectWorker,
  type FeatureProjectWorkerDeclaration,
} from "@t3tools/plugin-api/feature-project-workers";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
import type { FeatureState } from "@t3tools/plugin-api/feature-state";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as CheckoutIdentity from "./FeatureCheckoutIdentity.ts";
import * as ProjectRepositories from "./FeatureProjectRepositories.ts";
import * as ProjectWorkers from "./FeatureProjectWorkers.ts";
import * as WorkerResources from "./FeatureWorkerResources.ts";

const environmentId = EnvironmentId.make("environment:worker-routing");
const projectA = ProjectId.make("project:worker-routing-a");
const projectB = ProjectId.make("project:worker-routing-b");
const at = "2026-11-01T00:00:00.000Z";
const identity = {
  pluginId: "tracedecay/workspace",
  releaseId: "tracedecay-v36",
  hostApiVersion: "1",
};
const state: FeatureState["Service"] = {
  get snapshot(): never {
    throw new Error("Project worker routing tests use no feature state.");
  },
};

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
  WorkerResources.layer,
  ProjectRepositories.layer,
  CheckoutIdentity.layer,
).pipe(Layer.provideMerge(dependencies));

const git = Effect.fn("FeatureProjectWorkersRoutingTest.git")(function* (
  cwd: string,
  ...args: ReadonlyArray<string>
) {
  const vcs = yield* VcsProcess.VcsProcess;
  return yield* vcs.run({
    operation: "test.project-worker-routing",
    command: "git",
    cwd,
    spawnCwd: yield* HostProcess.WorkingDirectory,
    args: ["-C", cwd, "-c", "core.hooksPath=.", ...args],
    env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
});

const repository = Effect.fn("FeatureProjectWorkersRoutingTest.repository")(function* (
  root: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.join(root, "src"), { recursive: true });
  yield* fs.writeFileString(path.join(root, "src", "index.ts"), `export const root = "${root}";\n`);
  yield* git(root, "init", "--template=", "-b", "main");
  yield* git(root, "add", ".");
  yield* git(
    root,
    "-c",
    "user.name=Routing",
    "-c",
    "user.email=routing@example.test",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "-m",
    "initial",
  );
});

/**
 * Records every launch in `log`, then answers each request with the project its launch envelope
 * named and the checkout the request named, so a crossed route shows up in the reply.
 */
const echoWorker = (log: string, port: number) => `
import { connect } from "node:net";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
let envelope;
for await (const line of createInterface({ input: process.stdin })) {
  if (envelope === undefined) {
    envelope = JSON.parse(line);
    appendFileSync(${JSON.stringify(log)}, JSON.stringify({ projectId: envelope.project.projectId, pid: process.pid }) + "\\n");
    continue;
  }
  const frame = JSON.parse(line);
  if (frame.input === "hang") {
    connect(${port}, "127.0.0.1").end();
    continue;
  }
  const value = {
    projectId: envelope.project.projectId,
    workspaceRoot: envelope.project.workspaceRoot,
    worktreePath: frame.worktreePath,
    repositoryRoot: frame.repositoryRoot ?? null,
    cwd: process.cwd(),
    pid: process.pid,
    input: frame.input,
  };
  process.stdout.write(JSON.stringify({ id: frame.id, value }) + "\\n");
}
`;

const Reply = Schema.Struct({
  projectId: Schema.String,
  workspaceRoot: Schema.String,
  worktreePath: Schema.NullOr(Schema.String),
  repositoryRoot: Schema.NullOr(Schema.String),
  cwd: Schema.String,
  pid: Schema.Number,
  input: Schema.Unknown,
});
const decodeReply = Schema.decodeUnknownEffect(Reply);
const Launch = Schema.Struct({ projectId: Schema.String, pid: Schema.Number });
const decodeLaunch = Schema.decodeUnknownEffect(Schema.fromJsonString(Launch));

const projectEvent = Effect.fn("FeatureProjectWorkersRoutingTest.projectEvent")(function* (
  event: OrchestrationEventStore.UnsequencedProjectEvent,
) {
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const stored = yield* events.appendProjectEvent(event);
  yield* projects.apply(stored);
  return stored;
});

const createProject = (projectId: ProjectId, workspaceRoot: string) =>
  projectEvent({
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    eventId: EventId.make(`event:${projectId}:created`),
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: `Routing ${projectId}`,
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: at,
      updatedAt: at,
    },
  });

/** Two projects whose Git repositories are siblings under one parent, both served by one worker. */
const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-routing-" }));
  const rootA = path.join(tmp, "project-a");
  const rootB = path.join(tmp, "project-b");
  yield* repository(rootA);
  yield* repository(rootB);
  yield* createProject(projectA, rootA);
  yield* createProject(projectB, rootB);

  const log = path.join(tmp, "launches.jsonl");
  const resourceRoot = path.join(tmp, "resources");
  const releaseDirectory = path.join(
    resourceRoot,
    featureResourceDirectory(identity.pluginId, identity.releaseId),
  );
  // The worker connects here once it has read a "hang" request.
  const hanging = yield* Deferred.make<void>();
  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeNet.Server>((resume) => {
      const listening = NodeNet.createServer((socket) => {
        socket.destroy();
        Deferred.doneUnsafe(hanging, Effect.void);
      });
      listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
    }),
    (listening) => Effect.sync(() => void listening.close()),
  );
  const source = echoWorker(log, (server.address() as NodeNet.AddressInfo).port);
  yield* fs.makeDirectory(releaseDirectory, { recursive: true });
  yield* fs.writeFileString(path.join(releaseDirectory, "echo.mjs"), source);
  const bytes = new TextEncoder().encode(source);
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const declaration: FeatureProjectWorkerDeclaration = {
    localId: "project",
    version: 1,
    restart: { attempts: 1, delayMs: 100 },
    resources: [
      {
        localId: "engine",
        kind: "node-worker",
        protocol: "query-v1",
        path: "echo.mjs",
        sha256: yield* digest.digestHex(Digest.sha256, bytes),
        size: bytes.byteLength,
        platforms: [platform as "darwin" | "linux" | "win32"],
        architectures: [architecture as "arm64" | "x64"],
        maxInputBytes: 4096,
        maxFrameBytes: 4096,
      },
    ],
  };

  // Each project's worker reports when the supervisor stops it, the milestone deletion waits on.
  const stopped = new Map([
    [projectA, yield* Deferred.make<void>()],
    [projectB, yield* Deferred.make<void>()],
  ]);
  const started = yield* Queue.unbounded<string>();
  const exits = yield* Queue.unbounded<void>();
  const run = Effect.gen(function* () {
    const { project } = yield* FeatureProjectWorker;
    yield* Queue.offer(started, project.projectId);
    const ended = project.projectId === projectA ? Queue.take(exits) : Effect.never;
    return yield* ended.pipe(
      Effect.onInterrupt(() => Deferred.succeed(stopped.get(project.projectId)!, undefined)),
    );
  });
  const workers = yield* Layer.build(ProjectWorkers.layerFromCacheRoot(path.join(tmp, "cache")));
  const service = yield* ProjectWorkers.FeatureProjectWorkers.pipe(Effect.provide(workers));
  const registration = yield* Scope.make("sequential");
  const query = yield* service
    .register({
      ...identity,
      workers: [{ declaration, run }],
      resourceRoot,
      state,
      isCurrent: () => true,
    })
    .pipe(Scope.provide(registration));
  const launches = Effect.gen(function* () {
    if (!(yield* fs.exists(log))) return [];
    const lines = (yield* fs.readFileString(log)).split("\n").filter((line) => line !== "");
    return yield* Effect.forEach(lines, (line) => decodeLaunch(line));
  });
  const ask = (
    projectId: ProjectId,
    worktreePath: string | null,
    input: string,
    repositoryRoot?: string,
  ) =>
    query(projectId, worktreePath, "project", "engine", input, repositoryRoot).pipe(
      Effect.flatMap(decodeReply),
    );
  return {
    tmp,
    rootA,
    rootB,
    query,
    ask,
    registration,
    launches,
    stopped,
    started,
    exits,
    hanging,
  };
});

it.live("each project's query reaches only that project's own worker process", () =>
  Effect.gen(function* () {
    const { rootA, rootB, ask, registration, launches } = yield* setup;
    const a = yield* ask(projectA, rootA, "a", rootA);
    const b = yield* ask(projectB, null, "b", rootB);
    assert.deepInclude(a, {
      projectId: projectA,
      workspaceRoot: rootA,
      worktreePath: rootA,
      repositoryRoot: rootA,
      cwd: rootA,
      input: "a",
    });
    assert.deepInclude(b, {
      projectId: projectB,
      workspaceRoot: rootB,
      worktreePath: null,
      repositoryRoot: rootB,
      cwd: rootB,
      input: "b",
    });
    assert.notStrictEqual(a.pid, b.pid);
    // A second query reuses each project's own session rather than the other project's.
    assert.strictEqual((yield* ask(projectA, null, "a2")).pid, a.pid);
    assert.strictEqual((yield* ask(projectB, null, "b2")).pid, b.pid);
    assert.deepEqual(
      [...(yield* launches)].sort((x, y) => x.projectId.localeCompare(y.projectId)),
      [
        { projectId: projectA, pid: a.pid },
        { projectId: projectB, pid: b.pid },
      ],
    );
    yield* Scope.close(registration, Exit.void);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("interleaved concurrent queries for two projects never cross", () =>
  Effect.gen(function* () {
    const { rootA, rootB, ask, registration } = yield* setup;
    const requests = Array.from({ length: 24 }, (_, index) => {
      const owner = index % 2 === 0 ? projectA : projectB;
      const root = owner === projectA ? rootA : rootB;
      return { owner, root, input: `${owner}#${index}` };
    });
    const replies = yield* Effect.forEach(
      requests,
      (request) => ask(request.owner, request.root, request.input, request.root),
      { concurrency: "unbounded" },
    );
    const pids = new Map<string, Set<number>>();
    replies.forEach((reply, index) => {
      const request = requests[index]!;
      assert.deepInclude(reply, {
        projectId: request.owner,
        workspaceRoot: request.root,
        worktreePath: request.root,
        repositoryRoot: request.root,
        cwd: request.root,
        input: request.input,
      });
      pids.set(request.owner, (pids.get(request.owner) ?? new Set()).add(reply.pid));
    });
    const [pidA] = pids.get(projectA)!;
    const [pidB] = pids.get(projectB)!;
    assert.strictEqual(pids.get(projectA)!.size, 1);
    assert.strictEqual(pids.get(projectB)!.size, 1);
    assert.notStrictEqual(pidA, pidB);
    yield* Scope.close(registration, Exit.void);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("a restarted worker fails its pending query and serves the next from a new process", () =>
  Effect.gen(function* () {
    const { ask, registration, started, exits, hanging } = yield* setup;
    yield* Queue.takeN(started, 2);
    const before = yield* ask(projectA, null, "before");
    const pending = yield* ask(projectA, null, "hang").pipe(
      Effect.flip,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Deferred.await(hanging);
    yield* Queue.offer(exits, undefined);
    const failure = yield* Fiber.join(pending);
    assert.instanceOf(failure, ProjectWorkers.ProjectWorkersError);
    assert.strictEqual(failure.reason, "unavailable");

    assert.strictEqual(yield* Queue.take(started), projectA);
    const after = yield* ask(projectA, null, "after");
    assert.deepInclude(after, { projectId: projectA, input: "after" });
    assert.notStrictEqual(after.pid, before.pid);
    assert.throws(() => process.kill(before.pid, 0), /ESRCH/);
    yield* Scope.close(registration, Exit.void);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("a query naming an unknown project or worker is unavailable and spawns nothing", () =>
  Effect.gen(function* () {
    const { rootA, query, ask, registration, launches } = yield* setup;
    const unknownProject = yield* query(
      ProjectId.make("project:worker-routing-unknown"),
      null,
      "project",
      "engine",
      "x",
    ).pipe(Effect.flip);
    assert.instanceOf(unknownProject, ProjectWorkers.ProjectWorkersError);
    assert.strictEqual(unknownProject.reason, "unavailable");
    const unknownWorker = yield* query(projectA, rootA, "missing", "engine", "x").pipe(Effect.flip);
    assert.instanceOf(unknownWorker, ProjectWorkers.ProjectWorkersError);
    assert.strictEqual(unknownWorker.reason, "unavailable");
    // Another project's worker id is never borrowed: the worker id is keyed with its project.
    const crossKeyed = yield* query(
      projectA,
      rootA,
      `["${projectB}","project"]`,
      "engine",
      "x",
    ).pipe(Effect.flip);
    assert.strictEqual(crossKeyed.reason, "unavailable");
    assert.deepEqual(yield* launches, []);

    const a = yield* ask(projectA, null, "a");
    assert.strictEqual(a.projectId, projectA);
    assert.deepEqual(yield* launches, [{ projectId: projectA, pid: a.pid }]);
    yield* Scope.close(registration, Exit.void);
  }).pipe(Effect.scoped, Effect.provide(services)),
);

it.live("after project B is deleted its queries are unavailable while A still answers", () =>
  Effect.gen(function* () {
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const { rootA, rootB, ask, registration, launches, stopped } = yield* setup;
    const a = yield* ask(projectA, null, "a");
    const b = yield* ask(projectB, null, "b");

    const deleted = yield* projectEvent({
      aggregateKind: "project",
      aggregateId: projectB,
      occurredAt: at,
      eventId: EventId.make(`event:${projectB}:deleted`),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.deleted",
      payload: { projectId: projectB, deletedAt: at },
    });
    yield* events.publishCommitted([deleted]);
    // The supervisor marks B's entry inactive before it interrupts B's worker.
    yield* Deferred.await(stopped.get(projectB)!);

    const refused = yield* ask(projectB, null, "b-after", rootB).pipe(Effect.flip);
    assert.instanceOf(refused, ProjectWorkers.ProjectWorkersError);
    assert.strictEqual(refused.reason, "unavailable");

    const after = yield* ask(projectA, rootA, "a-after", rootA);
    assert.deepInclude(after, { projectId: projectA, workspaceRoot: rootA, input: "a-after" });
    assert.strictEqual(after.pid, a.pid);
    assert.isTrue(Option.isNone(yield* Deferred.poll(stopped.get(projectA)!)));
    // The refused query relaunched nothing for B.
    assert.deepEqual(
      (yield* launches).filter((launch) => launch.projectId === projectB),
      [{ projectId: projectB, pid: b.pid }],
    );
    yield* Scope.close(registration, Exit.void);
  }).pipe(Effect.scoped, Effect.provide(services)),
);
