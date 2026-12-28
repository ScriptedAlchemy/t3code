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

const environmentId = EnvironmentId.make("environment:repository-authority");
const projectId = ProjectId.make("project:repository-authority");
const threadId = ThreadId.make("thread:repository-authority");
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

const git = Effect.fn("FeatureProjectRepositoriesTest.git")(function* (
  cwd: string,
  ...args: ReadonlyArray<string>
) {
  const vcs = yield* VcsProcess.VcsProcess;
  const platform = yield* HostProcess.Platform;
  const spawnCwd = yield* HostProcess.WorkingDirectory;
  const emptyConfig = platform === "win32" ? "NUL" : "/dev/null";
  return yield* vcs.run({
    operation: "test.repository-authority",
    command: "git",
    cwd,
    spawnCwd,
    args: ["-C", cwd, "-c", "core.hooksPath=.", "-c", "core.fsync=none", ...args],
    env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: emptyConfig },
  });
});

const init = Effect.fn("FeatureProjectRepositoriesTest.init")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(root, { recursive: true });
  yield* git(root, "init", "--template=", "-b", "main");
  yield* git(
    root,
    "-c",
    "user.name=Repository authority",
    "-c",
    "user.email=repository-authority@example.test",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "--allow-empty",
    "-m",
    "initial",
  );
});

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const tmp = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-feature-project-repositories-" }),
  );
  const root = path.join(tmp, "primary");
  const tracked = path.join(tmp, "tracked");
  yield* init(root);
  yield* init(tracked);
  const nested = path.join(root, "nested");
  yield* fs.makeDirectory(nested);
  yield* projects.apply({
    ...projectEvent,
    sequence: 1,
    eventId: EventId.make("event:repository-authority:created"),
    type: "project.created",
    payload: {
      projectId,
      title: "Primary project",
      workspaceRoot: root,
      defaultModelSelection: null,
      scripts: [],
      trackedFolders: [
        { path: tracked, name: "Tracked repository" },
        { path: root, name: "Primary alias" },
        { path: nested, name: "Nested directory" },
        { path: path.join(tmp, "missing"), name: "Missing directory" },
      ],
      createdAt: at,
      updatedAt: at,
    },
  });
  const project = Option.getOrThrow(yield* projects.get(projectId));
  return { tmp, root, tracked, project };
});

const taskFixture = Effect.gen(function* () {
  const { tmp, root, tracked, project } = yield* fixture;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tasks = yield* TaskFolderStore.TaskFolderStore;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const taskRoot = path.join(tmp, "task");
  const projectWorktree = path.join(taskRoot, "primary");
  const trackedWorktree = path.join(taskRoot, "tracked");
  yield* fs.makeDirectory(taskRoot);
  yield* git(root, "worktree", "add", "--detach", projectWorktree, "HEAD");
  yield* git(tracked, "worktree", "add", "--detach", trackedWorktree, "HEAD");
  const task = {
    root: taskRoot,
    projectId,
    projectRoot: root,
    anchor: tmp,
    projectPath: projectWorktree,
    projectIsWorktree: true,
    repositories: [{ repositoryPath: tracked, worktreePath: trackedWorktree, name: "Tracked" }],
  };
  yield* tasks.put(task);
  const thread = makeThread(threadId, now, { projectId, worktreePath: trackedWorktree });
  yield* threads.apply(threadCreatedEvent("event:repository-authority:thread", thread));
  return { tmp, root, tracked, project, task, projectWorktree, trackedWorktree };
});

it.live("lists registered repositories and selects just the requested registration", () =>
  Effect.gen(function* () {
    const authority = yield* FeatureProjectRepositories.FeatureProjectRepositories;
    const { project, root, tracked } = yield* fixture;
    const repositories = yield* authority.projectRepositories(project);
    assert.deepEqual(
      repositories.map(({ name, root }) => ({ name, root })),
      [
        { name: "Primary project", root },
        { name: "Tracked repository", root: tracked },
      ],
    );
    const selected = repositories[1]!;
    assert.match(selected.id, /^[a-f0-9]{64}\.[a-f0-9]{64}$/);
    const actual = yield* VcsProcess.VcsProcess;
    const probed: string[] = [];
    yield* Effect.gen(function* () {
      const authority = yield* FeatureProjectRepositories.FeatureProjectRepositories;
      assert.deepEqual(yield* authority.projectRepositories(project, selected.id), [selected]);
      assert.deepEqual(yield* authority.projectRepositories(project, "bogus"), []);
      assert.deepEqual(
        yield* authority.projectRepositories(project, "0".repeat(64) + "." + "0".repeat(64)),
        [],
      );
    }).pipe(
      Effect.provide(Layer.fresh(FeatureProjectRepositories.layer)),
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) =>
          Effect.sync(() => probed.push(input.cwd)).pipe(Effect.andThen(actual.run(input))),
      }),
    );
    assert.deepEqual(probed, [tracked]);
  }).pipe(Effect.provide(testLayer)),
);

it.live("rejects a stale selection after replacing the checkout or its Git directory", () =>
  Effect.gen(function* () {
    const authority = yield* FeatureProjectRepositories.FeatureProjectRepositories;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { project, tmp, root } = yield* fixture;
    const [before] = yield* authority.projectRepositories(project);
    yield* fs.rename(root, path.join(tmp, "retired-primary"));
    yield* init(root);
    assert.deepEqual(yield* authority.projectRepositories(project, before!.id), []);
    const [replacement] = yield* authority.projectRepositories(project);
    const gitDir = path.join(root, ".git");
    const retiredGitDir = path.join(tmp, "retired-git");
    yield* fs.rename(gitDir, retiredGitDir);
    yield* fs.copy(retiredGitDir, gitDir);
    assert.deepEqual(yield* authority.projectRepositories(project, replacement!.id), []);
    assert.equal((yield* authority.projectRepositories(project))[0]?.root, root);
  }).pipe(Effect.provide(testLayer)),
);

it.live("limits thread checkout selection to the cwd worktree and its thread scope", () =>
  Effect.gen(function* () {
    const authority = yield* FeatureProjectRepositories.FeatureProjectRepositories;
    const threads = yield* ProjectionStore.ProjectionStoreV2;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { tmp, projectWorktree, trackedWorktree } = yield* taskFixture;
    const all = yield* authority.threadRepositories({ scope, threadCheckoutOnly: false });
    assert.deepEqual(
      all.map(({ root }) => root),
      [projectWorktree, trackedWorktree],
    );
    const onlyCwd = { scope, threadCheckoutOnly: true };
    const selected = all[1]!;
    assert.deepEqual(yield* authority.threadRepositories(onlyCwd), [selected]);
    assert.deepEqual(
      yield* authority.threadRepositories({ ...onlyCwd, repositoryId: selected.id }),
      [{ ...selected, sourceRoot: path.join(tmp, "tracked") }],
    );
    const other = makeThread(ThreadId.make("thread:other"), now, {
      projectId,
      worktreePath: trackedWorktree,
    });
    yield* threads.apply(threadCreatedEvent("event:repository-authority:other", other));
    assert.deepEqual(
      yield* authority.threadRepositories({
        ...onlyCwd,
        scope: { ...scope, threadId: other.id },
        repositoryId: selected.id,
      }),
      [],
    );

    const gitDirectory = yield* git(trackedWorktree, "rev-parse", "--absolute-git-dir");
    const gitDir = gitDirectory.stdout.trimEnd();
    const retiredGitDir = path.join(tmp, "retired-worktree-git");
    yield* fs.rename(gitDir, retiredGitDir);
    yield* fs.copy(retiredGitDir, gitDir);
    assert.deepEqual(
      yield* authority.threadRepositories({ ...onlyCwd, repositoryId: selected.id }),
      [],
    );
    assert.equal((yield* authority.threadRepositories(onlyCwd))[0]?.root, trackedWorktree);
  }).pipe(Effect.provide(testLayer)),
);

it.live("excludes task mappings outside the task or with a different Git common directory", () =>
  Effect.gen(function* () {
    const authority = yield* FeatureProjectRepositories.FeatureProjectRepositories;
    const path = yield* Path.Path;
    const tasks = yield* TaskFolderStore.TaskFolderStore;
    const { tmp, root, task, projectWorktree, tracked } = yield* taskFixture;
    const outsideWorktree = path.join(tmp, "outside-task");
    yield* git(root, "worktree", "add", "--detach", outsideWorktree, "HEAD");
    yield* tasks.put({
      ...task,
      projectPath: outsideWorktree,
      repositories: [{ repositoryPath: tracked, worktreePath: projectWorktree, name: "Tracked" }],
    });
    assert.deepEqual(yield* authority.threadRepositories({ scope, threadCheckoutOnly: false }), []);
  }).pipe(Effect.provide(testLayer)),
);

it.live("rejects unavailable environments, projects, and threads with a typed error", () =>
  Effect.gen(function* () {
    const authority = yield* FeatureProjectRepositories.FeatureProjectRepositories;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const threads = yield* ProjectionStore.ProjectionStoreV2;
    yield* fixture;
    const assertUnavailable = (unavailableScope: typeof scope) =>
      authority.threadRepositories({ scope: unavailableScope, threadCheckoutOnly: false }).pipe(
        Effect.flip,
        Effect.map((error) => {
          assert.instanceOf(error, FeatureProjectRepositories.FeatureProjectRepositoryError);
          assert.equal(error.reason, "unavailable");
        }),
      );
    yield* assertUnavailable({ ...scope, environmentId: EnvironmentId.make("environment:other") });
    yield* assertUnavailable({ ...scope, projectId: ProjectId.make("project:missing") });
    yield* assertUnavailable(scope);
    const foreign = makeThread(ThreadId.make("thread:foreign"), now, {
      projectId: ProjectId.make("project:other"),
    });
    yield* threads.apply(threadCreatedEvent("event:repository-authority:foreign", foreign));
    yield* assertUnavailable({ ...scope, threadId: foreign.id });
    const thread = makeThread(threadId, now, { projectId });
    yield* threads.apply(threadCreatedEvent("event:repository-authority:active", thread));
    const active = yield* authority.threadRepositories({ scope, threadCheckoutOnly: true });
    assert.lengthOf(active, 1);
    yield* threads.apply({
      id: EventId.make("event:repository-authority:archived"),
      type: "thread.archived",
      threadId,
      occurredAt: now,
      payload: { ...thread, archivedAt: now },
    });
    yield* assertUnavailable(scope);
    yield* threads.apply({
      id: EventId.make("event:repository-authority:deleted"),
      type: "thread.deleted",
      threadId,
      occurredAt: now,
      payload: { ...thread, deletedAt: now },
    });
    yield* assertUnavailable(scope);
    yield* projects.apply({
      ...projectEvent,
      sequence: 2,
      eventId: EventId.make("event:repository-authority:project-archived"),
      type: "project.meta-updated",
      payload: { projectId, archivedAt: at, updatedAt: at },
    });
    const remaining = makeThread(ThreadId.make("thread:remaining"), now, { projectId });
    yield* threads.apply(threadCreatedEvent("event:repository-authority:remaining", remaining));
    yield* assertUnavailable({ ...scope, threadId: remaining.id });
    yield* projects.apply({
      ...projectEvent,
      sequence: 3,
      eventId: EventId.make("event:repository-authority:project-deleted"),
      type: "project.deleted",
      payload: { projectId, deletedAt: at },
    });
    yield* assertUnavailable({ ...scope, threadId: remaining.id });
  }).pipe(Effect.provide(testLayer)),
);

it.live("maps the same project repository IDs to shared and task-folder checkouts", () =>
  Effect.gen(function* () {
    const authority = yield* FeatureProjectRepositories.FeatureProjectRepositories;
    const { project, root, tracked, projectWorktree, trackedWorktree } = yield* taskFixture;
    const inventory = yield* authority.projectInventory(project);
    const all = yield* authority.threadRepositories({ scope, threadCheckoutOnly: false });
    assert.deepEqual(
      inventory.repositories.map(({ id, root }) => ({ id, root })),
      [
        { id: all[0]!.projectRepositoryId, root },
        { id: all[1]!.projectRepositoryId, root: tracked },
      ],
    );
    const primaryId = inventory.repositories[0]!.id;
    const trackedId = inventory.repositories[1]!.id;
    assert.match(primaryId, /^[a-f0-9]{64}$/);
    assert.deepEqual(
      yield* inventory.checkouts([null, trackedWorktree]),
      new Map<
        string | null,
        readonly {
          repositoryId: string;
          checkout: string;
        }[]
      >([
        [
          null,
          [
            { repositoryId: primaryId, checkout: root },
            { repositoryId: trackedId, checkout: tracked },
          ],
        ],
        [
          trackedWorktree,
          [
            { repositoryId: primaryId, checkout: projectWorktree },
            { repositoryId: trackedId, checkout: trackedWorktree },
          ],
        ],
      ]),
    );
  }).pipe(Effect.provide(testLayer)),
);
