import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it, rs } from "effect-rstest";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PluginOperationError } from "@t3tools/contracts/plugins";
import { FeatureProjectWorkerError } from "@t3tools/plugin-api/feature-project-workers";
import { FeatureResourceError } from "@t3tools/plugin-api/feature-resources";
import { FeatureServiceError } from "@t3tools/plugin-api/feature-services";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
import { ProjectWorkersError, type QueryProjectWorker } from "./FeatureProjectWorkers.ts";
import {
  makeProjectWorkerQueries,
  makeProjectWorktreeQueries,
  makeThreadWorkerQuery,
} from "./FeatureWorkerInvocation.ts";

const environmentId = EnvironmentId.make("environment:worker-repository");
const projectId = ProjectId.make("project:worker-repository");
const threadId = ThreadId.make("thread:worker-repository");
const zeroThreadProjectId = ProjectId.make("project:worker-repository-zero-thread");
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
  const taskFolders = yield* TaskFolderStore.TaskFolderStore;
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
  const zeroThreadRoot = path.join(tmp, "zero-thread");
  yield* initRepository(zeroThreadRoot);
  yield* projects.apply({
    aggregateKind: "project",
    aggregateId: zeroThreadProjectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    sequence: 2,
    eventId: EventId.make("event:worker-repository:zero-thread-project"),
    type: "project.created",
    payload: {
      projectId: zeroThreadProjectId,
      title: "Registered project without threads",
      workspaceRoot: zeroThreadRoot,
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

  const zeroThreadProject = Option.getOrThrow(yield* projects.get(zeroThreadProjectId));
  const onWorkerReply = rs.fn<(tooLarge: boolean) => void>();
  const makeProjectQueries = (
    query: QueryProjectWorker,
    verifyProject: Effect.Effect<ProjectStore.ProjectRow, FeatureServiceError> = Effect.succeed(
      zeroThreadProject,
    ),
    withholdOthers = false,
  ) =>
    makeProjectWorkerQueries({
      onWorkerReply,
      withholdOthers,
      query,
      project: zeroThreadProject,
      verifyProject,
      checkouts,
      repositories,
    });

  const runGit = Effect.fn("test.workerRepository.git")(function* (
    root: string,
    ...args: ReadonlyArray<string>
  ) {
    yield* vcs.run({
      operation: "test.workerRepository.git",
      command: "git",
      cwd: root,
      spawnCwd,
      args: ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args],
      env: {
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: platform === "win32" ? "NUL" : "/dev/null",
      },
    });
  });
  const worktreeRoot = path.join(tmp, "linked");

  return {
    /** A separate Git directory that explicitly names a different worktree. */
    separate: (root: string) =>
      Effect.gen(function* () {
        const store = path.join(tmp, "store-" + path.basename(root));
        yield* fs.rename(path.join(root, ".git"), store);
        yield* fs.writeFileString(path.join(root, ".git"), `gitdir: ${store}\n`);
        yield* runGit(root, "--git-dir", store, "config", "core.worktree", tmp);
      }).pipe(Effect.orDie),
    /** Points the folder at the store that `separate` left behind for another one. */
    pointAtStoreOf: (root: string, other: string) =>
      fs
        .writeFileString(
          path.join(root, ".git"),
          `gitdir: ${path.join(tmp, "store-" + path.basename(other))}\n`,
        )
        .pipe(Effect.orDie),
    workspaceRoot,
    recordForeignTask: (root: string) =>
      taskFolders.put({
        root,
        projectId: zeroThreadProjectId,
        projectRoot: zeroThreadRoot,
        anchor: root,
        projectPath: root,
        projectIsWorktree: true,
        repositories: [],
      }),
    trackedRoot,
    zeroThreadRoot,
    makeProjectQueries,
    zeroThreadProject,
    worktreeRoot,
    addWorktree: runGit(trackedRoot, "commit", "--allow-empty", "-m", "initial").pipe(
      Effect.andThen(runGit(trackedRoot, "worktree", "add", "-b", "linked", worktreeRoot)),
    ),
    replaceWorktree: runGit(trackedRoot, "worktree", "remove", worktreeRoot).pipe(
      Effect.andThen(runGit(trackedRoot, "worktree", "add", worktreeRoot, "linked")),
      Effect.orDie,
    ),
    makeWorktreeQueries: (
      query: QueryProjectWorker,
      verifyProject: Effect.Effect<ProjectStore.ProjectRow, FeatureServiceError> = Effect.succeed(
        zeroThreadProject,
      ),
    ) =>
      makeProjectWorktreeQueries({
        query,
        project: zeroThreadProject,
        verifyProject,
        repositories,
      }),
    replaceZeroThreadRoot: fs
      .rename(zeroThreadRoot, path.join(tmp, "retired-zero-thread"))
      .pipe(Effect.andThen(initRepository(zeroThreadRoot)), Effect.orDie),
    repositoryId: tracked.id,
    replaceTrackedCheckout: fs
      .rename(trackedRoot, path.join(tmp, "retired-tracked"))
      .pipe(Effect.andThen(initRepository(trackedRoot)), Effect.orDie),
    onWorkerReply,
    makeQuery: (
      query: QueryProjectWorker,
      worktreePath = thread.worktreePath,
      verifyScope: Effect.Effect<void, PluginOperationError> = Effect.void,
    ) =>
      makeThreadWorkerQuery({
        onWorkerReply,
        query,
        scope,
        workspaceRoot,
        worktreePath,
        verifyScope,
        checkouts,
        repositories,
      }),
  };
});

function assertUnavailable(error: FeatureProjectWorkerError) {
  assert.instanceOf(error, FeatureProjectWorkerError);
  assert.equal(error.reason, "unavailable");
}

it.live("withdraws a repository removed during the list", () =>
  Effect.gen(function* () {
    const { makeProjectQueries, zeroThreadProject } = yield* fixture;
    let first = true;
    const read = makeProjectQueries(
      () => Effect.die("unused"),
      Effect.sync(() => {
        const row = first ? zeroThreadProject : { ...zeroThreadProject, trackedFolders: [] };
        first = false;
        return row;
      }),
    );
    expect(yield* Effect.flip(read.readProjectRepositories)).toMatchObject({
      reason: "unavailable",
    });
  }).pipe(Effect.provide(testLayer)),
);

it.live(
  "discards the worker reply if the selected tracked repository is replaced during the call",
  () =>
    Effect.gen(function* () {
      const { makeQuery, repositoryId, replaceTrackedCheckout, trackedRoot } = yield* fixture;
      const worker = rs.fn<QueryProjectWorker>(() => replaceTrackedCheckout.pipe(Effect.as(reply)));
      const query = makeQuery(worker);

      assertUnavailable(yield* Effect.flip(query(workerId, resourceId, request, repositoryId)));
      expect(worker).toHaveBeenCalledExactlyOnceWith(
        projectId,
        null,
        workerId,
        resourceId,
        request,
        trackedRoot,
        expect.anything(),
        trackedRoot,
      );
      const verify = worker.mock.calls[0]?.[6];
      assert.isDefined(verify);
      const revoked = yield* Effect.flip(verify);
      assert.instanceOf(revoked, FeatureProjectWorkerError);
      assert.equal(revoked.reason, "unavailable");
    }).pipe(Effect.provide(testLayer)),
);

it.live("returns the worker reply for an unchanged tracked repository", () =>
  Effect.gen(function* () {
    const { makeQuery, repositoryId, trackedRoot } = yield* fixture;
    const worker = rs.fn<QueryProjectWorker>(() => Effect.succeed(reply));
    const query = makeQuery(worker);

    expect(yield* query(workerId, resourceId, request, repositoryId)).toBe(reply);
    expect(worker).toHaveBeenCalledExactlyOnceWith(
      projectId,
      null,
      workerId,
      resourceId,
      request,
      trackedRoot,
      expect.anything(),
      trackedRoot,
    );
    const verify = worker.mock.calls[0]?.[6];
    assert.isDefined(verify);
    expect(yield* verify).toBeUndefined();
  }).pipe(Effect.provide(testLayer)),
);

it.live("rejects malformed repository IDs before calling the worker", () =>
  Effect.gen(function* () {
    const { makeQuery } = yield* fixture;
    const worker = rs.fn<QueryProjectWorker>(() => Effect.succeed(reply));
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
      const worker = rs.fn<QueryProjectWorker>(() => Effect.succeed(reply));
      const query = makeQuery(worker);
      const wrongSuffix = repositoryId.slice(0, -1) + (repositoryId.endsWith("a") ? "b" : "a");

      for (const id of ["a".repeat(64) + "." + "b".repeat(64), wrongSuffix]) {
        assertUnavailable(yield* Effect.flip(query(workerId, resourceId, request, id)));
      }
      expect(worker).not.toHaveBeenCalled();
    }).pipe(Effect.provide(testLayer)),
);

function assertServiceUnavailable(error: FeatureServiceError) {
  assert.instanceOf(error, FeatureServiceError);
  assert.equal(error.reason, "unavailable");
}

it.live("reads a zero-thread project's root and registered repositories without a thread", () =>
  Effect.gen(function* () {
    const { makeProjectQueries, trackedRoot, zeroThreadRoot } = yield* fixture;
    const worker = rs.fn<QueryProjectWorker>(() => Effect.succeed(reply));
    const queries = makeProjectQueries(worker);

    const listed = yield* queries.readProjectRepositories;
    expect(listed.incomplete).toBeUndefined();
    expect(listed.map(({ name }) => name).toSorted()).toEqual(
      ["Registered project without threads", "Tracked repository"].toSorted(),
    );
    for (const { id } of listed) assert.match(id, /^[a-f0-9]{64}\.[a-f0-9]{64}$/u);
    const tracked = listed.find(({ name }) => name === "Tracked repository");
    assert.isDefined(tracked);

    expect(yield* queries.queryProjectRoot(workerId, resourceId, request)).toBe(reply);
    expect(yield* queries.queryProjectRepository(workerId, resourceId, request, tracked.id)).toBe(
      reply,
    );
    expect(worker.mock.calls).toEqual([
      [zeroThreadProjectId, null, workerId, resourceId, request, undefined, expect.anything()],
      [zeroThreadProjectId, null, workerId, resourceId, request, trackedRoot, expect.anything()],
    ]);
    for (const call of worker.mock.calls) {
      const verify = call[6];
      assert.isDefined(verify);
      expect(yield* verify).toBeUndefined();
    }
    // The listing never discloses a checkout path.
    expect(JSON.stringify(listed)).not.toContain(zeroThreadRoot);
  }).pipe(Effect.provide(testLayer)),
);

it.live("refuses thread-registered or unknown repository IDs in a project read", () =>
  Effect.gen(function* () {
    const { makeProjectQueries, repositoryId } = yield* fixture;
    const worker = rs.fn<QueryProjectWorker>(() => Effect.succeed(reply));
    const queries = makeProjectQueries(worker);

    // The thread's ID for the same folder belongs to another scope and selects nothing here.
    for (const id of [repositoryId, "a".repeat(64) + "." + "b".repeat(64), "bogus"]) {
      assertServiceUnavailable(
        yield* Effect.flip(queries.queryProjectRepository(workerId, resourceId, request, id)),
      );
    }
    expect(worker).not.toHaveBeenCalled();
  }).pipe(Effect.provide(testLayer)),
);

it.live("discards a project reply when the root or repository is replaced during the call", () =>
  Effect.gen(function* () {
    const { makeProjectQueries, replaceTrackedCheckout, replaceZeroThreadRoot } = yield* fixture;
    const listing = makeProjectQueries(() => Effect.succeed(reply));
    const tracked = (yield* listing.readProjectRepositories).find(
      ({ name }) => name === "Tracked repository",
    );
    assert.isDefined(tracked);

    const replacingRoot = makeProjectQueries(() => replaceZeroThreadRoot.pipe(Effect.as(reply)));
    assertServiceUnavailable(
      yield* Effect.flip(replacingRoot.queryProjectRoot(workerId, resourceId, request)),
    );
    const replacingRepository = makeProjectQueries(() =>
      replaceTrackedCheckout.pipe(Effect.as(reply)),
    );
    assertServiceUnavailable(
      yield* Effect.flip(
        replacingRepository.queryProjectRepository(workerId, resourceId, request, tracked.id),
      ),
    );
  }).pipe(Effect.provide(testLayer)),
);

it.live("refuses every project read once the admitted project changes", () =>
  Effect.gen(function* () {
    const { makeProjectQueries } = yield* fixture;
    const worker = rs.fn<QueryProjectWorker>(() => Effect.succeed(reply));
    const queries = makeProjectQueries(
      worker,
      Effect.fail(new FeatureServiceError({ reason: "unavailable" })),
    );

    assertServiceUnavailable(yield* Effect.flip(queries.readProjectRepositories));
    assertServiceUnavailable(
      yield* Effect.flip(queries.queryProjectRoot(workerId, resourceId, request)),
    );
    assertServiceUnavailable(
      yield* Effect.flip(
        queries.queryProjectRepository(workerId, resourceId, request, "a".repeat(64) + ".b"),
      ),
    );
    expect(worker).not.toHaveBeenCalled();
  }).pipe(Effect.provide(testLayer)),
);

it.live("queries a linked worktree by an opaque id and discloses no path", () =>
  Effect.gen(function* () {
    const { addWorktree, makeWorktreeQueries, worktreeRoot, trackedRoot } = yield* fixture;
    yield* addWorktree;
    const worker = rs.fn<QueryProjectWorker>(() => Effect.succeed(reply));
    const queries = makeWorktreeQueries(worker);

    const listed = yield* queries.readProjectWorktrees;
    expect(listed).toEqual({
      worktrees: [
        {
          id: expect.any(String),
          repositoryId: expect.any(String),
          name: "linked",
          branch: "linked",
          head: expect.stringMatching(/^[a-f0-9]{40}$/u),
        },
      ],
      truncated: false,
      partial: false,
      observedAt: expect.any(String),
    });
    const id = listed.worktrees[0]!.id;
    expect(yield* queries.queryProjectWorktree(workerId, resourceId, request, id)).toBe(reply);
    expect(worker.mock.calls).toEqual([
      [
        zeroThreadProjectId,
        null,
        workerId,
        resourceId,
        request,
        worktreeRoot,
        expect.anything(),
        trackedRoot,
      ],
    ]);
    const verify = worker.mock.calls[0]?.[6];
    assert.isDefined(verify);
    expect(yield* verify).toBeUndefined();
    const wrongCheckout = makeWorktreeQueries(() => Effect.succeed({ checkoutPath: trackedRoot }));
    assertServiceUnavailable(
      yield* Effect.flip(wrongCheckout.queryProjectWorktree(workerId, resourceId, request, id)),
    );
    // An absent id would otherwise list everything and select the first worktree.
    for (const wrong of [
      worktreeRoot,
      trackedRoot,
      listed.worktrees[0]!.repositoryId,
      42,
      undefined,
    ]) {
      assertServiceUnavailable(
        yield* Effect.flip(
          queries.queryProjectWorktree(workerId, resourceId, request, wrong as unknown as string),
        ),
      );
    }
    expect(worker).toHaveBeenCalledTimes(1);
  }).pipe(Effect.provide(testLayer)),
);

it.live("withholds worktree reads when the checkout or access changes while they run", () =>
  Effect.gen(function* () {
    const { addWorktree, makeWorktreeQueries, replaceWorktree, zeroThreadProject } = yield* fixture;
    yield* addWorktree;
    const { worktrees } = yield* makeWorktreeQueries(() => Effect.succeed(reply))
      .readProjectWorktrees;
    const id = worktrees[0]!.id;

    let allowed = true;
    let current = zeroThreadProject;
    const verifyProject = Effect.suspend(() =>
      allowed
        ? Effect.succeed(current)
        : Effect.fail(new FeatureServiceError({ reason: "unavailable" })),
    );
    const during = (change: () => void) =>
      makeWorktreeQueries(() => Effect.sync(change).pipe(Effect.as(reply)), verifyProject)
        .queryProjectWorktree(workerId, resourceId, request, id)
        .pipe(Effect.flip);
    assertServiceUnavailable(yield* during(() => (allowed = false)));
    const never = rs.fn<QueryProjectWorker>(() => Effect.succeed(reply));
    const revoked = makeWorktreeQueries(never, verifyProject);
    assertServiceUnavailable(yield* Effect.flip(revoked.readProjectWorktrees));
    assertServiceUnavailable(
      yield* Effect.flip(revoked.queryProjectWorktree(workerId, resourceId, request, id)),
    );
    expect(never).not.toHaveBeenCalled();
    allowed = true;
    assertServiceUnavailable(
      yield* during(() => (current = { ...zeroThreadProject, trackedFolders: [] })),
    );

    // The project stops tracking the folder, or loses access, between the listing's own checks.
    for (const after of [
      Effect.succeed({ ...zeroThreadProject, trackedFolders: [] }),
      Effect.fail(new FeatureServiceError({ reason: "unavailable" })),
    ]) {
      let checks = 0;
      const changing = Effect.suspend(() =>
        checks++ === 0 ? Effect.succeed(zeroThreadProject) : after,
      );
      assertServiceUnavailable(
        yield* Effect.flip(
          makeWorktreeQueries(() => Effect.succeed(reply), changing).readProjectWorktrees,
        ),
      );
    }
    assertServiceUnavailable(
      yield* makeWorktreeQueries(() => replaceWorktree.pipe(Effect.as(reply)))
        .queryProjectWorktree(workerId, resourceId, request, id)
        .pipe(Effect.flip),
    );
  }).pipe(Effect.provide(testLayer)),
);

it.live("says a project's or thread's own folder is unproven, and nothing more", () =>
  Effect.gen(function* () {
    const {
      separate,
      pointAtStoreOf,
      trackedRoot,
      workspaceRoot,
      zeroThreadRoot,
      worktreeRoot,
      addWorktree,
      recordForeignTask,
      repositoryId,
      makeProjectQueries,
      makeWorktreeQueries,
      makeQuery,
      zeroThreadProject,
    } = yield* fixture;
    yield* addWorktree;
    const worker = rs.fn<QueryProjectWorker>(() => Effect.succeed(reply));
    const project = makeProjectQueries(worker);
    const worktrees = makeWorktreeQueries(worker);
    const query = makeQuery(worker);
    const tracked = (yield* project.readProjectRepositories).find(
      ({ name }) => name === "Tracked repository",
    )!;
    const worktree = (yield* worktrees.readProjectWorktrees).worktrees[0]!;

    // A folder that breaks while the worker runs is only unavailable: the next read explains it.
    const breaking = makeProjectQueries(() => separate(trackedRoot).pipe(Effect.as(reply)));
    assertServiceUnavailable(
      yield* Effect.flip(
        breaking.queryProjectRepository(workerId, resourceId, request, tracked.id),
      ),
    );
    const unproven = { _tag: "FeatureServiceError", reason: "unproven-checkout" };
    expect(
      yield* Effect.flip(project.queryProjectRepository(workerId, resourceId, request, tracked.id)),
    ).toMatchObject(unproven);
    const remaining = yield* project.readProjectRepositories;
    expect(remaining.map(({ name }) => name)).toEqual(["Registered project without threads"]);
    expect(remaining.incomplete).toBe(true);
    // An id that names no folder of this project learns nothing about the one that failed.
    assertServiceUnavailable(
      yield* Effect.flip(
        project.queryProjectRepository(workerId, resourceId, request, repositoryId),
      ),
    );
    assertServiceUnavailable(
      yield* Effect.flip(
        worktrees.queryProjectWorktree(workerId, resourceId, request, worktree.id),
      ),
    );
    expect(yield* worktrees.readProjectWorktrees).toMatchObject({ worktrees: [], partial: true });

    yield* separate(zeroThreadRoot);
    const scoped = makeProjectQueries(worker, undefined, true);
    const marked = yield* scoped.readProjectRepositories;
    expect(marked[0]).toMatchObject({
      name: "Registered project without threads",
      checkoutUnavailable: true,
    });
    expect(
      yield* Effect.flip(
        scoped.queryProjectRepository(workerId, resourceId, request, marked[0]!.id),
      ),
    ).toMatchObject(unproven);
    expect(
      yield* Effect.flip(project.queryProjectRoot(workerId, resourceId, request)),
    ).toMatchObject(unproven);
    // Access lost during the check hides the reason with everything else.
    let checks = 0;
    const revoked = Effect.suspend(() =>
      checks++ === 0
        ? Effect.succeed(zeroThreadProject)
        : Effect.fail(new FeatureServiceError({ reason: "unavailable" })),
    );
    for (const read of [
      makeProjectQueries(worker, revoked).queryProjectRoot(workerId, resourceId, request),
      makeProjectQueries(worker, revoked).queryProjectRepository(
        workerId,
        resourceId,
        request,
        tracked.id,
      ),
    ]) {
      checks = 0;
      assertServiceUnavailable(yield* Effect.flip(read));
    }

    const unprovenWorker = { _tag: "FeatureProjectWorkerError", reason: "unproven-checkout" };
    expect(yield* Effect.flip(query(workerId, resourceId, request, repositoryId))).toMatchObject(
      unprovenWorker,
    );
    expect(worker).not.toHaveBeenCalled();
    yield* separate(workspaceRoot);
    expect(yield* Effect.flip(query(workerId, resourceId, request))).toMatchObject(unprovenWorker);
    const deny = () =>
      Effect.fail(
        new PluginOperationError({ requestId: "request", code: "forbidden", retryable: false }),
      );
    for (const id of [undefined, repositoryId]) {
      let admissions = 0;
      const denied = makeQuery(
        worker,
        null,
        Effect.suspend(() => (admissions++ === 0 ? Effect.void : deny())),
      );
      assertUnavailable(yield* Effect.flip(denied(workerId, resourceId, request, id)));
    }
    // The reason is for the thread's own folder, not for one in another project's task folder.
    yield* pointAtStoreOf(worktreeRoot, trackedRoot);
    const linked = makeQuery(worker, worktreeRoot);
    expect(yield* Effect.flip(linked(workerId, resourceId, request))).toMatchObject(unprovenWorker);
    yield* recordForeignTask(worktreeRoot);
    assertUnavailable(yield* Effect.flip(linked(workerId, resourceId, request)));
    expect(worker).not.toHaveBeenCalled();
  }).pipe(Effect.provide(testLayer)),
);

it.live("reports a worker output limit only while the original checkout is still admitted", () =>
  Effect.gen(function* () {
    const { makeQuery, makeProjectQueries, replaceZeroThreadRoot, repositoryId, onWorkerReply } =
      yield* fixture;
    const oversized = Effect.fail(
      new ProjectWorkersError({
        reason: "unavailable",
        cause: new FeatureResourceError({ code: "output-limit" }),
      }),
    );
    const thread = makeQuery(() => oversized);
    const project = makeProjectQueries(() => oversized);
    const threadError = yield* Effect.flip(thread(workerId, resourceId, request, repositoryId));
    const projectError = yield* Effect.flip(
      project.queryProjectRoot(workerId, resourceId, request),
    );
    for (const error of [threadError, projectError]) {
      expect(error.reason).toBe("unavailable");
      expect(error).not.toHaveProperty("cause");
    }
    const replaced = makeProjectQueries(() =>
      replaceZeroThreadRoot.pipe(Effect.andThen(oversized)),
    );
    const stale = yield* Effect.flip(replaced.queryProjectRoot(workerId, resourceId, request));
    assertServiceUnavailable(stale);
    expect(onWorkerReply.mock.calls).toEqual([[true], [true]]);
  }).pipe(Effect.provide(testLayer)),
);
