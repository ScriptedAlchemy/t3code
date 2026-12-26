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
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as FeatureProjectRepositories from "./FeatureProjectRepositories.ts";

const environmentId = EnvironmentId.make("environment:repository-overlap");
const projectId = ProjectId.make("project:repository-overlap");
const at = "2026-11-01T00:00:00.000Z";
const now = DateTime.makeUnsafe(at);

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

const git = Effect.fn("FeatureProjectRepositoriesOverlapTest.git")(function* (
  cwd: string,
  ...args: ReadonlyArray<string>
) {
  const vcs = yield* VcsProcess.VcsProcess;
  const platform = yield* HostProcess.Platform;
  const spawnCwd = yield* HostProcess.WorkingDirectory;
  const emptyConfig = platform === "win32" ? "NUL" : "/dev/null";
  return yield* vcs.run({
    operation: "test.repository-overlap",
    command: "git",
    cwd,
    spawnCwd,
    args: ["-C", cwd, "-c", "core.hooksPath=.", "-c", "core.fsync=none", ...args],
    env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: emptyConfig },
  });
});

const init = Effect.fn("FeatureProjectRepositoriesOverlapTest.init")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(root, { recursive: true });
  yield* git(root, "init", "--template=", "-b", "main");
  yield* git(
    root,
    "-c",
    "user.name=Repository overlap",
    "-c",
    "user.email=repository-overlap@example.test",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "--allow-empty",
    "-m",
    "initial",
  );
});

const tempRoot = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-feature-project-repositories-overlap-" }),
  );
});

const createProject = Effect.fn("FeatureProjectRepositoriesOverlapTest.createProject")(function* (
  root: string,
  trackedFolders: ReadonlyArray<{ readonly path: string; readonly name: string }>,
) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  yield* projects.apply({
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    sequence: 1,
    eventId: EventId.make("event:repository-overlap:created"),
    type: "project.created",
    payload: {
      projectId,
      title: "Primary project",
      workspaceRoot: root,
      defaultModelSelection: null,
      scripts: [],
      trackedFolders: [...trackedFolders],
      createdAt: at,
      updatedAt: at,
    },
  });
  return Option.getOrThrow(yield* projects.get(projectId));
});

const createThread = Effect.fn("FeatureProjectRepositoriesOverlapTest.createThread")(function* (
  name: string,
  worktreePath: string | null,
) {
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const id = ThreadId.make(`thread:repository-overlap:${name}`);
  yield* threads.apply(
    threadCreatedEvent(
      `event:repository-overlap:${name}`,
      makeThread(id, now, { projectId, worktreePath }),
    ),
  );
  return { environmentId, projectId, threadId: id };
});

/** A task folder holding a worktree of the primary and one worktree per tracked repository. */
const createTask = Effect.fn("FeatureProjectRepositoriesOverlapTest.createTask")(function* (
  taskRoot: string,
  primary: string,
  repositories: ReadonlyArray<{ readonly path: string; readonly name: string }>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tasks = yield* TaskFolderStore.TaskFolderStore;
  yield* fs.makeDirectory(taskRoot, { recursive: true });
  const projectPath = path.join(taskRoot, "primary");
  yield* git(primary, "worktree", "add", "--detach", projectPath, "HEAD");
  const worktrees: Array<string> = [];
  for (const repository of repositories) {
    const worktreePath = path.join(taskRoot, path.basename(repository.path));
    yield* git(repository.path, "worktree", "add", "--detach", worktreePath, "HEAD");
    worktrees.push(worktreePath);
  }
  yield* tasks.put({
    root: taskRoot,
    projectId,
    projectRoot: primary,
    anchor: path.dirname(taskRoot),
    projectPath,
    projectIsWorktree: true,
    repositories: repositories.map((repository, index) => ({
      repositoryPath: repository.path,
      worktreePath: worktrees[index]!,
      name: repository.name,
    })),
  });
  return { projectPath, worktrees };
});

it.live("lists a nested repository separately and never maps a primary worktree onto it", () =>
  Effect.gen(function* () {
    const authority = yield* FeatureProjectRepositories.FeatureProjectRepositories;
    const path = yield* Path.Path;
    const tmp = yield* tempRoot;
    const primary = path.join(tmp, "primary");
    const nested = path.join(primary, "vendor", "nested");
    yield* init(primary);
    yield* init(nested);
    const project = yield* createProject(primary, [{ path: nested, name: "Nested repository" }]);

    const repositories = yield* authority.projectRepositories(project);
    assert.deepEqual(
      repositories.map(({ root }) => root),
      [primary, nested],
    );
    assert.notEqual(repositories[0]!.id, repositories[1]!.id);
    const inventory = yield* authority.projectInventory(project);
    assert.deepEqual(
      inventory.repositories.map(({ root }) => root),
      [primary, nested],
    );
    const [primaryId, nestedId] = inventory.repositories.map(({ id }) => id);

    // A worktree of the primary outside any task folder: only the primary maps to it.
    const looseWorktree = path.join(tmp, "loose-primary");
    yield* git(primary, "worktree", "add", "--detach", looseWorktree, "HEAD");
    const loose = yield* createThread("loose", looseWorktree);
    assert.deepEqual(
      (yield* authority.threadRepositories({ scope: loose, threadCheckoutOnly: false })).map(
        ({ root, projectRepositoryId }) => ({ root, projectRepositoryId }),
      ),
      [{ root: looseWorktree, projectRepositoryId: primaryId! }],
    );

    // A task worktree of the primary, with the nested repository absent from the task record.
    const { projectPath } = yield* createTask(path.join(tmp, "task"), primary, []);
    const task = yield* createThread("task", projectPath);
    assert.deepEqual(
      (yield* authority.threadRepositories({ scope: task, threadCheckoutOnly: false })).map(
        ({ root, projectRepositoryId }) => ({ root, projectRepositoryId }),
      ),
      [{ root: projectPath, projectRepositoryId: primaryId! }],
    );

    // The shared thread still sees each repository at its own root.
    const shared = yield* createThread("shared", null);
    assert.deepEqual(
      (yield* authority.threadRepositories({ scope: shared, threadCheckoutOnly: false })).map(
        ({ root, projectRepositoryId }) => ({ root, projectRepositoryId }),
      ),
      [
        { root: primary, projectRepositoryId: primaryId! },
        { root: nested, projectRepositoryId: nestedId! },
      ],
    );
    assert.deepEqual(
      yield* inventory.checkouts([null, looseWorktree, projectPath]),
      new Map([
        [
          null,
          [
            { repositoryId: primaryId!, checkout: primary },
            { repositoryId: nestedId!, checkout: nested },
          ],
        ],
        [looseWorktree, [{ repositoryId: primaryId!, checkout: looseWorktree }]],
        [projectPath, [{ repositoryId: primaryId!, checkout: projectPath }]],
      ]),
    );
  }).pipe(Effect.provide(testLayer)),
);

it.live("collapses two tracked folders that resolve to one repository through a symlink", () =>
  Effect.gen(function* () {
    const authority = yield* FeatureProjectRepositories.FeatureProjectRepositories;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tmp = yield* tempRoot;
    const primary = path.join(tmp, "primary");
    const tracked = path.join(tmp, "tracked");
    const alias = path.join(tmp, "tracked-alias");
    yield* init(primary);
    yield* init(tracked);
    yield* fs.symlink(tracked, alias);
    const project = yield* createProject(primary, [
      { path: tracked, name: "Tracked repository" },
      { path: alias, name: "Tracked alias" },
    ]);

    const repositories = yield* authority.projectRepositories(project);
    assert.deepEqual(
      repositories.map(({ name, root }) => ({ name, root })),
      [
        { name: "Primary project", root: primary },
        { name: "Tracked repository", root: tracked },
      ],
    );
    const inventory = yield* authority.projectInventory(project);
    assert.deepEqual(
      inventory.repositories.map(({ name, root }) => ({ name, root })),
      [
        { name: "Primary project", root: primary },
        { name: "Tracked repository", root: tracked },
      ],
    );
    const shared = yield* createThread("shared", null);
    assert.deepEqual(
      (yield* authority.threadRepositories({ scope: shared, threadCheckoutOnly: false })).map(
        ({ root }) => root,
      ),
      [primary, tracked],
    );
    const checkouts = yield* inventory.checkouts([null]);
    assert.deepEqual(
      checkouts.get(null)?.map(({ checkout }) => checkout),
      [primary, tracked],
    );
  }).pipe(Effect.provide(testLayer)),
);

it.live("keeps a nested task folder's thread out of the enclosing task's checkouts", () =>
  Effect.gen(function* () {
    const authority = yield* FeatureProjectRepositories.FeatureProjectRepositories;
    const path = yield* Path.Path;
    const tmp = yield* tempRoot;
    const primary = path.join(tmp, "primary");
    const tracked = path.join(tmp, "tracked");
    yield* init(primary);
    yield* init(tracked);
    yield* createProject(primary, [{ path: tracked, name: "Tracked repository" }]);
    const outerRoot = path.join(tmp, "outer");
    const outer = yield* createTask(outerRoot, primary, [{ path: tracked, name: "Tracked" }]);
    yield* createThread("outer", outer.worktrees[0]!);

    // A second thread's own task folder sits inside the first thread's task folder: the
    // deepest task folder owns the thread.
    const innerRoot = path.join(outerRoot, "nested-task");
    const inner = yield* createTask(innerRoot, primary, [{ path: tracked, name: "Tracked" }]);
    const innerThread = yield* createThread("inner", inner.worktrees[0]!);
    assert.deepEqual(
      (yield* authority.threadRepositories({ scope: innerThread, threadCheckoutOnly: false })).map(
        ({ root }) => root,
      ),
      [inner.projectPath, inner.worktrees[0]!],
    );

    // A worktree inside the outer task folder with no task record of its own matches none of
    // the outer task's checkouts, so the checkout-only selection is empty.
    const stray = yield* strayWorktree(primary, outerRoot);
    assert.deepEqual(
      yield* authority.threadRepositories({ scope: stray, threadCheckoutOnly: true }),
      [],
    );
  }).pipe(Effect.provide(testLayer)),
);

const strayWorktree = Effect.fn("FeatureProjectRepositoriesOverlapTest.strayWorktree")(function* (
  primary: string,
  outerRoot: string,
) {
  const path = yield* Path.Path;
  const stray = path.join(outerRoot, "stray-primary");
  yield* git(primary, "worktree", "add", "--detach", stray, "HEAD");
  return yield* createThread("stray", stray);
});

it.live("gives a stray worktree inside another task folder none of that task's checkouts", () =>
  Effect.gen(function* () {
    const authority = yield* FeatureProjectRepositories.FeatureProjectRepositories;
    const path = yield* Path.Path;
    const tmp = yield* tempRoot;
    const primary = path.join(tmp, "primary");
    const tracked = path.join(tmp, "tracked");
    yield* init(primary);
    yield* init(tracked);
    yield* createProject(primary, [{ path: tracked, name: "Tracked repository" }]);
    const outerRoot = path.join(tmp, "outer");
    yield* createTask(outerRoot, primary, [{ path: tracked, name: "Tracked" }]);
    const stray = yield* strayWorktree(primary, outerRoot);
    assert.deepEqual(
      (yield* authority.threadRepositories({ scope: stray, threadCheckoutOnly: false })).map(
        ({ root }) => root,
      ),
      [],
    );
  }).pipe(Effect.provide(testLayer)),
);

it.live("returns only the cwd checkout when a task folder holds several repositories", () =>
  Effect.gen(function* () {
    const authority = yield* FeatureProjectRepositories.FeatureProjectRepositories;
    const path = yield* Path.Path;
    const tmp = yield* tempRoot;
    const primary = path.join(tmp, "primary");
    const first = path.join(tmp, "first");
    const second = path.join(tmp, "second");
    yield* init(primary);
    yield* init(first);
    yield* init(second);
    yield* createProject(primary, [
      { path: first, name: "First repository" },
      { path: second, name: "Second repository" },
    ]);
    const taskRoot = path.join(tmp, "task");
    const { projectPath, worktrees } = yield* createTask(taskRoot, primary, [
      { path: first, name: "First" },
      { path: second, name: "Second" },
    ]);
    const [firstWorktree, secondWorktree] = worktrees;

    const firstThread = yield* createThread("first", firstWorktree!);
    const all = yield* authority.threadRepositories({
      scope: firstThread,
      threadCheckoutOnly: false,
    });
    assert.deepEqual(
      all.map(({ name, root }) => ({ name, root })),
      [
        { name: "Primary project", root: projectPath },
        { name: "First repository", root: firstWorktree! },
        { name: "Second repository", root: secondWorktree! },
      ],
    );
    assert.deepEqual(
      yield* authority.threadRepositories({ scope: firstThread, threadCheckoutOnly: true }),
      [all[1]!],
    );

    for (const [name, cwd, expected] of [
      ["second", secondWorktree!, secondWorktree!],
      ["primary", projectPath, projectPath],
    ] as const) {
      const scope = yield* createThread(name, cwd);
      assert.deepEqual(
        (yield* authority.threadRepositories({ scope, threadCheckoutOnly: true })).map(
          ({ root }) => root,
        ),
        [expected],
      );
    }

    // The task root itself is no repository's checkout, so nothing matches the cwd.
    const rootThread = yield* createThread("task-root", taskRoot);
    assert.deepEqual(
      yield* authority.threadRepositories({ scope: rootThread, threadCheckoutOnly: true }),
      [],
    );
    assert.lengthOf(
      yield* authority.threadRepositories({ scope: rootThread, threadCheckoutOnly: false }),
      3,
    );
  }).pipe(Effect.provide(testLayer)),
);

it.live("keeps checkouts separate for sibling task folders under one parent", () =>
  Effect.gen(function* () {
    const authority = yield* FeatureProjectRepositories.FeatureProjectRepositories;
    const path = yield* Path.Path;
    const tmp = yield* tempRoot;
    const primary = path.join(tmp, "primary");
    const tracked = path.join(tmp, "tracked");
    yield* init(primary);
    yield* init(tracked);
    const project = yield* createProject(primary, [{ path: tracked, name: "Tracked repository" }]);
    const parent = path.join(tmp, "tasks");
    // The second name extends the first, so a string-prefix containment check would conflate them.
    const alpha = yield* createTask(path.join(parent, "alpha"), primary, [
      { path: tracked, name: "Tracked" },
    ]);
    const alphaBeta = yield* createTask(path.join(parent, "alpha-beta"), primary, [
      { path: tracked, name: "Tracked" },
    ]);

    const inventory = yield* authority.projectInventory(project);
    const [primaryId, trackedId] = inventory.repositories.map(({ id }) => id);
    assert.deepEqual(
      yield* inventory.checkouts([alpha.worktrees[0]!, alphaBeta.projectPath]),
      new Map([
        [
          alpha.worktrees[0]!,
          [
            { repositoryId: primaryId!, checkout: alpha.projectPath },
            { repositoryId: trackedId!, checkout: alpha.worktrees[0]! },
          ],
        ],
        [
          alphaBeta.projectPath,
          [
            { repositoryId: primaryId!, checkout: alphaBeta.projectPath },
            { repositoryId: trackedId!, checkout: alphaBeta.worktrees[0]! },
          ],
        ],
      ]),
    );
  }).pipe(Effect.provide(testLayer)),
);
