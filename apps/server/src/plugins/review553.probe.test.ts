import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  IssueTrackerKind,
  ProjectId,
  SourceControlProviderKind,
  ThreadId,
} from "@t3tools/contracts";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as CheckoutOwnership from "./checkoutOwnership.ts";
import * as FeatureCheckoutIdentity from "./FeatureCheckoutIdentity.ts";
import { readOpenIssues } from "./FeatureOpenIssues.ts";
import { readOpenPullRequests } from "./FeatureOpenPullRequests.ts";
import * as FeatureProjectRepositories from "./FeatureProjectRepositories.ts";

const environmentId = EnvironmentId.make("environment:project-worktrees");
const primaryProjectId = ProjectId.make("project:project-worktrees");
const otherProjectId = ProjectId.make("project:other");
const at = "2026-11-01T00:00:00.000Z";
const createdAt = at;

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

/** What a thread of the project may read: its own checkout, then the project's repositories. */
const threadReads = Effect.fn("ProjectWorktreesTest.threadReads")(function* (
  projectId: ProjectId,
  workspaceRoot: string,
  worktreePath: string | null = null,
  projectFolder = false,
) {
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const checkouts = yield* FeatureCheckoutIdentity.FeatureCheckoutIdentity;
  const repositories = yield* FeatureProjectRepositories.FeatureProjectRepositories;
  const threadId = ThreadId.make(`thread:reads:${worktreePath ?? workspaceRoot}`);
  if ((yield* threads.getThreadShell(threadId)) === null) {
    const thread = makeThread(threadId, DateTime.makeUnsafe(at), { projectId, worktreePath });
    yield* threads.apply(threadCreatedEvent(`event:${threadId}`, thread));
  }
  const listed = yield* repositories.threadRepositories({
    scope: { environmentId, projectId, threadId },
    threadCheckoutOnly: false,
    projectFolder,
  });
  return {
    // queryProjectRoot and the thread's own worker query both start from this capture.
    root: yield* checkouts.capture(worktreePath ?? workspaceRoot).pipe(Effect.isSuccess),
    repositories: listed.map(({ root }) => root).toSorted(),
  };
});

const git = Effect.fn("ProjectWorktreesTest.git")(function* (
  cwd: string,
  ...args: ReadonlyArray<string>
) {
  const vcs = yield* VcsProcess.VcsProcess;
  const platform = yield* HostProcess.Platform;
  const result = yield* vcs.run({
    operation: "test.project-worktrees",
    command: "git",
    cwd,
    spawnCwd: yield* HostProcess.WorkingDirectory,
    args: ["-C", cwd, "-c", "core.hooksPath=.", "-c", "core.fsync=none", ...args],
    env: {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: platform === "win32" ? "NUL" : "/dev/null",
    },
  });
  return result.stdout.trim();
});

const commit = (root: string) =>
  git(
    root,
    "-c",
    "user.name=Worktrees",
    "-c",
    "user.email=worktrees@example.test",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "--allow-empty",
    "-m",
    "initial",
  );

const init = Effect.fn("ProjectWorktreesTest.init")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(root, { recursive: true });
  yield* git(root, "init", "--template=", "-b", "main");
  yield* commit(root);
});

const makeProject = Effect.fn("ProjectWorktreesTest.makeProject")(function* (
  workspaceRoot: string,
  tracked: ReadonlyArray<string> = [],
  projectId = primaryProjectId,
  /** Repositories T3 found in the project's folder itself. */
  found: ReadonlyArray<string> = [],
) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const sequence = (yield* projects.list()).length + 1;
  yield* projects.apply({
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: at,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    sequence,
    eventId: EventId.make(`event:${projectId}:created`),
    type: "project.created",
    payload: {
      projectId,
      title: "Primary project",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      trackedFolders: [
        ...tracked.map((path) => ({ path, name: "Tracked repository" })),
        ...found.map((path) => ({ path, name: "Found repository", discovered: true })),
      ],
      createdAt: at,
      updatedAt: at,
    },
  });
  return Option.getOrThrow(yield* projects.get(projectId));
});

const removeProject = Effect.fn("ProjectWorktreesTest.removeProject")(function* (
  projectId: ProjectId,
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
    sequence: 1_000 + (yield* projects.list()).length,
    eventId: EventId.make(`event:${projectId}:deleted`),
    type: "project.deleted",
    payload: { projectId, deletedAt: at },
  });
});

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repositories = yield* FeatureProjectRepositories.FeatureProjectRepositories;
  const tmp = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-project-worktrees-" }),
  );
  const at = (...names: ReadonlyArray<string>) => path.join(tmp, ...names);
  const root = at("primary");
  yield* init(root);
  const names = Effect.fn("ProjectWorktreesTest.names")(function* (
    project: ProjectStore.ProjectRow,
  ) {
    const listing = yield* repositories.projectWorktrees(project);
    return { ...listing, names: listing.worktrees.map(({ name }) => name).toSorted() };
  });
  return { fs, path, repositories, at, root, names };
});

// ---- Review probes for #553/#555 (local only) ----

const capture = (path: string) =>
  Effect.gen(function* () {
    const checkouts = yield* FeatureCheckoutIdentity.FeatureCheckoutIdentity;
    return yield* checkouts.capture(path).pipe(Effect.isSuccess);
  });

it.live(
  "R1: a release without projectFolder still reads a --separate-git-dir checkout, as on main",
  () =>
    Effect.gen(function* () {
      const { at, fs } = yield* fixture;
      const root = at("separate");
      yield* fs.makeDirectory(at("store"), { recursive: true });
      yield* git(at("store"), "init", "--template=", "-b", "main", "--separate-git-dir", at("store", "repo.git"), root);
      yield* commit(root);
      const project = yield* makeProject(root);
      const repositories = yield* FeatureProjectRepositories.FeatureProjectRepositories;
      // main: projectRepositories lists it and FeatureCheckoutIdentity.capture accepts it.
      const listed = yield* repositories.projectRepositories(project);
      expect({ listed: listed.map(({ root }) => root), capture: yield* capture(root) }).toEqual({
        listed: [root],
        capture: true,
      });
    }).pipe(Effect.provide(testLayer)),
);

it.live(
  "R2: a release without projectFolder is not given another project's nested repository",
  () =>
    Effect.gen(function* () {
      const { at, root, repositories } = yield* fixture;
      const nested = at("primary", "nested");
      yield* init(nested);
      const project = yield* makeProject(root, [], primaryProjectId, [nested]);
      yield* makeProject(nested, [], otherProjectId);
      const listed = yield* repositories.projectRepositories(project);
      const inventory = yield* repositories.projectInventory(project);
      expect({
        listed: listed.map((entry) => entry.root),
        worker: inventory.repositories.map((entry) => entry.root),
      }).toEqual({ listed: [root], worker: [root] });
    }).pipe(Effect.provide(testLayer)),
);

it.live("K1 (H4): a withheld discovery does not take one of the 128 discovery slots", () =>
  Effect.gen(function* () {
    const { at, fs, repositories } = yield* fixture;
    const workspace = at("plain");
    yield* fs.makeDirectory(workspace, { recursive: true });
    const hidden = at("plain", "a-hidden");
    yield* init(hidden);
    const visible = Array.from({ length: 128 }, (_, i) => at("plain", `b-${String(i).padStart(3, "0")}`));
    yield* Effect.forEach(
      visible,
      (folder) => fs.makeDirectory(folder, { recursive: true }).pipe(Effect.andThen(git(folder, "init", "--template=", "-q"))),
      { concurrency: 16, discard: true },
    );
    const project = yield* makeProject(workspace);
    yield* makeProject(hidden, [], otherProjectId);
    const listed = yield* repositories.projectRepositories(project, undefined, true);
    expect(listed.length).toBe(128);
    expect(listed.some(({ root }) => root === hidden)).toBe(false);
  }).pipe(Effect.provide(testLayer)),
  120_000,
);

it.live("K2: a workspace grant stops verifying once the thread's .git is repointed", () =>
  Effect.gen(function* () {
    const { at, root, fs, repositories } = yield* fixture;
    const worktree = at("topic");
    yield* git(root, "worktree", "add", "-b", "topic", worktree);
    yield* makeProject(root);
    yield* threadReads(primaryProjectId, root, worktree);
    const grant = yield* repositories.workspaceAccess(primaryProjectId, worktree);
    expect(yield* Effect.isSuccess(grant.verify)).toBe(true);
    const other = at("elsewhere");
    yield* init(other);
    yield* git(other, "worktree", "add", "-b", "taken", at("taken"));
    const pointer = (yield* fs.readFileString(at("taken", ".git"))).trim();
    yield* fs.writeFileString(path(worktree, ".git"), pointer + "\n");
    expect(yield* Effect.isSuccess(grant.verify)).toBe(false);
  }).pipe(Effect.provide(testLayer)),
);
const path = (...parts: ReadonlyArray<string>) => parts.join("/");

it.live("K3: this project's worktree placed inside another project's folder is withheld", () =>
  Effect.gen(function* () {
    const { at, root, fs, repositories } = yield* fixture;
    const other = at("other-plain");
    yield* fs.makeDirectory(other, { recursive: true });
    yield* makeProject(other, [], otherProjectId);
    const worktree = at("other-plain", "wt");
    yield* git(root, "worktree", "add", "-b", "wt", worktree);
    yield* makeProject(root);
    yield* threadReads(primaryProjectId, root, worktree);
    expect(yield* Effect.isSuccess(repositories.workspaceAccess(primaryProjectId, worktree))).toBe(false);
  }).pipe(Effect.provide(testLayer)),
);

it.live("K4 (H1): a subfolder project inside another project's repository proves no repository", () =>
  Effect.gen(function* () {
    const { at, root, fs, repositories } = yield* fixture;
    yield* makeProject(root, [], otherProjectId);
    const sub = at("primary", "sub");
    yield* fs.makeDirectory(sub);
    const project = yield* makeProject(sub);
    const { folders } = yield* repositories.readableFolders(project, true);
    expect(folders.has(sub)).toBe(false);
  }).pipe(Effect.provide(testLayer)),
);

it.live("K2b: a workspace grant stops verifying once the worktree is replaced by another of its repository", () =>
  Effect.gen(function* () {
    const { at, root, repositories } = yield* fixture;
    const worktree = at("topic");
    yield* git(root, "worktree", "add", "-b", "topic", worktree);
    yield* makeProject(root);
    yield* threadReads(primaryProjectId, root, worktree);
    const grant = yield* repositories.workspaceAccess(primaryProjectId, worktree);
    yield* git(root, "worktree", "remove", "--force", worktree);
    yield* git(root, "worktree", "add", "-b", "replacement", worktree);
    expect(yield* Effect.isSuccess(repositories.workspaceAccess(primaryProjectId, worktree))).toBe(true);
    expect(yield* Effect.isSuccess(grant.verify)).toBe(false);
  }).pipe(Effect.provide(testLayer)),
);

it.live.each(["project through a link", "other project through a link"] as const)(
  "S1: another project's repository stays withheld when %s",
  (variant) =>
    Effect.gen(function* () {
      const { at, fs, repositories } = yield* fixture;
      const real = at("real-workspace");
      const nested = at("real-workspace", "x");
      yield* fs.makeDirectory(real, { recursive: true });
      yield* init(nested);
      yield* fs.writeFileString(at("real-workspace", "x", "secret-name.ts"), "x");
      yield* fs.writeFileString(at("real-workspace", "readme.md"), "x");
      yield* fs.symlink(real, at("link-workspace"));
      const ownRoot = variant === "project through a link" ? at("link-workspace") : real;
      const otherRoot =
        variant === "project through a link" ? nested : at("link-workspace", "x");
      yield* makeProject(otherRoot, [], otherProjectId);
      const project = yield* makeProject(ownRoot);
      const listed = yield* repositories.projectRepositories(project, undefined, true);
      const folder = yield* repositories.projectFolder(project);
      expect({
        listed: listed.length,
        files: folder.files.map((file) => file.path),
        repositories: folder.repositories.length,
      }).toEqual({ listed: 0, files: ["readme.md"], repositories: 0 });
    }).pipe(Effect.provide(testLayer)),
);
