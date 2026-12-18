import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it, vi } from "@effect/vitest";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts";
import { FeatureProjectWorkerError } from "@t3tools/plugin-api/feature-project-workers";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as FeatureCheckoutIdentity from "./FeatureCheckoutIdentity.ts";
import * as FeatureProjectRepositories from "./FeatureProjectRepositories.ts";
import type { QueryProjectWorker } from "./FeatureProjectWorkers.ts";
import { makeThreadWorkerQuery } from "./FeatureWorkerInvocation.ts";

const environmentId = EnvironmentId.make("environment:worker-repository");
const projectId = ProjectId.make("project:worker-repository");
const threadId = ThreadId.make("thread:worker-repository");
const scope = { environmentId, projectId, threadId };
const at = "2026-11-01T00:00:00.000Z";
const workerId = "worker";
const resourceId = "resource";
const request = { query: "example" };
const reply = { matches: ["result"] };

const dependencies = Layer.mergeAll(
  Layer.mergeAll(ProjectStore.layer, ProjectionStore.layer, TaskFolderStore.layer).pipe(
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provide(NodeCrypto.layerDigest),
  ),
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  }),
  VcsProcess.layer,
).pipe(Layer.provideMerge(NodeServices.layer));
const testLayer = Layer.mergeAll(
  FeatureProjectRepositories.layer,
  FeatureCheckoutIdentity.layer,
).pipe(Layer.provideMerge(dependencies));

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcs = yield* VcsProcess.VcsProcess;
  const platform = yield* HostProcess.Platform;
  const spawnCwd = yield* HostProcess.WorkingDirectory;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const checkouts = yield* FeatureCheckoutIdentity.FeatureCheckoutIdentity;
  const repositories = yield* FeatureProjectRepositories.FeatureProjectRepositories;

  const initRepository = Effect.fn("test.workerRepository.init")(function* (root: string) {
    yield* fs.makeDirectory(root);
    yield* vcs.run({
      operation: "test.workerRepository.init",
      command: "git",
      cwd: root,
      spawnCwd,
      args: ["-C", root, "init", "--template=", "-b", "main"],
      env: {
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: platform === "win32" ? "NUL" : "/dev/null",
      },
    });
  });

  const tmp = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-feature-worker-repository-" }),
  );
  const workspaceRoot = path.join(tmp, "primary");
  const trackedRoot = path.join(tmp, "tracked");
  yield* initRepository(workspaceRoot);
  yield* initRepository(trackedRoot);
  yield* projects.apply({
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    sequence: 1,
    eventId: EventId.make("event:worker-repository:project"),
    type: "project.created",
    payload: {
      projectId,
      title: "Primary project",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      trackedFolders: [{ path: trackedRoot, name: "Tracked repository" }],
      createdAt: at,
      updatedAt: at,
    },
  });
  const thread = makeThread(threadId, DateTime.makeUnsafe(at), { projectId, worktreePath: null });
  yield* threads.apply(threadCreatedEvent("event:worker-repository:thread", thread));
  const available = yield* repositories.threadRepositories({ scope, threadCheckoutOnly: false });
  const tracked = available.find(({ root }) => root === trackedRoot);
  assert.isDefined(tracked);
  assert.match(tracked.id, /^[a-f0-9]{64}\.[a-f0-9]{64}$/u);

  return {
    trackedRoot,
    repositoryId: tracked.id,
    replaceTrackedCheckout: fs
      .rename(trackedRoot, path.join(tmp, "retired-tracked"))
      .pipe(Effect.andThen(initRepository(trackedRoot)), Effect.orDie),
    makeQuery: (query: QueryProjectWorker) =>
      makeThreadWorkerQuery({
        query,
        scope,
        workspaceRoot,
        worktreePath: thread.worktreePath,
        verifyScope: Effect.void,
        checkouts,
        repositories,
      }),
  };
});

function assertUnavailable(error: FeatureProjectWorkerError) {
  assert.instanceOf(error, FeatureProjectWorkerError);
  assert.equal(error.reason, "unavailable");
}

it.live(
  "discards the worker reply if the selected tracked repository is replaced during the call",
  () =>
    Effect.gen(function* () {
      const { makeQuery, repositoryId, replaceTrackedCheckout, trackedRoot } = yield* fixture;
      const worker = vi.fn<QueryProjectWorker>(() => replaceTrackedCheckout.pipe(Effect.as(reply)));
      const query = makeQuery(worker);

      assertUnavailable(yield* Effect.flip(query(workerId, resourceId, request, repositoryId)));
      expect(worker).toHaveBeenCalledExactlyOnceWith(
        projectId,
        null,
        workerId,
        resourceId,
        request,
        trackedRoot,
      );
    }).pipe(Effect.provide(testLayer)),
);

it.live("returns the worker reply for an unchanged tracked repository", () =>
  Effect.gen(function* () {
    const { makeQuery, repositoryId, trackedRoot } = yield* fixture;
    const worker = vi.fn<QueryProjectWorker>(() => Effect.succeed(reply));
    const query = makeQuery(worker);

    expect(yield* query(workerId, resourceId, request, repositoryId)).toBe(reply);
    expect(worker).toHaveBeenCalledExactlyOnceWith(
      projectId,
      null,
      workerId,
      resourceId,
      request,
      trackedRoot,
    );
  }).pipe(Effect.provide(testLayer)),
);

it.live("rejects malformed repository IDs before calling the worker", () =>
  Effect.gen(function* () {
    const { makeQuery } = yield* fixture;
    const worker = vi.fn<QueryProjectWorker>(() => Effect.succeed(reply));
    const query = makeQuery(worker);

    for (const id of ["not-an-id", 42 as unknown as string]) {
      assertUnavailable(yield* Effect.flip(query(workerId, resourceId, request, id)));
    }
    expect(worker).not.toHaveBeenCalled();
  }).pipe(Effect.provide(testLayer)),
);

it.live(
  "rejects unknown repository IDs and mismatched checkout suffixes before calling the worker",
  () =>
    Effect.gen(function* () {
      const { makeQuery, repositoryId } = yield* fixture;
      const worker = vi.fn<QueryProjectWorker>(() => Effect.succeed(reply));
      const query = makeQuery(worker);
      const wrongSuffix = repositoryId.slice(0, -1) + (repositoryId.endsWith("a") ? "b" : "a");

      for (const id of ["a".repeat(64) + "." + "b".repeat(64), wrongSuffix]) {
        assertUnavailable(yield* Effect.flip(query(workerId, resourceId, request, id)));
      }
      expect(worker).not.toHaveBeenCalled();
    }).pipe(Effect.provide(testLayer)),
);
