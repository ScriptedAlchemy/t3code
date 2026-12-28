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

const environmentId = EnvironmentId.make("environment:repository-replacement");
const projectId = ProjectId.make("project:repository-replacement");
const threadId = ThreadId.make("thread:repository-replacement");
const scope = { environmentId, projectId, threadId };
const shared = { scope, threadCheckoutOnly: false };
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

const git = Effect.fn("FeatureProjectRepositoriesReplacementTest.git")(function* (
  cwd: string,
  ...args: ReadonlyArray<string>
) {
  const vcs = yield* VcsProcess.VcsProcess;
  const platform = yield* HostProcess.Platform;
  const spawnCwd = yield* HostProcess.WorkingDirectory;
  const emptyConfig = platform === "win32" ? "NUL" : "/dev/null";
  return yield* vcs.run({
    operation: "test.repository-replacement",
    command: "git",
    cwd,
    spawnCwd,
    args: ["-C", cwd, "-c", "core.hooksPath=.", "-c", "core.fsync=none", ...args],
    env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: emptyConfig },
  });
});

const init = Effect.fn("FeatureProjectRepositoriesReplacementTest.init")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(root, { recursive: true });
  yield* git(root, "init", "--template=", "-b", "main");
  yield* git(
    root,
    "-c",
    "user.name=Repository replacement",
    "-c",
    "user.email=repository-replacement@example.test",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "--allow-empty",
    "-m",
    "initial",
  );
});

/** A project whose primary checkout and one tracked folder are separate Git repositories. */
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const tmp = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-feature-repository-replacement-" }),
  );
  const root = path.join(tmp, "primary");
  const tracked = path.join(tmp, "tracked");
  yield* init(root);
  yield* init(tracked);
  yield* projects.apply({
    ...projectEvent,
    sequence: 1,
    eventId: EventId.make("event:repository-replacement:created"),
    type: "project.created",
    payload: {
      projectId,
      title: "Primary project",
      workspaceRoot: root,
      defaultModelSelection: null,
      scripts: [],
      trackedFolders: [{ path: tracked, name: "Tracked repository" }],
      createdAt: at,
      updatedAt: at,
    },
  });
  const project = Option.getOrThrow(yield* projects.get(projectId));
  return { tmp, root, tracked, project, projects, threads };
});

/** Registers a shared-checkout thread, which sees every tracked folder at its original path. */
const sharedFixture = Effect.gen(function* () {
  const context = yield* fixture;
  const thread = makeThread(threadId, now, { projectId });
  yield* context.threads.apply(threadCreatedEvent("event:repository-replacement:thread", thread));
  return context;
});

/** Captures the tracked folder's project and thread ids, both bound to its current checkout. */
const trackedSelections = Effect.fn("FeatureProjectRepositoriesReplacementTest.trackedSelections")(
  function* (project: ProjectStore.ProjectRow, tracked: string) {
    const authority = yield* FeatureProjectRepositories.FeatureProjectRepositories;
    const projectEntry = (yield* authority.projectRepositories(project)).find(
      (entry) => entry.root === tracked,
    );
    const threadEntry = (yield* authority.threadRepositories(shared)).find(
      (entry) => entry.root === tracked,
    );
    assert.isDefined(projectEntry);
    assert.isDefined(threadEntry);
    assert.deepEqual(yield* authority.projectRepositories(project, projectEntry.id), [
      projectEntry,
    ]);
    assert.deepEqual(
      yield* authority.threadRepositories({ ...shared, repositoryId: threadEntry.id }),
      [{ ...threadEntry, sourceRoot: tracked }],
    );
    return { projectEntry, threadEntry };
  },
);

/** Neither stale id may select anything, and fresh listings never reissue either id. */
const assertRetired = Effect.fn("FeatureProjectRepositoriesReplacementTest.assertRetired")(
  function* (
    project: ProjectStore.ProjectRow,
    before: Effect.Success<ReturnType<typeof trackedSelections>>,
  ) {
    const authority = yield* FeatureProjectRepositories.FeatureProjectRepositories;
    assert.deepEqual(yield* authority.projectRepositories(project, before.projectEntry.id), []);
    assert.deepEqual(
      yield* authority.threadRepositories({ ...shared, repositoryId: before.threadEntry.id }),
      [],
    );
    const projectIds = (yield* authority.projectRepositories(project)).map(({ id }) => id);
    const threadIds = (yield* authority.threadRepositories(shared)).map(({ id }) => id);
    assert.notInclude(projectIds, before.projectEntry.id);
    assert.notInclude(threadIds, before.threadEntry.id);
  },
);

it.live("retires a tracked folder's ids after it is renamed away and re-initialized", () =>
  Effect.gen(function* () {
    const authority = yield* FeatureProjectRepositories.FeatureProjectRepositories;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { tmp, tracked, project } = yield* sharedFixture;
    const before = yield* trackedSelections(project, tracked);
    yield* fs.rename(tracked, path.join(tmp, "retired-tracked"));
    yield* init(tracked);
    yield* assertRetired(project, before);
    const replacement = (yield* authority.projectRepositories(project)).find(
      (entry) => entry.root === tracked,
    );
    assert.isDefined(replacement);
    assert.notEqual(replacement.id, before.projectEntry.id);
  }).pipe(Effect.provide(testLayer)),
);

it.live(
  "retires a tracked folder's ids after it is replaced by a symlink to another repository",
  () =>
    Effect.gen(function* () {
      const authority = yield* FeatureProjectRepositories.FeatureProjectRepositories;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { tmp, tracked, project } = yield* sharedFixture;
      const before = yield* trackedSelections(project, tracked);
      const elsewhere = path.join(tmp, "elsewhere");
      yield* init(elsewhere);
      yield* fs.rename(tracked, path.join(tmp, "retired-tracked"));
      yield* fs.symlink(elsewhere, tracked);
      yield* assertRetired(project, before);
      const roots = (yield* authority.projectRepositories(project)).map(({ root }) => root);
      assert.notInclude(roots, tracked);
    }).pipe(Effect.provide(testLayer)),
);

it.live("retires a tracked folder's ids after its .git directory is replaced in place", () =>
  Effect.gen(function* () {
    const authority = yield* FeatureProjectRepositories.FeatureProjectRepositories;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { tmp, tracked, project } = yield* sharedFixture;
    const before = yield* trackedSelections(project, tracked);
    const gitDir = path.join(tracked, ".git");
    const retiredGitDir = path.join(tmp, "retired-tracked-git");
    yield* fs.rename(gitDir, retiredGitDir);
    yield* fs.copy(retiredGitDir, gitDir);
    yield* assertRetired(project, before);
    // The same path is still a valid repository and is listed again under a new id.
    const replacement = (yield* authority.threadRepositories(shared)).find(
      (entry) => entry.root === tracked,
    );
    assert.isDefined(replacement);
    assert.notEqual(replacement.id, before.threadEntry.id);
  }).pipe(Effect.provide(testLayer)),
);

it.live("retires a tracked folder's ids once the project stops tracking it", () =>
  Effect.gen(function* () {
    const authority = yield* FeatureProjectRepositories.FeatureProjectRepositories;
    const { root, tracked, project, projects } = yield* sharedFixture;
    const before = yield* trackedSelections(project, tracked);
    const primaryProject = (yield* authority.projectRepositories(project)).find(
      (entry) => entry.root === root,
    );
    const primaryThread = (yield* authority.threadRepositories(shared)).find(
      (entry) => entry.root === root,
    );
    assert.isDefined(primaryProject);
    assert.isDefined(primaryThread);
    yield* projects.apply({
      ...projectEvent,
      sequence: 2,
      eventId: EventId.make("event:repository-replacement:untracked"),
      type: "project.meta-updated",
      payload: { projectId, trackedFolders: [], updatedAt: at },
    });
    const updated = Option.getOrThrow(yield* projects.get(projectId));
    assert.deepEqual(updated.trackedFolders, []);
    yield* assertRetired(updated, before);
    assert.deepEqual(yield* authority.projectRepositories(updated, primaryProject.id), [
      primaryProject,
    ]);
    assert.deepEqual(
      yield* authority.threadRepositories({ ...shared, repositoryId: primaryThread.id }),
      [{ ...primaryThread, sourceRoot: root }],
    );
    assert.deepEqual(
      (yield* authority.projectRepositories(updated)).map(({ root }) => root),
      [root],
    );
  }).pipe(Effect.provide(testLayer)),
);

it.live(
  "retires a task thread's tracked worktree id after the worktree is removed and re-added",
  () =>
    Effect.gen(function* () {
      const authority = yield* FeatureProjectRepositories.FeatureProjectRepositories;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tasks = yield* TaskFolderStore.TaskFolderStore;
      const { tmp, root, tracked, threads } = yield* fixture;
      const taskRoot = path.join(tmp, "task");
      const projectWorktree = path.join(taskRoot, "primary");
      const trackedWorktree = path.join(taskRoot, "tracked");
      yield* fs.makeDirectory(taskRoot);
      yield* git(root, "worktree", "add", "--detach", projectWorktree, "HEAD");
      yield* git(tracked, "worktree", "add", "--detach", trackedWorktree, "HEAD");
      yield* tasks.put({
        root: taskRoot,
        projectId,
        projectRoot: root,
        anchor: tmp,
        projectPath: projectWorktree,
        projectIsWorktree: true,
        repositories: [{ repositoryPath: tracked, worktreePath: trackedWorktree, name: "Tracked" }],
      });
      const thread = makeThread(threadId, now, { projectId, worktreePath: trackedWorktree });
      yield* threads.apply(threadCreatedEvent("event:repository-replacement:task-thread", thread));

      const all = yield* authority.threadRepositories(shared);
      assert.deepEqual(
        all.map(({ root }) => root),
        [projectWorktree, trackedWorktree],
      );
      const [primaryEntry, trackedEntry] = all as [(typeof all)[number], (typeof all)[number]];
      assert.deepEqual(
        yield* authority.threadRepositories({ ...shared, repositoryId: trackedEntry.id }),
        [{ ...trackedEntry, sourceRoot: tracked }],
      );

      yield* git(tracked, "worktree", "remove", trackedWorktree);
      // The thread's cwd is gone, so the thread has no checkout context at all.
      const missing = yield* authority
        .threadRepositories({ ...shared, repositoryId: trackedEntry.id })
        .pipe(Effect.flip);
      assert.instanceOf(missing, FeatureProjectRepositories.FeatureProjectRepositoryError);
      assert.equal(missing.reason, "unavailable");
      yield* git(tracked, "worktree", "add", "--detach", trackedWorktree, "HEAD");

      assert.deepEqual(
        yield* authority.threadRepositories({ ...shared, repositoryId: trackedEntry.id }),
        [],
      );
      const readded = (yield* authority.threadRepositories(shared)).find(
        (entry) => entry.root === trackedWorktree,
      );
      assert.isDefined(readded);
      assert.notEqual(readded.id, trackedEntry.id);
      // The project-level identity names the source repository, which did not change.
      assert.equal(readded.projectRepositoryId, trackedEntry.projectRepositoryId);
      assert.deepEqual(
        yield* authority.threadRepositories({ ...shared, repositoryId: primaryEntry.id }),
        [{ ...primaryEntry, sourceRoot: root }],
      );
    }).pipe(Effect.provide(testLayer)),
);
