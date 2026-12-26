import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as FeatureProjectRepositories from "./FeatureProjectRepositories.ts";

const environmentId = EnvironmentId.make("environment:repository-task-scope");
const projectId = ProjectId.make("project:repository-task-scope");
const threadId = ThreadId.make("thread:repository-task-scope");
const scope = { environmentId, projectId, threadId };
const at = "2026-11-01T00:00:00.000Z";
const now = DateTime.makeUnsafe(at);
const projectEvent = {
  aggregateKind: "project",
  aggregateId: projectId,
  occurredAt: at,
  commandId: null,
  causationEventId: null,
  correlationId: null,
  metadata: {},
} as const;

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
const testLayer = FeatureProjectRepositories.layer.pipe(Layer.provideMerge(dependencies));

const git = Effect.fn("FeatureProjectRepositoriesTaskScopeTest.git")(function* (
  cwd: string,
  ...args: ReadonlyArray<string>
) {
  const vcs = yield* VcsProcess.VcsProcess;
  const platform = yield* HostProcess.Platform;
  const spawnCwd = yield* HostProcess.WorkingDirectory;
  const emptyConfig = platform === "win32" ? "NUL" : "/dev/null";
  return yield* vcs.run({
    operation: "test.repository-task-scope",
    command: "git",
    cwd,
    spawnCwd,
    args: ["-C", cwd, "-c", "core.hooksPath=.", "-c", "core.fsync=none", ...args],
    env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: emptyConfig },
  });
});

const init = Effect.fn("FeatureProjectRepositoriesTaskScopeTest.init")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(root, { recursive: true });
  yield* git(root, "init", "--template=", "-b", "main");
  yield* git(
    root,
    "-c",
    "user.name=Repository task scope",
    "-c",
    "user.email=repository-task-scope@example.test",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "--allow-empty",
    "-m",
    "initial",
  );
});

/** One primary repository plus the tracked repositories the project declares. */
const createProject = Effect.fn("FeatureProjectRepositoriesTaskScopeTest.createProject")(function* (
  root: string,
  trackedFolders: ReadonlyArray<{ readonly path: string; readonly name: string }>,
) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  yield* projects.apply({
    ...projectEvent,
    sequence: 1,
    eventId: EventId.make("event:repository-task-scope:created"),
    type: "project.created",
    payload: {
      projectId,
      title: "Primary project",
      workspaceRoot: root,
      defaultModelSelection: null,
      scripts: [],
      trackedFolders: trackedFolders.map((folder) => ({ ...folder })),
      createdAt: at,
      updatedAt: at,
    },
  });
  return Option.getOrThrow(yield* projects.get(projectId));
});

const createThread = Effect.fn("FeatureProjectRepositoriesTaskScopeTest.createThread")(function* (
  worktreePath: string,
) {
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  yield* threads.apply(
    threadCreatedEvent(
      "event:repository-task-scope:thread",
      makeThread(threadId, now, { projectId, worktreePath }),
    ),
  );
});

const tempRoot = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-feature-project-task-scope-" }),
  );
});

it.live("fails with the typed repository error when the task folder records another project", () =>
  Effect.gen(function* () {
    const authority = yield* FeatureProjectRepositories.FeatureProjectRepositories;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tasks = yield* TaskFolderStore.TaskFolderStore;
    const tmp = yield* tempRoot;
    const root = path.join(tmp, "primary");
    yield* init(root);
    yield* createProject(root, []);

    const taskRoot = path.join(tmp, "task");
    const projectWorktree = path.join(taskRoot, "primary");
    yield* fs.makeDirectory(taskRoot, { recursive: true });
    yield* git(root, "worktree", "add", "--detach", projectWorktree, "HEAD");

    // Same projectRoot on disk, but the task record belongs to a different project.
    const recordedProjectId = ProjectId.make("project:repository-task-scope:other-owner");
    yield* tasks.put({
      root: taskRoot,
      projectId: recordedProjectId,
      projectRoot: root,
      anchor: tmp,
      projectPath: projectWorktree,
      projectIsWorktree: true,
      repositories: [],
    });
    yield* createThread(projectWorktree);

    const error = yield* authority
      .threadRepositories({ scope, threadCheckoutOnly: false })
      .pipe(Effect.flip);
    assert.instanceOf(error, FeatureProjectRepositories.FeatureProjectRepositoryError);
    assert.equal(error._tag, "FeatureProjectRepositoryError");
    assert.equal(error.reason, "unavailable");
  }).pipe(Effect.provide(testLayer)),
);

it.live(
  "excludes a task repository escaping the task root through a symlink but keeps its sibling",
  () =>
    Effect.gen(function* () {
      const authority = yield* FeatureProjectRepositories.FeatureProjectRepositories;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tasks = yield* TaskFolderStore.TaskFolderStore;
      const tmp = yield* tempRoot;
      const root = path.join(tmp, "primary");
      const escapedSource = path.join(tmp, "escaped-source");
      const sibling = path.join(tmp, "sibling");
      yield* init(root);
      yield* init(escapedSource);
      yield* init(sibling);
      yield* createProject(root, [
        { path: escapedSource, name: "Escaping tracked repository" },
        { path: sibling, name: "Sibling tracked repository" },
      ]);

      const taskRoot = path.join(tmp, "task");
      const projectWorktree = path.join(taskRoot, "primary");
      const siblingWorktree = path.join(taskRoot, "sibling");
      yield* fs.makeDirectory(taskRoot, { recursive: true });
      yield* git(root, "worktree", "add", "--detach", projectWorktree, "HEAD");
      yield* git(sibling, "worktree", "add", "--detach", siblingWorktree, "HEAD");

      // The escaping checkout lives physically outside the task root, but the task record names a
      // symlink inside the task folder that reaches it.
      const outsideParent = path.join(tmp, "outside");
      const escapedWorktree = path.join(outsideParent, "escaped");
      yield* fs.makeDirectory(outsideParent, { recursive: true });
      yield* git(escapedSource, "worktree", "add", "--detach", escapedWorktree, "HEAD");
      const linkPath = path.join(taskRoot, "escape-link");
      yield* fs.symlink(escapedWorktree, linkPath);

      // The link really does resolve to a valid worktree of the tracked source: the only fence
      // that can reject it is the task-root containment boundary.
      const escapedReal = yield* fs.realPath(escapedWorktree);
      assert.equal(yield* fs.realPath(linkPath), escapedReal);
      const probe = yield* git(
        escapedWorktree,
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--git-common-dir",
      );
      const [top, common] = probe.stdout.replace(/\n$/, "").split("\n");
      assert.isString(top);
      assert.isString(common);
      assert.equal(yield* fs.realPath(top!), escapedReal);
      assert.equal(common!, yield* fs.realPath(path.join(escapedSource, ".git")));
      assert.equal(isWithinRoot(path, escapedReal, taskRoot), false);
      assert.equal(isWithinRoot(path, siblingWorktree, taskRoot), true);

      yield* tasks.put({
        root: taskRoot,
        projectId,
        projectRoot: root,
        anchor: tmp,
        projectPath: projectWorktree,
        projectIsWorktree: true,
        repositories: [
          { repositoryPath: escapedSource, worktreePath: linkPath, name: "Escaping" },
          { repositoryPath: sibling, worktreePath: siblingWorktree, name: "Sibling" },
        ],
      });
      yield* createThread(siblingWorktree);

      const roots = (yield* authority.threadRepositories({ scope, threadCheckoutOnly: false })).map(
        (entry) => entry.root,
      );
      assert.notInclude(roots, linkPath);
      assert.notInclude(roots, escapedReal);
      assert.deepEqual(roots, [projectWorktree, siblingWorktree]);
    }).pipe(Effect.provide(testLayer)),
);

it.live(
  "excludes a task worktree from an unrelated Git common directory claimed as a tracked source",
  () =>
    Effect.gen(function* () {
      const authority = yield* FeatureProjectRepositories.FeatureProjectRepositories;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tasks = yield* TaskFolderStore.TaskFolderStore;
      const tmp = yield* tempRoot;
      const root = path.join(tmp, "primary");
      const tracked = path.join(tmp, "tracked");
      const unrelated = path.join(tmp, "unrelated");
      yield* init(root);
      yield* init(tracked);
      yield* init(unrelated);
      yield* createProject(root, [{ path: tracked, name: "Tracked repository" }]);

      const taskRoot = path.join(tmp, "task");
      const projectWorktree = path.join(taskRoot, "primary");
      // Inside the task root, but a worktree of a different repository than the tracked source.
      const impostorWorktree = path.join(taskRoot, "tracked");
      yield* fs.makeDirectory(taskRoot, { recursive: true });
      yield* git(root, "worktree", "add", "--detach", projectWorktree, "HEAD");
      yield* git(unrelated, "worktree", "add", "--detach", impostorWorktree, "HEAD");

      const trackedCommon = yield* fs.realPath(path.join(tracked, ".git"));
      const impostorCommon = yield* fs.realPath(path.join(unrelated, ".git"));
      assert.notEqual(trackedCommon, impostorCommon);

      yield* tasks.put({
        root: taskRoot,
        projectId,
        projectRoot: root,
        anchor: tmp,
        projectPath: projectWorktree,
        projectIsWorktree: true,
        repositories: [
          { repositoryPath: tracked, worktreePath: impostorWorktree, name: "Tracked" },
        ],
      });
      yield* createThread(projectWorktree);

      const roots = (yield* authority.threadRepositories({ scope, threadCheckoutOnly: false })).map(
        (entry) => entry.root,
      );
      assert.notInclude(roots, impostorWorktree);
      // The legitimate primary checkout survives, so the exclusion is per-repository.
      assert.deepEqual(roots, [projectWorktree]);
    }).pipe(Effect.provide(testLayer)),
);
