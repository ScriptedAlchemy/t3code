import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it, rs } from "effect-rstest";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
import * as CheckoutIdentity from "./FeatureCheckoutIdentity.ts";
import * as ProjectRepositories from "./FeatureProjectRepositories.ts";
import type { QueryProjectWorker } from "./FeatureProjectWorkers.ts";
import { makeThreadWorkerQuery } from "./FeatureWorkerInvocation.ts";

const environmentId = EnvironmentId.make("environment:worker-routing");
const at = "2026-11-01T00:00:00.000Z";
const now = DateTime.makeUnsafe(at);
const input = { query: "checkout" };
const result = { entries: ["checkout.ts"] };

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
const testLayer = Layer.mergeAll(CheckoutIdentity.layer, ProjectRepositories.layer).pipe(
  Layer.provideMerge(dependencies),
);

const git = Effect.fn("FeatureWorkerInvocationRoutingTest.git")(function* (
  cwd: string,
  ...args: ReadonlyArray<string>
) {
  const vcs = yield* VcsProcess.VcsProcess;
  const platform = yield* HostProcess.Platform;
  yield* vcs.run({
    operation: "test.worker-routing",
    command: "git",
    cwd,
    spawnCwd: yield* HostProcess.WorkingDirectory,
    args: ["-C", cwd, "-c", "core.hooksPath=.", "-c", "core.fsync=none", ...args],
    env: {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: platform === "win32" ? "NUL" : "/dev/null",
    },
  });
});

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const repositories = yield* ProjectRepositories.FeatureProjectRepositories;
  const checkouts = yield* CheckoutIdentity.FeatureCheckoutIdentity;
  const tmp = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-invocation-routing-" }),
  );
  const worker = rs.fn<QueryProjectWorker>(() => Effect.succeed(result));

  const createThread = Effect.fn("FeatureWorkerInvocationRoutingTest.createThread")(function* (
    projectId: ProjectId,
    workspaceRoot: string,
    name: string,
    worktreePath: string | null,
  ) {
    const threadId = ThreadId.make(`thread:worker-routing:${name}`);
    const thread = makeThread(threadId, now, { projectId, worktreePath });
    yield* threads.apply(threadCreatedEvent(`event:worker-routing:thread:${name}`, thread));
    return { scope: { environmentId, projectId, threadId }, workspaceRoot, worktreePath };
  });

  const createProject = Effect.fn("FeatureWorkerInvocationRoutingTest.createProject")(function* (
    name: string,
    sequence: number,
  ) {
    const projectId = ProjectId.make(`project:worker-routing:${name}`);
    const workspaceRoot = path.join(tmp, name);
    yield* fs.makeDirectory(workspaceRoot);
    yield* git(workspaceRoot, "init", "--template=", "-b", "main");
    yield* projects.apply({
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: at,
      sequence,
      eventId: EventId.make(`event:worker-routing:project:${name}`),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: name,
        workspaceRoot,
        defaultModelSelection: null,
        scripts: [],
        createdAt: at,
        updatedAt: at,
      },
    });
    const thread = yield* createThread(projectId, workspaceRoot, name, null);
    const [repository] = yield* repositories.threadRepositories({
      scope: thread.scope,
      threadCheckoutOnly: false,
    });
    assert.isDefined(repository);
    assert.strictEqual(repository.root, workspaceRoot);
    return { ...thread, repositoryId: repository.id };
  });

  const a = yield* createProject("project-a", 1);
  const b = yield* createProject("project-b", 2);
  const createWorktree = Effect.gen(function* () {
    const worktreePath = path.join(tmp, "worktree-a");
    yield* git(
      a.workspaceRoot,
      "-c",
      "user.name=Worker routing",
      "-c",
      "user.email=worker-routing@example.test",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    );
    yield* git(a.workspaceRoot, "worktree", "add", "--detach", worktreePath, "HEAD");
    return yield* createThread(a.scope.projectId, a.workspaceRoot, "worktree-a", worktreePath);
  });
  const query = (
    thread: Pick<typeof a, "scope" | "workspaceRoot" | "worktreePath">,
    projectFolder = false,
  ) =>
    makeThreadWorkerQuery({
      ...thread,
      query: worker,
      projectFolder,
      checkouts,
      repositories,
      verifyScope: Effect.void,
    });
  // A project folder that is no Git checkout, holding one repository of its own.
  const createPlainProject = Effect.gen(function* () {
    const projectId = ProjectId.make("project:worker-routing:plain");
    const workspaceRoot = path.join(tmp, "plain");
    yield* fs.makeDirectory(path.join(workspaceRoot, "inner"), { recursive: true });
    yield* git(path.join(workspaceRoot, "inner"), "init", "--template=", "-b", "main");
    yield* projects.apply({
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: at,
      sequence: 3,
      eventId: EventId.make("event:worker-routing:project:plain"),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "plain",
        workspaceRoot,
        defaultModelSelection: null,
        scripts: [],
        createdAt: at,
        updatedAt: at,
      },
    });
    return yield* createThread(projectId, workspaceRoot, "plain", null);
  });
  return { a, b, checkouts, createPlainProject, createWorktree, query, worker };
});

it.live.each(["foreign", "non-string"] as const)(
  "rejects a %s repository id before dispatching a thread query",
  (kind) =>
    Effect.gen(function* () {
      const { a, b, query, worker } = yield* fixture;
      const repositoryId = kind === "foreign" ? b.repositoryId : (42 as unknown as string);
      const error = yield* query(a)("project", "engine", input, repositoryId).pipe(Effect.flip);
      assert.instanceOf(error, FeatureProjectWorkerError);
      assert.strictEqual(error.reason, "unavailable");
      expect(worker).not.toHaveBeenCalled();
    }).pipe(Effect.provide(testLayer)),
);

it.live("routes an explicit repository id to the issuing thread's project and repository", () =>
  Effect.gen(function* () {
    const { a, query, worker } = yield* fixture;
    expect(yield* query(a)("project", "engine", input, a.repositoryId)).toEqual(result);
    expect(worker).toHaveBeenCalledExactlyOnceWith(
      a.scope.projectId,
      null,
      "project",
      "engine",
      input,
      a.workspaceRoot,
      expect.anything(),
      a.workspaceRoot,
    );
  }).pipe(Effect.provide(testLayer)),
);

it.live.each(["worktree", "workspace"] as const)(
  "routes a query without a repository id to its own project's %s",
  (checkout) =>
    Effect.gen(function* () {
      const { a, checkouts, createWorktree, query, worker } = yield* fixture;
      const thread = checkout === "worktree" ? yield* createWorktree : a;
      using capture = rs.spyOn(checkouts, "capture");
      expect(yield* query(thread)("project", "engine", input)).toEqual(result);
      expect(capture).toHaveBeenCalledExactlyOnceWith(thread.worktreePath ?? a.workspaceRoot);
      expect(worker).toHaveBeenCalledExactlyOnceWith(
        a.scope.projectId,
        thread.worktreePath,
        "project",
        "engine",
        input,
        undefined,
        expect.anything(),
      );
    }).pipe(Effect.provide(testLayer)),
);

it.live(
  "reads a plain project folder through its grant, and only when the release reads plain folders",
  () =>
    Effect.gen(function* () {
      const { checkouts, createPlainProject, query, worker } = yield* fixture;
      const plain = yield* createPlainProject;
      const refused = yield* query(plain)("project", "engine", input).pipe(Effect.flip);
      assert.instanceOf(refused, FeatureProjectWorkerError);
      expect(worker).not.toHaveBeenCalled();
      using capture = rs.spyOn(checkouts, "capture");
      expect(yield* query(plain, true)("project", "engine", input)).toEqual(result);
      expect(capture).not.toHaveBeenCalled();
      expect(worker).toHaveBeenCalledExactlyOnceWith(
        plain.scope.projectId,
        null,
        "project",
        "engine",
        input,
        undefined,
        expect.anything(),
      );
    }).pipe(Effect.provide(testLayer)),
);
