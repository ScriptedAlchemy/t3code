import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "effect-rstest";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { VcsProcessTimeoutError } from "@t3tools/contracts/vcs";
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

it.live("a withheld discovery does not take one of the 128 discovery slots", () =>
  Effect.gen(function* () {
    const { at, fs, repositories } = yield* fixture;
    const workspace = at("plain");
    yield* fs.makeDirectory(workspace, { recursive: true });
    const hidden = at("plain", "a-hidden");
    yield* init(hidden);
    const visible = Array.from({ length: 128 }, (_, i) =>
      at("plain", `b-${String(i).padStart(3, "0")}`),
    );
    yield* Effect.forEach(
      visible,
      (folder) =>
        fs
          .makeDirectory(folder, { recursive: true })
          .pipe(Effect.andThen(git(folder, "init", "--template=", "-q"))),
      { concurrency: 4, discard: true },
    );
    const project = yield* makeProject(workspace);
    yield* makeProject(hidden, [], otherProjectId);
    const listed = yield* repositories.projectRepositories(project, undefined, true);
    expect(listed.length).toBe(128);
    expect(listed.some(({ root }) => root === hidden)).toBe(false);
  }).pipe(Effect.provide(testLayer)),
);

it.live(
  "a workspace grant stops verifying once the worktree is replaced by another of its repository",
  () =>
    Effect.gen(function* () {
      const { at, root, repositories } = yield* fixture;
      const worktree = at("topic");
      yield* git(root, "worktree", "add", "-b", "topic", worktree);
      yield* makeProject(root);
      yield* threadReads(primaryProjectId, root, worktree);
      const grant = yield* repositories.workspaceAccess(primaryProjectId, worktree);
      yield* git(root, "worktree", "remove", "--force", worktree);
      yield* git(root, "worktree", "add", "-b", "replacement", worktree);
      expect(
        yield* Effect.isSuccess(repositories.workspaceAccess(primaryProjectId, worktree)),
      ).toBe(true);
      expect(yield* Effect.isSuccess(grant.verify)).toBe(false);
    }).pipe(Effect.provide(testLayer)),
);

it.live("rechecks a thread's Git store even when reusing its ordinary checkout proof", () =>
  Effect.gen(function* () {
    const { at, root, repositories } = yield* fixture;
    const checkout = at("primary", "nested");
    yield* init(checkout);
    yield* makeProject(root);
    const grant = yield* repositories.workspaceAccess(primaryProjectId, checkout);
    yield* makeProject(at("primary", "nested", ".git"), [], otherProjectId);
    expect(yield* Effect.flip(grant.verify)).toMatchObject({ reason: "unavailable" });
  }).pipe(Effect.provide(testLayer)),
);

it.live("this project's worktree placed inside another project's folder is withheld", () =>
  Effect.gen(function* () {
    const { at, root, fs, repositories } = yield* fixture;
    const other = at("other-plain");
    yield* fs.makeDirectory(other, { recursive: true });
    yield* makeProject(other, [], otherProjectId);
    const worktree = at("other-plain", "wt");
    yield* git(root, "worktree", "add", "-b", "wt", worktree);
    yield* makeProject(root);
    yield* threadReads(primaryProjectId, root, worktree);
    expect(yield* Effect.isSuccess(repositories.workspaceAccess(primaryProjectId, worktree))).toBe(
      false,
    );
  }).pipe(Effect.provide(testLayer)),
);

it.live.each(["empty", "clone", "symlink"] as const)(
  "requires a backlink for scoped access to a separate Git directory (%s)",
  (kind) =>
    Effect.gen(function* () {
      const { at, root, fs, repositories } = yield* fixture;
      const folder = at("separate");
      const store = at("store.git");
      if (kind === "empty") {
        yield* git(root, "init", "--template=", "--separate-git-dir", store, folder);
      } else {
        yield* fs.writeFileString(at("primary", "tracked"), "local");
        yield* git(root, "add", "tracked");
        yield* commit(root);
        yield* git(root, "clone", "--template=", "--separate-git-dir", store, root, folder);
        if (kind === "symlink") {
          yield* fs.remove(at("separate", ".git"));
          yield* fs.symlink(store, at("separate", ".git"));
        }
      }
      const project = yield* makeProject(folder);
      expect(yield* threadReads(primaryProjectId, folder)).toEqual({
        root: true,
        repositories: [folder],
      });
      const marked = yield* repositories.projectRepositories(project, undefined, true);
      expect([...marked]).toMatchObject([{ root: folder, checkoutUnavailable: true }]);
      yield* git(folder, "config", "core.worktree", folder);
      const repaired = yield* repositories.projectRepositories(project, undefined, true);
      expect(repaired[0]?.checkoutUnavailable).toBeUndefined();
      expect(repaired[0]?.id).not.toEqual(marked[0]?.id);
      expect(yield* repositories.projectRepositories(project, marked[0]!.id, true)).toEqual([]);
      expect(yield* threadReads(primaryProjectId, folder, null, true)).toEqual({
        root: true,
        repositories: [folder],
      });
      const wrong = at("unrelated");
      yield* fs.makeDirectory(wrong);
      yield* fs.writeFileString(at("unrelated", ".git"), "gitdir: " + store + "\n");
      const checkouts = yield* FeatureCheckoutIdentity.FeatureCheckoutIdentity;
      expect(yield* Effect.isFailure(checkouts.capture(wrong))).toBe(true);
    }).pipe(Effect.provide(testLayer)),
);

it.live("a surrounding checkout grants remote reads only for a tracked subfolder", () =>
  Effect.gen(function* () {
    const { at, root, fs, repositories } = yield* fixture;
    yield* makeProject(root, [], otherProjectId);
    const sub = at("primary", "sub");
    yield* fs.makeDirectory(sub);
    const project = yield* makeProject(sub);
    const projects = yield* ProjectStore.ProjectStoreV2;
    const issues = (scoped: boolean, gitDirectory?: string) =>
      readOpenIssues(
        project,
        projects,
        {
          list: (_query, proof) => {
            expect(proof?.gitDirectory).toBe(gitDirectory);
            return Effect.succeed({
              entries: [],
              errors: [],
              viewers: {},
              nextCursors: {},
              trackers: [
                {
                  tracker: IssueTrackerKind.make("linear"),
                  host: "tracker.example",
                  projectCount: 1,
                  capabilities: null,
                  configured: true,
                  detail: null,
                },
              ],
            });
          },
        },
        repositories,
        Effect.succeed(true),
        scoped,
      );
    yield* fs.writeFileString(at("primary", "sub", "file"), "tracked");
    for (const scoped of [true, false]) {
      const plain = yield* repositories.readableFolders(project, true, scoped);
      expect(plain.folders.get(sub)).toEqual({ key: expect.any(String), gitDirectory: undefined });
      expect(plain.complete).toBe(true);
      expect(yield* issues(scoped)).toMatchObject({ issues: [], partial: false });
    }
    yield* git(root, "add", "sub/file");
    yield* commit(root);
    for (const scoped of [true, false]) {
      const current = yield* repositories.readableFolders(project, true, scoped);
      expect(current.folders.get(sub)?.gitDirectory).toBe(at("primary", ".git"));
      expect(yield* issues(scoped, at("primary", ".git"))).toMatchObject({
        issues: [],
        partial: false,
      });
    }
  }).pipe(Effect.provide(testLayer)),
);

it.live("rechecks the thread grant when another project takes its worktree during resolution", () =>
  Effect.gen(function* () {
    const { at, root, fs } = yield* fixture;
    const parent = at("other");
    const worktree = at("other", "worktree");
    yield* fs.makeDirectory(parent);
    yield* git(root, "worktree", "add", "-b", "topic", worktree);
    yield* makeProject(root);
    const initial = yield* threadReads(primaryProjectId, root, worktree, true);
    expect(initial.repositories).toEqual([worktree]);
    const real = yield* CheckoutOwnership.CheckoutOwnership.pipe(
      Effect.provide(CheckoutOwnership.layer),
    );
    const claim = makeProject(parent, [], otherProjectId).pipe(
      Effect.provideService(ProjectStore.ProjectStoreV2, yield* ProjectStore.ProjectStoreV2),
      Effect.orDie,
    );
    const service = yield* FeatureProjectRepositories.FeatureProjectRepositories.pipe(
      Effect.provide(
        Layer.fresh(FeatureProjectRepositories.layerFromOwnership).pipe(
          Layer.provide(
            Layer.succeed(CheckoutOwnership.CheckoutOwnership, {
              ...real,
              resolveCheckout: (folder) =>
                real
                  .resolveCheckout(folder)
                  .pipe(
                    Effect.tap(() =>
                      folder === worktree ? claim.pipe(Effect.asVoid) : Effect.void,
                    ),
                  ),
            }),
          ),
        ),
      ),
    );
    const result = yield* service
      .threadRepositories({
        scope: {
          environmentId,
          projectId: primaryProjectId,
          threadId: ThreadId.make("thread:reads:" + worktree),
        },
        threadCheckoutOnly: false,
        projectFolder: true,
      })
      .pipe(Effect.result);
    expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "unavailable" } });
  }).pipe(Effect.provide(testLayer)),
);

it.live("proves the enclosing checkout for a subfolder and binds its Git directory", () =>
  Effect.gen(function* () {
    const { at, root, fs, repositories } = yield* fixture;
    const sub = at("primary", "src");
    yield* fs.makeDirectory(sub);
    const project = yield* makeProject(sub);
    yield* fs.writeFileString(at("primary", "src", "file"), "tracked");
    yield* git(root, "add", "src/file");
    const read = repositories.readableFolders(project);
    const first = (yield* read).folders.get(sub);
    expect(first?.gitDirectory).toBe(at("primary", ".git"));
    expect(first?.key).toBeTruthy();
    yield* fs.rename(at("primary", ".git"), at("saved"));
    yield* init(at("other"));
    yield* fs.writeFileString(at("primary", ".git"), `gitdir: ${at("other", ".git")}\n`);
    expect((yield* read).folders.has(sub)).toBe(false);
    yield* fs.remove(at("primary", ".git"));
    yield* git(root, "init", "--template=", "-b", "main");
    yield* git(root, "add", "src/file");
    const repaired = (yield* read).folders.get(sub);
    expect(repaired?.gitDirectory).toBe(first?.gitDirectory);
    expect(repaired?.key).not.toBe(first?.key);
  }).pipe(Effect.provide(testLayer)),
);

it.live("accepts another spelling only if it names the same directory", () =>
  Effect.gen(function* () {
    const { at, root, fs, repositories } = yield* fixture;
    const alias = at("PRIMARY");
    const project = yield* makeProject(alias);
    const listed = yield* repositories.projectRepositories(project, undefined, true);
    expect(listed.length).toBe((yield* fs.exists(alias)) ? 1 : 0);
    if (listed.length) expect(listed.incomplete).toBeUndefined();
    expect(yield* fs.exists(root)).toBe(true);
  }).pipe(Effect.provide(testLayer)),
);

it.live("filters thread bindings, worker inventory and checkout paths together", () =>
  Effect.gen(function* () {
    const { at, root, repositories } = yield* fixture;
    const hidden = at("primary", "hidden");
    yield* init(hidden);
    const project = yield* makeProject(root, [], primaryProjectId, [hidden]);
    yield* makeProject(hidden, [], otherProjectId);
    expect(
      (yield* repositories.projectInventory(project)).repositories.map(({ root }) => root),
    ).toEqual([root, hidden]);
    const inventory = yield* repositories.projectInventory(project, true);
    const paths = (yield* inventory.checkouts([null])).get(null);
    const scoped = yield* threadReads(primaryProjectId, root, null, true);
    expect({
      thread: scoped.repositories,
      worker: inventory.repositories.map((repo) => repo.root),
      paths: paths?.map((entry) => entry.checkout),
    }).toEqual({ thread: [root], worker: [root], paths: [root] });
    expect((yield* threadReads(primaryProjectId, root)).repositories).toEqual([root, hidden]);
    const scope = {
      environmentId,
      projectId: primaryProjectId,
      threadId: ThreadId.make("thread:reads:" + root),
    };
    const [other] = (yield* repositories.threadRepositories({
      scope,
      threadCheckoutOnly: false,
    })).filter((entry) => entry.root === hidden);
    assert.isDefined(other);
    expect(
      yield* repositories.threadRepositories({
        scope,
        repositoryId: other.id,
        threadCheckoutOnly: false,
        projectFolder: true,
      }),
    ).toEqual([]);
    expect(yield* Effect.isFailure(repositories.workspaceAccess(primaryProjectId, hidden))).toBe(
      true,
    );
  }).pipe(Effect.provide(testLayer)),
);

it.live("keeps only this project's uses of a linked root's sibling worktrees", () =>
  Effect.gen(function* () {
    const { at, root, names } = yield* fixture;
    for (const name of ["opened", "used", "other"]) {
      yield* git(root, "worktree", "add", "-b", name, at(name));
    }
    yield* makeProject(root, [], otherProjectId);
    const project = yield* makeProject(at("opened"));
    yield* threadReads(primaryProjectId, at("opened"), at("used"));
    expect((yield* names(project)).names).toEqual(["used"]);
    const tasks = yield* TaskFolderStore.TaskFolderStore;
    const task = at("task");
    yield* git(root, "worktree", "add", "-b", "extra", at("task", "nested", "extra"));
    yield* tasks.put({
      root: task,
      anchor: task,
      projectRoot: at("opened"),
      projectId: primaryProjectId,
      projectIsWorktree: false,
      projectPath: task,
      repositories: [],
    });
    expect((yield* names(project)).names).toEqual(["extra", "used"]);
  }).pipe(Effect.provide(testLayer)),
);

it.live("ignores a deleted project's task around a live thread", () =>
  Effect.gen(function* () {
    const { at, root } = yield* fixture;
    const tasks = yield* TaskFolderStore.TaskFolderStore;
    const worktree = at("task", "topic");
    yield* git(root, "worktree", "add", "-b", "topic", worktree);
    yield* makeProject(root);
    yield* makeProject(at("gone"), [], otherProjectId);
    yield* tasks.put({
      root: at("task"),
      projectId: otherProjectId,
      projectRoot: at("gone"),
      anchor: at("task"),
      projectPath: worktree,
      projectIsWorktree: true,
      repositories: [],
    });
    yield* removeProject(otherProjectId);
    expect((yield* threadReads(primaryProjectId, root, worktree)).repositories).toEqual([worktree]);
  }).pipe(Effect.provide(testLayer)),
);

it.live("lists the linked worktrees of every project repository and nothing else", () =>
  Effect.gen(function* () {
    const { fs, repositories, at, root, names } = yield* fixture;
    const tracked = at("tracked");
    const other = at("other");
    yield* init(tracked);
    yield* init(other);
    const project = yield* makeProject(root, [tracked, at("tracked-as-folder")]);

    yield* git(root, "worktree", "add", "-b", "feature/one", at("feature"));
    yield* git(root, "worktree", "add", "--detach", at("primary", ".worktrees", "nested"));
    yield* git(root, "worktree", "add", "-b", "locked", at("locked"));
    yield* git(root, "worktree", "lock", "--reason", "on a stick", at("locked"));
    yield* git(tracked, "worktree", "add", "-b", "tracked-feature", at("tracked-feature"));
    // Already a repository of the project, so it is listed there.
    yield* git(root, "worktree", "add", "-b", "folder", at("tracked-as-folder"));
    // Deleted by hand, with and without a lock that stops Git from pruning it.
    yield* git(root, "worktree", "add", "-b", "missing", at("missing"));
    yield* git(root, "worktree", "add", "-b", "locked-missing", at("locked-missing"));
    yield* git(root, "worktree", "lock", at("locked-missing"));
    yield* fs.remove(at("missing"), { recursive: true });
    yield* fs.remove(at("locked-missing"), { recursive: true });
    // Another repository's worktree, and one that took over a path Git still registers here.
    yield* git(other, "worktree", "add", "-b", "foreign", at("foreign"));
    yield* git(root, "worktree", "add", "-b", "taken", at("taken"));
    yield* fs.remove(at("taken"), { recursive: true });
    yield* git(other, "worktree", "add", "-b", "taken", at("taken"));

    const listing = yield* names(project);
    expect(listing.names).toEqual(["feature", "locked", "nested", "tracked-feature"]);
    expect(listing).toMatchObject({ truncated: false, partial: false });

    const head = yield* git(root, "rev-parse", "HEAD");
    const registered = yield* repositories.projectRepositories(project);
    const primary = registered.find((entry) => entry.root === root);
    expect(listing.worktrees.find(({ name }) => name === "feature")).toMatchObject({
      root: at("feature"),
      branch: "feature/one",
      head,
      repositoryId: primary?.id,
    });
    expect(listing.worktrees.find(({ name }) => name === "nested")).toMatchObject({
      branch: null,
      head,
    });
    expect(listing.worktrees.find(({ name }) => name === "tracked-feature")?.repositoryId).toBe(
      registered.find((entry) => entry.root === tracked)?.id,
    );

    for (const { id, root } of listing.worktrees) {
      assert.match(id, /^[a-f0-9]{64}\.[a-f0-9]{64}\.[a-f0-9]{64}$/u);
      expect((yield* repositories.projectWorktrees(project, id)).worktrees).toMatchObject([
        { id, root },
      ]);
    }
  }).pipe(Effect.provide(testLayer)),
);

it.live("refuses a worktree unless both sides of its link agree", () =>
  Effect.gen(function* () {
    const { fs, path, at, root, names, repositories } = yield* fixture;
    const other = at("other");
    yield* init(other);
    const project = yield* makeProject(root);
    for (const name of [
      "honest",
      "left",
      "right",
      "redirected",
      "forged",
      "misfiled",
      "long",
      "soft",
    ]) {
      yield* git(root, "worktree", "add", "-b", name, at(name));
    }
    const redirected = (yield* repositories.projectWorktrees(project)).worktrees.find(
      ({ name }) => name === "redirected",
    );
    assert.isDefined(redirected);

    // Each checkout now names an admin folder that names the other checkout back.
    const left = yield* fs.readFileString(at("left", ".git"));
    const right = yield* fs.readFileString(at("right", ".git"));
    yield* fs.writeFileString(at("left", ".git"), right);
    yield* fs.writeFileString(at("right", ".git"), left);
    // A copied admin folder outside the repository names this checkout, but Git never made it.
    const admin = at("elsewhere", "worktrees", "forged");
    yield* fs.copy(path.join(root, ".git", "worktrees", "forged"), admin);
    yield* fs.writeFileString(path.join(admin, "commondir"), path.join(root, ".git") + "\n");
    yield* fs.writeFileString(at("forged", ".git"), `gitdir: ${admin}\n`);
    // Inside this repository, but not where Git keeps worktrees.
    const misfiled = path.join(root, ".git", "elsewhere", "misfiled");
    yield* fs.copy(path.join(root, ".git", "worktrees", "misfiled"), misfiled);
    yield* fs.writeFileString(at("misfiled", ".git"), `gitdir: ${misfiled}\n`);
    // Both still name the right folder, so only the shape of the link file refuses them.
    yield* fs.writeFileString(
      at("long", ".git"),
      `gitdir: ${path.join(root, ".git", "worktrees", "long")}${"/.".repeat(9_000)}\n`,
    );
    yield* fs.rename(at("soft", ".git"), at("soft-link"));
    yield* fs.symlink(at("soft-link"), at("soft", ".git"));
    expect((yield* names(project)).names).toEqual(["honest", "redirected"]);

    // Worktree config can make Git read a different folder than the one that was verified.
    yield* git(root, "config", "extensions.worktreeConfig", "true");
    yield* git(at("redirected"), "config", "--worktree", "core.worktree", other);
    expect((yield* repositories.projectWorktrees(project, redirected.id)).worktrees).toEqual([]);

    // The admin folder is this repository's, but sends Git to another one's objects and refs.
    yield* fs.writeFileString(
      path.join(root, ".git", "worktrees", "honest", "commondir"),
      path.join(other, ".git") + "\n",
    );
    expect((yield* names(project)).names).not.toContain("honest");
  }).pipe(Effect.provide(testLayer)),
);

it.live("resolves symlinks and never offers the main or bare repository", () =>
  Effect.gen(function* () {
    const { fs, at, root, names } = yield* fixture;
    const bare = at("store.git");
    yield* git(root, "clone", "--bare", "--template=", root, bare);
    yield* git(root, "--git-dir", bare, "worktree", "add", "-b", "opened", at("opened"));
    yield* git(root, "--git-dir", bare, "worktree", "add", "-b", "sibling", at("sibling"));
    // Git still registers the first path, which is now a link to where the checkout lives.
    yield* fs.rename(at("sibling"), at("elsewhere"));
    yield* fs.symlink(at("elsewhere"), at("sibling"));
    const project = yield* makeProject(at("opened"));

    const listing = yield* names(project);
    expect(listing.worktrees.map(({ root }) => root)).toEqual([at("elsewhere")]);
    expect(listing.partial).toBe(false);
  }).pipe(Effect.provide(testLayer)),
);

it.live(
  "refuses an id once its checkout is removed, replaced, moved or no longer the project's",
  () =>
    Effect.gen(function* () {
      const { at, root, repositories } = yield* fixture;
      const tracked = at("tracked");
      yield* init(tracked);
      const project = yield* makeProject(root, [tracked]);
      for (const name of ["removed", "replaced", "moved"]) {
        yield* git(root, "worktree", "add", "-b", name, at(name));
      }
      yield* git(tracked, "worktree", "add", "-b", "untracked", at("untracked"));
      const { worktrees } = yield* repositories.projectWorktrees(project);
      const idOf = (wanted: string) => worktrees.find(({ name }) => name === wanted)?.id ?? "";
      const select = (id: string, from = project) =>
        repositories
          .projectWorktrees(from, id)
          .pipe(Effect.map(({ worktrees }) => worktrees.length));
      for (const { id } of worktrees) expect(yield* select(id)).toBe(1);

      yield* git(root, "worktree", "remove", at("removed"));
      yield* git(root, "worktree", "remove", at("replaced"));
      yield* git(root, "worktree", "add", at("replaced"), "replaced");
      yield* git(root, "worktree", "move", at("moved"), at("moved-away"));
      for (const name of ["removed", "replaced", "moved"]) {
        expect(yield* select(idOf(name))).toBe(0);
      }
      const untracked = idOf("untracked");
      expect(yield* select(untracked.slice(0, -1) + (untracked.endsWith("a") ? "b" : "a"))).toBe(0);
      const other = yield* makeProject(root, [tracked], otherProjectId);
      expect(yield* select(untracked, other)).toBe(0);
      const updated = yield* makeProject(root);
      expect(yield* select(untracked, updated)).toBe(0);
      expect(yield* Effect.flip(select(untracked, project))).toMatchObject({
        reason: "unavailable",
      });
      expect(yield* select(at("untracked"))).toBe(0);
      expect(yield* select(untracked, yield* makeProject(root, [tracked]))).toBe(1);
    }).pipe(Effect.provide(testLayer)),
);

const replaceListing = (
  run: (
    input: VcsProcess.VcsProcessInput,
    vcs: VcsProcess.VcsProcess["Service"],
  ) => ReturnType<VcsProcess.VcsProcess["Service"]["run"]>,
) =>
  FeatureProjectRepositories.layer.pipe(
    Layer.provide(
      Layer.effect(
        VcsProcess.VcsProcess,
        Effect.map(VcsProcess.VcsProcess, (vcs) =>
          VcsProcess.VcsProcess.of({
            run: (input) =>
              input.operation === "FeatureProjectRepositories.listLinkedWorktrees"
                ? run(input, vcs)
                : vcs.run(input),
          }),
        ),
      ),
    ),
    Layer.provideMerge(dependencies),
  );

it.live.each(["separate", "linked", "submodule", "symlink"] as const)(
  "finds the used worktree of a hidden %s repository without listing siblings",
  (mode) =>
    Effect.gen(function* () {
      const { at, root, fs, names } = yield* fixture;
      const hidden = at("primary", "theirs");
      const source = at("other");
      yield* init(source);
      if (mode === "linked") {
        yield* git(source, "worktree", "add", "-b", "linked", hidden);
      } else if (mode === "submodule") {
        yield* git(root, "-c", "protocol.file.allow=always", "submodule", "add", source, "theirs");
      } else {
        yield* fs.makeDirectory(hidden);
        yield* git(hidden, "init", "--template=", "--separate-git-dir", at("store"));
        if (mode === "symlink") {
          yield* fs.remove(at("primary", "theirs", ".git"));
          yield* fs.symlink(at("store"), at("primary", "theirs", ".git"));
        }
        yield* commit(hidden);
      }
      for (const name of ["mine", "unused"])
        yield* git(hidden, "worktree", "add", "-b", name, at(name));
      const project = yield* makeProject(
        root,
        [],
        primaryProjectId,
        mode === "linked" || mode === "symlink" ? [] : [hidden],
      );
      yield* makeProject(hidden, [], otherProjectId);
      yield* threadReads(primaryProjectId, root, at("mine"));
      expect(yield* names(project)).toMatchObject({ names: ["mine"], partial: false });
    }).pipe(Effect.provide(testLayer)),
);

it.live.each(["branch", "checkout"] as const)("marks a timeout resolving a used %s", (mode) =>
  Effect.gen(function* () {
    const vcs = yield* VcsProcess.VcsProcess;
    const { at, root } = yield* fixture;
    const hidden = at("primary", "theirs");
    yield* init(hidden);
    yield* git(hidden, "worktree", "add", "-b", "topic", at("mine"));
    const project = yield* makeProject(root, [], primaryProjectId, [hidden]);
    yield* makeProject(hidden, [], otherProjectId);
    yield* threadReads(primaryProjectId, root, at("mine"));
    const scoped = yield* FeatureProjectRepositories.FeatureProjectRepositories.pipe(
      Effect.provide(
        Layer.fresh(FeatureProjectRepositories.layer).pipe(
          Layer.provide(
            Layer.succeed(
              VcsProcess.VcsProcess,
              VcsProcess.VcsProcess.of({
                run: (input) => {
                  if (input.cwd !== at("mine")) return vcs.run(input);
                  if (
                    mode === "checkout" &&
                    input.operation === "CheckoutOwnership.resolveCheckout"
                  )
                    return Effect.never;
                  if (mode === "branch" && input.args.includes("symbolic-ref"))
                    return Effect.fail(
                      new VcsProcessTimeoutError({
                        cwd: input.cwd,
                        operation: input.operation,
                        command: "git",
                        timeoutMs: 500,
                      }),
                    );
                  return vcs.run(input);
                },
              }),
            ),
          ),
        ),
      ),
    );
    const result = yield* scoped.projectWorktrees(project);
    expect(result.partial).toBe(true);
    if (mode === "branch")
      expect(result.worktrees).toMatchObject([{ name: "mine", branch: null, branchUnknown: true }]);
  }).pipe(Effect.provide(testLayer)),
);

it.live("proves each ordinary repository once per folder listing", () =>
  Effect.gen(function* () {
    const { at, fs } = yield* fixture;
    const plain = at("plain");
    const folders = Array.from({ length: 4 }, (_, i) => at("plain", "repo-" + i));
    yield* fs.makeDirectory(plain);
    yield* Effect.forEach(folders, init, { concurrency: 4 });
    const project = yield* makeProject(plain);
    const vcs = yield* VcsProcess.VcsProcess;
    let calls = 0;
    const scoped = yield* FeatureProjectRepositories.FeatureProjectRepositories.pipe(
      Effect.provide(
        Layer.fresh(FeatureProjectRepositories.layer).pipe(
          Layer.provide(
            Layer.succeed(
              VcsProcess.VcsProcess,
              VcsProcess.VcsProcess.of({
                run: (input) => {
                  if (input.operation === "CheckoutOwnership.resolveCheckout") calls++;
                  return vcs.run(input);
                },
              }),
            ),
          ),
        ),
      ),
    );
    expect((yield* scoped.projectFolder(project)).repositories).toHaveLength(folders.length);
    expect(calls).toBe(folders.length);
  }).pipe(Effect.provide(testLayer)),
);

it.live("never asks Git to list an unrelated hidden repository", () =>
  Effect.gen(function* () {
    const listed: string[] = [];
    const counted = replaceListing((input, git) => {
      listed.push(input.cwd);
      return git.run(input);
    });
    yield* Effect.gen(function* () {
      const { at, root, names } = yield* fixture;
      const hidden = at("primary", "hidden");
      yield* init(hidden);
      const project = yield* makeProject(root, [], primaryProjectId, [hidden]);
      yield* makeProject(hidden, [], otherProjectId);
      yield* names(project);
      expect(listed).toEqual([root]);
    }).pipe(Effect.provide(counted));
  }),
);

it.live("stops the Git process when the read is cancelled", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<number>();
    const slow = replaceListing((input, vcs) =>
      vcs.run({
        ...input,
        command: process.execPath,
        args: ["-e", "console.log(process.pid); setInterval(() => {}, 1000)"],
        onStdoutChunk: (chunk) => {
          Deferred.doneUnsafe(started, Effect.succeed(Number(new TextDecoder().decode(chunk))));
        },
      }),
    );
    yield* Effect.gen(function* () {
      const { root, repositories } = yield* fixture;
      const project = yield* makeProject(root);
      const read = yield* Effect.forkChild(repositories.projectWorktrees(project));
      const pid = yield* Deferred.await(started);
      expect(process.kill(pid, 0)).toBe(true);
      yield* Fiber.interrupt(read);
      expect(() => process.kill(pid, 0)).toThrow("ESRCH");
    }).pipe(Effect.provide(slow));
  }),
);

it.live("reports a repository Git could not list as partial, and reads older Git's output", () =>
  Effect.gen(function* () {
    const failing = replaceListing((input, vcs) =>
      vcs.run({ ...input, args: ["-C", input.cwd, "not-a-command"] }),
    );
    const older = replaceListing((input, vcs) =>
      vcs.run(input.args.includes("-z") ? { ...input, args: ["not-a-command"] } : input),
    );
    const read = Effect.gen(function* () {
      const { at, root, names } = yield* fixture;
      yield* git(root, "worktree", "add", "-b", "feature", at("feature"));
      return yield* names(yield* makeProject(root));
    });
    expect(yield* read.pipe(Effect.provide(failing))).toMatchObject({ names: [], partial: true });
    expect(yield* read.pipe(Effect.provide(older))).toMatchObject({
      names: ["feature"],
      partial: false,
    });
  }),
);

it.live.each(["git file", "symlink", "commondir"] as const)(
  "refuses a repository a project folder only points at through a %s",
  (link) =>
    Effect.gen(function* () {
      const { at, fs, root, repositories, names } = yield* fixture;
      const victim = at("victim");
      yield* init(victim);
      yield* git(victim, "worktree", "add", "-b", "secret", at("secret"));
      const project = yield* makeProject(root);
      const [genuine] = yield* repositories.projectRepositories(project);
      assert.isDefined(genuine);
      expect(yield* threadReads(primaryProjectId, root)).toEqual({
        root: true,
        repositories: [root],
      });

      const dotGit = at("primary", ".git");
      const target = at("victim", ".git");
      if (link === "commondir") {
        yield* fs.writeFileString(at("primary", ".git", "commondir"), target + "\n");
      } else {
        yield* fs.remove(dotGit, { recursive: true });
        yield* link === "symlink"
          ? fs.symlink(target, dotGit)
          : fs.writeFileString(dotGit, `gitdir: ${target}\n`);
      }
      expect(yield* names(project)).toMatchObject({ names: [], partial: true });
      // The same trust decision guards queryProjectRepository.
      const left = yield* repositories.projectRepositories(project, undefined, true);
      expect([...left]).toMatchObject([{ checkoutUnavailable: true }]);
      expect(left.incomplete).toBe(true);
      expect(
        yield* Effect.flip(repositories.projectRepositories(project, genuine.id)),
      ).toMatchObject({ reason: "unproven-checkout" });
      expect(yield* threadReads(primaryProjectId, root, null, true)).toEqual({
        root: false,
        repositories: [],
      });
    }).pipe(Effect.provide(testLayer)),
);

it.live("accepts linked checkouts, submodules and separate Git directories that name it back", () =>
  Effect.gen(function* () {
    const { at, fs, root, repositories, names } = yield* fixture;
    const origin = at("origin");
    yield* init(origin);
    yield* git(root, "-c", "protocol.file.allow=always", "submodule", "add", origin, "sub");
    const submodule = at("primary", "sub");
    yield* git(submodule, "worktree", "add", "-b", "from-submodule", at("from-submodule"));
    const separate = at("separate");
    yield* fs.makeDirectory(separate);
    yield* git(separate, "init", "--template=", "--separate-git-dir", at("store"));
    yield* commit(separate);
    yield* git(separate, "worktree", "add", "-b", "from-separate", at("from-separate"));
    const opened = at("opened");
    yield* git(root, "worktree", "add", "-b", "opened", opened);
    yield* git(root, "worktree", "add", "-b", "sibling", at("sibling"));

    yield* git(separate, "config", "core.worktree", separate);
    const project = yield* makeProject(opened, [submodule, separate]);
    expect(yield* names(project)).toMatchObject({
      names: ["from-separate", "from-submodule", "sibling"],
      partial: false,
    });
    const linkedRoots = [opened, submodule].toSorted();
    expect(yield* threadReads(primaryProjectId, opened)).toEqual({
      root: true,
      repositories: [...linkedRoots, separate].toSorted(),
    });
    expect((yield* threadReads(primaryProjectId, submodule, submodule)).root).toBe(true);
    expect((yield* threadReads(primaryProjectId, separate, separate)).root).toBe(true);
    expect(yield* repositories.projectRepositories(project)).toHaveLength(3);
    expect(yield* threadReads(primaryProjectId, separate, separate)).toMatchObject({ root: true });
    expect((yield* threadReads(primaryProjectId, opened)).repositories).toEqual(
      [...linkedRoots, separate].toSorted(),
    );
    // A thread's worktree has to be named back too, or it reads another checkout's history.
    yield* fs.writeFileString(
      at("sibling", ".git"),
      yield* fs.readFileString(at("opened", ".git")),
    );
    expect(
      yield* Effect.isFailure(threadReads(primaryProjectId, opened, at("sibling"), true)),
    ).toBe(true);

    // Opened below its repository's root, a project still reads the repositories it tracks.
    const below = at("primary", "packages", "app");
    yield* fs.makeDirectory(below, { recursive: true });
    yield* makeProject(below, [origin], otherProjectId);
    expect(yield* threadReads(otherProjectId, below)).toEqual({
      root: false,
      repositories: [origin],
    });
  }).pipe(Effect.provide(testLayer)),
);

it.live("withholds worktrees T3 records under another project, without a trace", () =>
  Effect.gen(function* () {
    const { at, fs, path, root, repositories, names } = yield* fixture;
    const tasks = yield* TaskFolderStore.TaskFolderStore;
    const project = yield* makeProject(root);
    const putTask = Effect.fnUntraced(function* (name: string, projectId: ProjectId) {
      const task = at("tasks", name);
      const checkout = path.join(task, name);
      yield* git(root, "worktree", "add", "-b", name, checkout);
      yield* tasks.put({
        root: task,
        projectId,
        projectRoot: root,
        anchor: task,
        projectPath: checkout,
        projectIsWorktree: true,
        repositories: [],
      });
    });
    yield* putTask("own-task", primaryProjectId);
    yield* putTask("other-task", otherProjectId);
    // Another project's root, a folder inside one, and one inside this project that it owns.
    yield* git(root, "worktree", "add", "-b", "opened", at("opened"));
    yield* git(root, "worktree", "add", "-b", "inside", at("container", "inside"));
    yield* git(root, "worktree", "add", "-b", "nested", at("primary", ".worktrees", "nested"));
    yield* git(root, "worktree", "add", "-b", "beside", at("beside"));
    // Nobody has the other task's project, as after it was deleted, so its record claims nothing.
    const before = yield* repositories.projectWorktrees(project);
    expect(before.worktrees).toHaveLength(6);

    yield* makeProject(at("opened"), [], otherProjectId);
    // Registered through a link: the folder is the same one, whatever it is called.
    yield* fs.symlink(at("container"), at("container-link"));
    yield* makeProject(at("container-link"), [], ProjectId.make("project:container"));
    // Unreadable as well as withheld, which must not show as an incomplete list.
    yield* fs.writeFileString(at("opened", ".git"), "not a link");
    yield* fs.writeFileString(at("container", "inside", ".git"), "not a link");
    yield* fs.writeFileString(at("tasks", "other-task", "other-task", ".git"), "not a link");
    expect(yield* names(project)).toMatchObject({
      names: ["beside", "nested", "own-task"],
      truncated: false,
      partial: false,
    });
    for (const { id, name } of before.worktrees) {
      const selected = (yield* repositories.projectWorktrees(project, id)).worktrees.length;
      const withheld = ["opened", "inside", "other-task"].includes(name);
      expect([name, selected]).toEqual([name, withheld ? 0 : 1]);
    }
    // A project registered around this one does not take over what sits in this one's folder.
    yield* makeProject(at(), [], ProjectId.make("project:around"));
    expect((yield* names(project)).names).toEqual(["nested", "own-task"]);
  }).pipe(Effect.provide(testLayer)),
);

it.live("shows another project's repository only where this project works in it", () =>
  Effect.gen(function* () {
    const { at, fs, root, repositories, names } = yield* fixture;
    const tasks = yield* TaskFolderStore.TaskFolderStore;
    // The other project's repository sits in this project's folder. Its worktrees are elsewhere.
    const theirs = at("primary", "theirs");
    yield* init(theirs);
    yield* git(root, "worktree", "add", "-b", "own", at("own"));
    for (const name of ["unused", "threaded"]) {
      yield* git(theirs, "worktree", "add", "-b", name, at(name));
    }
    yield* git(theirs, "worktree", "add", "-b", "tasked", at("task", "tasked"));
    // Being in this project's folder is not the same as this project working there.
    yield* git(theirs, "worktree", "add", "-b", "inside", at("primary", "inside"));
    yield* tasks.put({
      root: at("task"),
      projectId: primaryProjectId,
      projectRoot: root,
      anchor: at("task"),
      projectPath: at("task", "tasked"),
      projectIsWorktree: true,
      repositories: [],
    });
    const project = yield* makeProject(root, [], primaryProjectId, [theirs]);
    yield* threadReads(primaryProjectId, root, at("threaded"));
    const before = yield* repositories.projectWorktrees(project);
    expect(before.worktrees.map(({ name }) => name).toSorted()).toEqual([
      "inside",
      "own",
      "tasked",
      "threaded",
      "unused",
    ]);

    const visible = { names: ["own", "tasked", "threaded"], partial: false };
    // Followed by hand elsewhere, while this project merely has it in its folder.
    const follower = ProjectId.make("project:follower");
    yield* makeProject(at("elsewhere"), [theirs], follower);
    expect(yield* names(project)).toMatchObject(visible);
    yield* removeProject(follower);
    expect((yield* names(project)).names).toHaveLength(5);
    yield* makeProject(theirs, [], otherProjectId);
    expect(yield* names(project)).toMatchObject(visible);
    for (const { id, name } of before.worktrees) {
      const selected = (yield* repositories.projectWorktrees(project, id)).worktrees.length;
      expect([name, selected]).toEqual([name, visible.names.includes(name) ? 1 : 0]);
    }

    // Neither a broken nor a missing repository of theirs marks the list, which would tell of it.
    const config = at("primary", "theirs", ".git", "config");
    const intact = yield* fs.readFileString(config);
    yield* fs.writeFileString(config, intact + "\n[broken\n");
    expect(yield* names(project)).toMatchObject({ names: ["own"], partial: false });
    yield* fs.rename(theirs, at("away"));
    expect(yield* names(project)).toMatchObject({ names: ["own"], partial: false });
    yield* fs.rename(at("away"), theirs);
    yield* fs.writeFileString(config, intact);

    // Adding it by hand makes it this project's too.
    const added = yield* makeProject(root, [theirs]);
    expect((yield* names(added)).names).toEqual(["inside", "own", "tasked", "threaded", "unused"]);
    yield* fs.writeFileString(config, intact + "\n[broken\n");
    expect(yield* names(added)).toMatchObject({ names: ["own"], partial: true });
  }).pipe(Effect.provide(testLayer)),
);

it.live("returns no worktree another project claims while it is read", () =>
  Effect.gen(function* () {
    let duringRead: { readonly file: string; readonly claim: Effect.Effect<void> } | undefined;
    const racing = Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (fs) =>
        FileSystem.FileSystem.of({
          ...fs,
          readFileString: (file, options) =>
            Effect.suspend(() => {
              const claim = file === duringRead?.file ? duringRead.claim : Effect.void;
              return Effect.andThen(claim, fs.readFileString(file, options));
            }),
        }),
      ),
    ).pipe(Layer.provide(NodeServices.layer));
    const raced = FeatureProjectRepositories.layer.pipe(
      Layer.provide(racing),
      Layer.provideMerge(dependencies),
    );
    yield* Effect.gen(function* () {
      const { at, root, repositories, names } = yield* fixture;
      const theirs = at("primary", "theirs");
      yield* init(theirs);
      yield* git(root, "worktree", "add", "-b", "folder", at("folder"));
      yield* git(theirs, "worktree", "add", "-b", "repository", at("repository"));
      const project = yield* makeProject(root, [], primaryProjectId, [theirs]);
      const services = yield* Effect.context<ProjectStore.ProjectStoreV2>();
      const before = yield* repositories.projectWorktrees(project);
      expect(before.worktrees).toHaveLength(2);
      for (const [name, claimed] of [
        ["folder", at("folder")],
        ["repository", theirs],
      ] as const) {
        const id = before.worktrees.find((worktree) => worktree.name === name)?.id;
        for (const selected of [undefined, id]) {
          let claims = 0;
          const projectId = ProjectId.make(`project:${name}:${selected === undefined}`);
          duringRead = {
            file: at(name, ".git"),
            claim: Effect.suspend(() =>
              claims++ === 0 ? makeProject(claimed, [], projectId) : Effect.void,
            ).pipe(Effect.asVoid, Effect.orDie, Effect.provideContext(services)),
          };
          const read = yield* Effect.exit(repositories.projectWorktrees(project, selected));
          expect([name, claims, read._tag]).toEqual([name, 1, "Failure"]);
          duringRead = undefined;
          expect((yield* names(project)).names).not.toContain(name);
          yield* removeProject(projectId);
          expect((yield* names(project)).names).toContain(name);
        }
      }
    }).pipe(Effect.provide(raced));
  }),
);

it.live("decides about the repository it listed, not one that took its place", () =>
  Effect.gen(function* () {
    let duringList: Effect.Effect<void> = Effect.void;
    const swapping = replaceListing((input, vcs) =>
      vcs.run(input).pipe(Effect.tap(() => Effect.suspend(() => duringList))),
    );
    yield* Effect.gen(function* () {
      const { at, fs, root, repositories, names } = yield* fixture;
      const [spot, theirs, mine] = [at("primary", "spot"), at("theirs"), at("mine")];
      yield* init(spot);
      yield* git(spot, "worktree", "add", "-b", "secret", at("secret"));
      yield* init(mine);
      const project = yield* makeProject(root, [], primaryProjectId, [spot]);
      yield* makeProject(theirs, [], otherProjectId);
      const id = (yield* repositories.projectWorktrees(project)).worktrees[0]?.id;
      // Their repository goes home and one of this project's takes its place.
      const swap = Effect.gen(function* () {
        yield* fs.rename(spot, theirs);
        yield* fs.rename(mine, spot);
      }).pipe(Effect.orDie);
      const undo = Effect.gen(function* () {
        yield* fs.rename(spot, mine);
        yield* fs.rename(theirs, spot);
      }).pipe(Effect.orDie);
      for (const selected of [undefined, id]) {
        let lists = 0;
        // The project's own repository is listed too, so only the last of the two swaps.
        const last = selected === undefined ? 2 : 1;
        duringList = Effect.suspend(() => (++lists === last ? swap : Effect.void));
        const read = yield* Effect.exit(repositories.projectWorktrees(project, selected));
        expect([lists, read._tag]).toEqual([last, "Failure"]);
        duringList = Effect.void;
        expect((yield* names(project)).names).toEqual([]);
        yield* undo;
      }
    }).pipe(Effect.provide(swapping));
  }),
);

it.live.each(["repository", "worktree"] as const)(
  "rejects a different %s during proof even if the original returns before revalidation",
  (kind) =>
    Effect.gen(function* () {
      let replaced = false;
      // A change confined to the proof leaves both ownership decisions identical.
      const substitute = (checkout: CheckoutOwnership.Checkout) => {
        if (replaced) return checkout;
        replaced = true;
        return { ...checkout, root: { ...checkout.root, identity: "different-directory" } };
      };
      const ownership = Layer.effect(
        CheckoutOwnership.CheckoutOwnership,
        Effect.map(CheckoutOwnership.CheckoutOwnership, (real) => ({
          ...real,
          resolveOwnCheckout: (folder: string) =>
            real
              .resolveOwnCheckout(folder)
              .pipe(
                Effect.map((checkout) => (kind === "repository" ? substitute(checkout) : checkout)),
              ),
          resolveLinkedWorktree: (source: CheckoutOwnership.Checkout, folder: string) =>
            real
              .resolveLinkedWorktree(source, folder)
              .pipe(
                Effect.map((checkout) =>
                  kind === "worktree" && checkout ? substitute(checkout) : checkout,
                ),
              ),
        })),
      ).pipe(Layer.provide(CheckoutOwnership.layer));
      const raced = FeatureProjectRepositories.layerFromOwnership.pipe(
        Layer.provide(ownership),
        Layer.provideMerge(dependencies),
      );
      yield* Effect.gen(function* () {
        const { at, root, repositories } = yield* fixture;
        yield* git(root, "worktree", "add", "-b", "mine", at("mine"));
        const project = yield* makeProject(root);
        const read =
          kind === "repository"
            ? repositories.projectRepositories(project, undefined, true).pipe(Effect.asVoid)
            : repositories.projectWorktrees(project).pipe(Effect.asVoid);
        expect(yield* Effect.flip(read)).toMatchObject({ reason: "unavailable" });
        expect(replaced).toBe(true);
        yield* read;
      }).pipe(Effect.provide(raced));
    }),
);

it.live("tells an unreadable repository from a folder without one", () =>
  Effect.gen(function* () {
    const { at, fs, root, repositories, names } = yield* fixture;
    const plain = at("plain");
    yield* fs.makeDirectory(plain);
    const tracked = at("tracked");
    const read = Effect.fnUntraced(function* (project: ProjectStore.ProjectRow) {
      const { folders, complete } = yield* repositories.readableFolders(project);
      // A plain folder has no repository to miss.
      expect([...folders.keys()]).toEqual(complete ? [root, tracked, plain] : [root, plain]);
      return [(yield* names(project)).partial, !complete];
    });
    yield* init(tracked);
    const project = yield* makeProject(root, [tracked, plain]);
    expect(yield* read(project)).toEqual([false, false]);
    const config = at("tracked", ".git", "config");
    const intact = yield* fs.readFileString(config);
    yield* fs.writeFileString(config, intact + "\n[broken\n");
    expect(yield* read(project)).toEqual([true, true]);
    yield* fs.writeFileString(config, intact);
    // Git reads this one, but it is another folder's repository.
    yield* fs.rename(at("tracked", ".git"), at("store"));
    yield* fs.writeFileString(at("tracked", ".git"), `gitdir: ${at("primary", ".git")}\n`);
    expect(yield* read(project)).toEqual([true, true]);
    yield* fs.rename(tracked, at("unmounted"));
    expect(yield* read(project)).toEqual([true, true]);
  }).pipe(Effect.provide(testLayer)),
);

it.live("names a refused checkout in the project's own task folders only", () =>
  Effect.gen(function* () {
    const { at, fs, root, repositories } = yield* fixture;
    const tasks = yield* TaskFolderStore.TaskFolderStore;
    const tracked = at("tracked");
    yield* init(tracked);
    yield* makeProject(root, [tracked]);
    yield* makeProject(at("elsewhere"), [], otherProjectId);
    const [main, side] = [at("task", "main"), at("task", "side")];
    yield* git(root, "worktree", "add", "-b", "main-task", main);
    yield* git(tracked, "worktree", "add", "-b", "side-task", side);
    yield* tasks.put({
      root: at("task"),
      projectId: primaryProjectId,
      projectRoot: root,
      anchor: at("task"),
      projectPath: main,
      projectIsWorktree: true,
      repositories: [{ name: "tracked", repositoryPath: tracked, worktreePath: side }],
    });
    // The thread's own folder is the task's, so neither checkout is named by the thread itself.
    const read = threadReads(primaryProjectId, root, at("task"), true);
    const linkOf = (folder: string) => fs.readFileString(folder + "/.git");
    const adminOf = (link: string) => link.slice("gitdir: ".length).trim() + "/gitdir";
    const admins = [adminOf(yield* linkOf(main)), adminOf(yield* linkOf(side))] as const;
    expect((yield* read).repositories).toEqual([main, side]);
    for (const admin of admins) yield* fs.writeFileString(admin, at("primary", ".git") + "\n");
    expect((yield* read).repositories).toEqual([]);
    expect(yield* repositories.refusedFolders(primaryProjectId)).toEqual([main, side]);
    expect(yield* repositories.refusedFolders(otherProjectId)).toEqual([]);
    yield* fs.writeFileString(admins[1], side + "/.git\n");
    expect(yield* repositories.refusedFolders(primaryProjectId)).toEqual([main]);
  }).pipe(Effect.provide(testLayer)),
);

it.live(
  "accepts checkouts of Android's repo tool, and only at the place each one is stored for",
  () =>
    Effect.gen(function* () {
      const { at, fs, root, repositories, names } = yield* fixture;
      const place = Effect.fnUntraced(function* (folder: string, ...store: ReadonlyArray<string>) {
        const stored = at("workspace", ".repo", "projects", ...store);
        yield* init(at("workspace", folder));
        yield* fs.makeDirectory(at("workspace", ".repo", "projects", ...store.slice(0, -1)), {
          recursive: true,
        });
        yield* fs.rename(at("workspace", folder, ".git"), stored);
        yield* fs.symlink(stored, at("workspace", folder, ".git"));
        return at("workspace", folder);
      });
      const parent = yield* place("src/app", "src", "app.git");
      const child = yield* place("src/app/lib", "src", "app.git", "subprojects", "lib.git");
      yield* git(parent, "worktree", "add", "-b", "topic", at("topic"));
      // Another folder pointing at the same store is not the one the store was made for.
      const pointing = at("pointing");
      yield* fs.makeDirectory(pointing);
      yield* fs.symlink(
        at("workspace", ".repo", "projects", "src", "app.git"),
        at("pointing", ".git"),
      );

      // The workspace's own manifests keep their repository beside them.
      const manifests = at("workspace", ".repo", "manifests");
      yield* init(manifests);
      yield* fs.rename(at("workspace", ".repo", "manifests", ".git"), manifests + ".git");
      yield* fs.symlink("../manifests.git", at("workspace", ".repo", "manifests", ".git"));
      const manifestsPointing = at("manifests-pointing");
      yield* fs.makeDirectory(manifestsPointing);
      yield* fs.symlink(manifests + ".git", at("manifests-pointing", ".git"));

      const project = yield* makeProject(root, [parent, child, manifests, manifestsPointing]);
      expect(
        (yield* repositories.projectRepositories(project, undefined, true))
          .map(({ root }) => root)
          .toSorted(),
      ).toEqual([root, parent, child, manifests].toSorted());
      expect((yield* names(project)).names).toEqual(["topic"]);
      expect(yield* threadReads(primaryProjectId, root, null, true)).toEqual({
        root: true,
        repositories: [root, parent, child, manifests].toSorted(),
      });
      expect((yield* threadReads(primaryProjectId, parent, parent)).root).toBe(true);
      const other = yield* makeProject(pointing, [], otherProjectId);
      const left = yield* repositories.projectRepositories(other, undefined, true);
      expect([...left]).toMatchObject([{ checkoutUnavailable: true }]);
      expect(left.incomplete).toBe(true);
      expect((yield* names(other)).names).toEqual([]);
    }).pipe(Effect.provide(testLayer)),
);

it.live("withholds a worktree only other projects' threads use, without a trace", () =>
  Effect.gen(function* () {
    const { at, fs, root, repositories, names } = yield* fixture;
    const threads = yield* ProjectionStore.ProjectionStoreV2;
    const project = yield* makeProject(root);
    yield* makeProject(at("elsewhere"), [], otherProjectId);
    const created = DateTime.makeUnsafe(project.createdAt);
    let count = 0;
    const work = Effect.fnUntraced(function* (
      projectId: ProjectId,
      worktreePath: string,
      state: { readonly archivedAt?: DateTime.Utc; readonly deleted?: true } = {},
    ) {
      const id = ThreadId.make(`thread:worktree-${++count}`);
      const thread = makeThread(id, created, {
        projectId,
        worktreePath,
        archivedAt: state.archivedAt ?? null,
      });
      yield* threads.apply(threadCreatedEvent(`event:${id}`, thread));
      if (state.deleted) {
        yield* threads.apply({
          id: EventId.make(`event:${id}:deleted`),
          type: "thread.deleted",
          threadId: id,
          occurredAt: created,
          payload: { ...thread, deletedAt: created },
        });
      }
    });
    const folders = [
      "theirs",
      "theirs-archived",
      "theirs-below",
      "theirs-linked",
      "shared",
      "shared-archived",
      "their-deleted",
      "unregistered",
      "unused",
      "outer",
    ];
    for (const name of folders) yield* git(root, "worktree", "add", "-b", name, at(name));
    const before = yield* repositories.projectWorktrees(project);
    expect(before.worktrees).toHaveLength(folders.length);

    // A doubled separator spells the same folder here, and a network path only on Windows.
    yield* work(otherProjectId, "/" + at("theirs"));
    yield* work(otherProjectId, at("theirs-archived"), { archivedAt: created });
    yield* fs.makeDirectory(at("theirs-below", "packages", "app"), { recursive: true });
    yield* work(otherProjectId, at("theirs-below", "packages", "app"));
    yield* fs.symlink(at("theirs-linked"), at("alias"));
    yield* work(otherProjectId, at("alias"));
    yield* work(otherProjectId, at("shared"));
    yield* work(primaryProjectId, at("shared"));
    yield* work(otherProjectId, at("shared-archived"));
    yield* work(primaryProjectId, at("shared-archived"), { archivedAt: created });
    yield* work(otherProjectId, at("their-deleted"), { deleted: true });
    yield* work(ProjectId.make("project:gone"), at("unregistered"));
    // A checkout of something else inside a worktree is not a use of the worktree around it.
    yield* init(at("outer", "vendored"));
    yield* work(otherProjectId, at("outer", "vendored"));
    // Unreadable as well as withheld, which must not show as an incomplete list.
    yield* fs.writeFileString(at("theirs", ".git"), "not a link");

    expect(yield* names(project)).toMatchObject({
      names: ["outer", "shared", "shared-archived", "their-deleted", "unregistered", "unused"],
      truncated: false,
      partial: false,
    });
    const archived = before.worktrees.find(({ name }) => name === "theirs-archived");
    expect((yield* repositories.projectWorktrees(project, archived?.id)).worktrees).toEqual([]);
  }).pipe(Effect.provide(testLayer)),
);

it.live("withholds a worktree another project follows or was opened inside, without a trace", () =>
  Effect.gen(function* () {
    const { at, fs, root, repositories, names } = yield* fixture;
    const threads = yield* ProjectionStore.ProjectionStoreV2;
    const other = at("other");
    const library = at("library");
    yield* init(other);
    yield* init(library);
    const add = (name: string, folder = at(name), from = root) =>
      git(from, "worktree", "add", "-b", name, folder);
    for (const name of ["followed", "mono", "switched", "followed-below", "both", "outer"]) {
      yield* add(name);
    }
    yield* add("beside", at("container", "beside"));
    yield* add("nested", at("primary", ".worktrees", "nested"));
    yield* add("in-library", at("library", ".worktrees", "in-library"), library);
    for (const folder of ["mono", "followed-below", "both"]) {
      yield* fs.makeDirectory(at(folder, "packages", "theirs"), { recursive: true });
    }
    yield* fs.makeDirectory(at("both", "packages", "ours"));
    yield* init(at("outer", "vendored"));
    const project = yield* makeProject(root, [library, at("both", "packages", "ours")]);
    const before = yield* repositories.projectWorktrees(project);
    expect(before.worktrees).toHaveLength(9);

    const open = (name: string, workspaceRoot: string, tracked: ReadonlyArray<string> = []) =>
      makeProject(workspaceRoot, tracked, ProjectId.make(`project:${name}`));
    // Following this project's own root takes nothing away from it.
    yield* open("follower", other, [
      at("followed"),
      at("container"),
      at("followed-below", "packages", "theirs"),
      root,
    ]);
    yield* open("mono", at("mono", "packages", "theirs"));
    // The branch checked out now has no such folder.
    yield* open("switched", at("switched", "packages", "gone"));
    yield* open("both", at("both", "packages", "theirs"));
    // A separate checkout inside a worktree is not a use of the worktree around it.
    yield* open("vendored", at("outer", "vendored"));
    // This project only follows a folder that the other one opened.
    yield* open("library", library);
    // A thread here shares a folder with other threads, not with a project opened in it.
    const thread = makeThread(
      ThreadId.make("thread:mono"),
      DateTime.makeUnsafe(project.createdAt),
      {
        projectId: primaryProjectId,
        worktreePath: at("mono"),
      },
    );
    yield* threads.apply(threadCreatedEvent("event:thread:mono", thread));
    // Unreadable as well as withheld, which must not show as an incomplete list.
    yield* fs.writeFileString(at("followed", ".git"), "not a link");
    yield* fs.writeFileString(at("mono", ".git"), "not a link");

    const offered = ["both", "nested", "outer"];
    expect(yield* names(project)).toMatchObject({
      names: offered,
      truncated: false,
      partial: false,
    });
    for (const { id, name } of before.worktrees) {
      const selected = (yield* repositories.projectWorktrees(project, id)).worktrees.length;
      expect([name, selected]).toEqual([name, offered.includes(name) ? 1 : 0]);
    }
  }).pipe(Effect.provide(testLayer)),
);

it.live("reads the relative links older Git prints as stored", () =>
  Effect.gen(function* () {
    const relative = "../../../../relative";
    const older = replaceListing((input, vcs) =>
      vcs.run(input).pipe(
        Effect.map((output) => ({
          ...output,
          stdout: output.stdout.replace(/worktree [^\0]*\/relative\0/u, `worktree ${relative}\0`),
        })),
      ),
    );
    yield* Effect.gen(function* () {
      const { at, fs, root, repositories, names } = yield* fixture;
      yield* git(root, "worktree", "add", "-b", "relative", at("relative"));
      yield* fs.writeFileString(
        at("primary", ".git", "worktrees", "relative", "gitdir"),
        `${relative}/.git\n`,
      );
      const project = yield* makeProject(root);
      const listing = yield* names(project);
      expect(listing).toMatchObject({ names: ["relative"], partial: false });
      expect(
        (yield* repositories.projectWorktrees(project, listing.worktrees[0]?.id)).worktrees,
      ).toMatchObject([{ root: at("relative") }]);
    }).pipe(Effect.provide(older));
  }),
);

it.live("calls a folder unproven only when its check finished and said no", () =>
  Effect.gen(function* () {
    const { at, fs, root, repositories } = yield* fixture;
    const checkouts = yield* FeatureCheckoutIdentity.FeatureCheckoutIdentity;
    const reason = (folder: string) =>
      checkouts.capture(folder).pipe(
        Effect.as("proven"),
        Effect.catch((error) => Effect.succeed(error.reason)),
      );
    const separate = at("separate");
    yield* fs.makeDirectory(separate);
    yield* git(separate, "init", "--template=", "--separate-git-dir", at("store"));
    yield* git(separate, "config", "core.worktree", root);
    yield* git(root, "worktree", "add", "-b", "before", at("before"));
    yield* fs.rename(at("before"), at("moved"));
    // Git reads this worktree, but the repository names a file that is not its link.
    yield* git(root, "worktree", "add", "-b", "misnamed", at("misnamed"));
    yield* fs.writeFileString(
      at("primary", ".git", "worktrees", "misnamed", "gitdir"),
      at("misnamed", "other") + "\n",
    );
    const corrupt = at("corrupt");
    yield* init(corrupt);
    yield* fs.writeFileString(at("corrupt", ".git", "config"), "[broken\n");
    yield* fs.makeDirectory(at("plain"));
    yield* fs.makeDirectory(at("primary", "below"));

    const project = yield* makeProject(root, [separate, corrupt]);
    yield* makeProject(at("misnamed"), [], otherProjectId);
    // Nothing is shown before a plugin was refused.
    expect(yield* repositories.refusedFolders(primaryProjectId)).toEqual([]);
    yield* repositories.projectRepositories(project, undefined, true);
    yield* threadReads(primaryProjectId, root, at("moved"));
    expect(yield* repositories.refusedFolders(primaryProjectId)).toEqual([separate, at("moved")]);
    expect(yield* repositories.refusedFolders(otherProjectId)).toEqual([]);

    for (const folder of [separate, at("moved"), at("misnamed")]) {
      expect([folder, yield* reason(folder)]).toEqual([folder, "unproven-checkout"]);
    }
    for (const folder of [corrupt, at("plain"), at("gone"), at("primary", "below")]) {
      expect([folder, yield* reason(folder)]).toEqual([folder, "unavailable"]);
    }
    // One folder that cannot be proven does not cost the project its list.
    expect((yield* repositories.projectRepositories(project)).map(({ root }) => root)).toEqual([
      root,
    ]);
    // The repository may name a folder that is gone, or another one that is there.
    for (const named of [at("gone"), at("plain")]) {
      yield* git(root, "--git-dir", at("store"), "config", "core.worktree", named);
      expect([named, yield* reason(separate)]).toEqual([named, "unproven-checkout"]);
    }

    // The app stops showing a folder as soon as it is repaired, before any plugin asks again.
    yield* git(root, "--git-dir", at("store"), "config", "core.worktree", separate);
    expect(yield* repositories.refusedFolders(primaryProjectId)).toEqual([at("moved")]);
    yield* git(at("moved"), "worktree", "repair");
    expect(yield* repositories.refusedFolders(primaryProjectId)).toEqual([]);
    expect(yield* repositories.refusedFolders(otherProjectId)).toEqual([at("misnamed")]);
    expect([yield* reason(separate), yield* reason(at("moved"))]).toEqual(["proven", "proven"]);
  }).pipe(Effect.provide(testLayer)),
);

it.live("lists only issues of the repository the project's folder leads to now", () =>
  Effect.gen(function* () {
    const { at, fs, root, repositories } = yield* fixture;
    const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
    const other = at("other");
    yield* init(other);
    yield* git(root, "remote", "add", "origin", "https://github.com/acme/web.git");
    yield* git(other, "remote", "add", "origin", "https://github.com/acme/secret.git");
    const project = yield* makeProject(root);
    const { projectService, awaitProjectEnrichment } = yield* makePullRequestServiceHarness({
      projects: [
        {
          id: primaryProjectId,
          title: project.title,
          workspaceRoot: root,
          defaultModelSelection: null,
          scripts: [],
          createdAt,
          updatedAt: createdAt,
        },
      ],
      providers: [],
      resolveRepositoryIdentity: resolver.resolve,
    });
    let duringList: Effect.Effect<void> = Effect.void;
    const service = yield* Layer.build(
      IssueService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, resolver),
            IssueTrackerBindings.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
            Layer.succeed(ProjectService.ProjectService, projectService),
            Layer.succeed(
              IssueTrackerRegistry.IssueTrackerRegistry,
              IssueTrackerRegistry.fromTrackers([
                {
                  kind: IssueTrackerKind.make("github"),
                  capabilities: {
                    create: false,
                    edit: false,
                    comment: false,
                    labels: false,
                    assignees: false,
                    reactions: false,
                    templates: false,
                    linkedPullRequests: false,
                    events: false,
                    search: false,
                  },
                  getViewer: () => Effect.succeed("octocat"),
                  listIssues: () =>
                    Effect.suspend(() => duringList).pipe(
                      Effect.as({
                        items: [
                          {
                            key: "1",
                            displayKey: "#1",
                            title: "Synthetic issue",
                            url: "https://github.com/acme/web/issues/1",
                            author: null,
                            state: { category: "open" as const, name: "Open" },
                            createdAt,
                            updatedAt: createdAt,
                            closedAt: null,
                            assignees: [],
                            labels: [],
                            commentCount: 0,
                          },
                        ],
                        nextCursor: null,
                      }),
                    ),
                  getIssue: () => Effect.die("unused"),
                  getComments: () => Effect.die("unused"),
                  comment: () => Effect.die("unused"),
                  update: () => Effect.die("unused"),
                  setState: () => Effect.die("unused"),
                },
              ]),
            ),
          ),
        ),
      ),
    ).pipe(Effect.map(Context.get(IssueService.IssueService)));
    const link = root + "/.git";
    const saved = at("saved");
    const repoint = Effect.gen(function* () {
      yield* fs.rename(link, saved);
      yield* fs.writeFileString(link, `gitdir: ${other}/.git\n`);
    }).pipe(Effect.orDie);
    const repair = Effect.gen(function* () {
      yield* fs.remove(link);
      yield* fs.rename(saved, link);
    }).pipe(Effect.orDie);
    const read = (issues: Pick<IssueService.IssueService["Service"], "list"> = service) =>
      readOpenIssues(
        project,
        { get: () => Effect.succeedSome(project) },
        issues,
        repositories,
        Effect.succeed(true),
      ).pipe(
        Effect.map((page) => page.issues.map(({ scope }) => scope)),
        Effect.catch(({ reason }) => Effect.succeed(reason)),
      );

    // Broken when T3 first looks at it.
    yield* repoint;
    expect(yield* read()).toEqual("unavailable");
    yield* awaitProjectEnrichment(root);
    yield* repair;
    // Repaired, while T3 still remembers the other repository.
    expect(yield* read()).toEqual(["acme/web"]);
    // Repointed for just the time between the proof and the list, then while the tracker answers.
    const between = {
      list: (...input: Parameters<typeof service.list>) =>
        Effect.andThen(repoint, service.list(...input)).pipe(Effect.ensuring(repair)),
    };
    expect(yield* read(between)).toEqual("unavailable");
    duringList = repoint;
    expect(yield* read()).toEqual("unavailable");
  }).pipe(
    Effect.provide(
      Layer.merge(
        testLayer,
        RepositoryIdentityResolver.layer.pipe(Layer.provide(NodeServices.layer)),
      ),
    ),
  ),
);

it.live("calls a worktree deleted during its check unavailable, not unproven", () =>
  Effect.gen(function* () {
    // Deletes the worktree just before one of the files that link it to its repository is read.
    let deleteAt: { readonly file: string; readonly folder: string } | undefined;
    const racing = Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (fs) =>
        FileSystem.FileSystem.of({
          ...fs,
          readFileString: (file, options) =>
            Effect.suspend(() => {
              const race = file === deleteAt?.file ? deleteAt : undefined;
              const read = fs.readFileString(file, options);
              return race === undefined
                ? read
                : Effect.andThen(
                    fs.remove(race.folder, { recursive: true }),
                    // Its admin folder outlives it, as after a plain delete.
                    read,
                  );
            }),
        }),
      ),
    ).pipe(Layer.provide(NodeServices.layer));
    const raced = Layer.mergeAll(
      FeatureProjectRepositories.layer,
      FeatureCheckoutIdentity.layer,
    ).pipe(Layer.provide(racing), Layer.provideMerge(dependencies));
    yield* Effect.gen(function* () {
      const { at, root } = yield* fixture;
      const checkouts = yield* FeatureCheckoutIdentity.FeatureCheckoutIdentity;
      const admin = (name: string) => at("primary", ".git", "worktrees", name);
      for (const [name, file] of [
        ["first", at("first", ".git")],
        ["second", admin("second") + "/commondir"],
        ["third", admin("third") + "/gitdir"],
      ] as const) {
        yield* git(root, "worktree", "add", "-b", name, at(name));
        yield* checkouts.capture(at(name));
        deleteAt = { file, folder: at(name) };
        expect([name, (yield* Effect.flip(checkouts.capture(at(name)))).reason]).toEqual([
          name,
          "unavailable",
        ]);
      }
    }).pipe(Effect.provide(raced));
  }),
);

it.live.each(["tracked", "own", "listed", "between"] as const)(
  "lists only what a repointed and repaired folder leads to now: %s",
  (which) =>
    Effect.gen(function* () {
      const { at, fs, root, repositories } = yield* fixture;
      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const [tracked, other] = [at("tracked"), at("other")];
      yield* init(tracked);
      yield* init(other);
      for (const [folder, name] of [
        [root, "web"],
        [tracked, "api"],
        [other, "secret"],
      ] as const) {
        yield* git(folder, "remote", "add", "origin", `https://github.com/acme/${name}.git`);
      }
      const project = yield* makeProject(root, [tracked]);
      let duringList: Effect.Effect<void> = Effect.void;
      const { service, awaitProjectEnrichment } = yield* makePullRequestServiceHarness({
        projects: [
          {
            id: primaryProjectId,
            title: project.title,
            workspaceRoot: root,
            trackedFolders: project.trackedFolders,
            defaultModelSelection: null,
            scripts: [],
            createdAt,
            updatedAt: createdAt,
          },
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            listChangeRequests: ({ repository }) =>
              Effect.suspend(() => duringList).pipe(
                Effect.as({
                  items: [
                    {
                      number: 1,
                      title: repository,
                      url: `https://github.com/${repository}/pull/1`,
                      author: null,
                      headBranch: "feature",
                      headSha: null,
                      baseBranch: "main",
                      state: "open" as const,
                      isDraft: false,
                      mergeability: "unknown" as const,
                      additions: 0,
                      deletions: 0,
                      createdAt,
                      updatedAt: createdAt,
                      reviewRequestLogins: [],
                      labels: [],
                    },
                  ],
                  truncated: false,
                  continues: false,
                }),
              ),
          }),
        ],
        resolveRepositoryIdentity: resolver.resolve,
      });
      const read = readOpenPullRequests(
        project,
        { get: () => Effect.succeedSome(project) },
        service,
        repositories,
        Effect.succeed(true),
      ).pipe(
        Effect.map(({ pullRequests, failures }) => ({
          listed: pullRequests.map(({ repository }) => repository).toSorted(),
          failures,
        })),
      );
      const repoint = Effect.fnUntraced(function* (folder: string) {
        yield* fs.rename(folder + "/.git", folder + ".saved");
        yield* fs.writeFileString(folder + "/.git", `gitdir: ${other}/.git\n`);
      }, Effect.orDie);
      const repair = Effect.fnUntraced(function* (folder: string) {
        yield* fs.remove(folder + "/.git");
        yield* fs.rename(folder + ".saved", folder + "/.git");
      }, Effect.orDie);
      if (which === "between") {
        // Another repository's for just the time between the proof and the lookup.
        const between = readOpenPullRequests(
          project,
          { get: () => Effect.succeedSome(project) },
          {
            ...service,
            repositoryFolders: (projectId, checkouts) =>
              repoint(tracked).pipe(
                Effect.andThen(service.repositoryFolders(projectId, checkouts)),
                Effect.tap(() => repair(tracked)),
              ),
          },
          repositories,
          Effect.succeed(true),
        );
        const { pullRequests, failures } = yield* between;
        expect(pullRequests.map(({ repository }) => repository)).toEqual(["acme/web"]);
        expect(failures).toEqual(["failed"]);
        return;
      }
      if (which === "listed") {
        // Repointed after its repository was approved, while the code host answers.
        duringList = Effect.suspend(() => {
          duringList = Effect.void;
          return repoint(tracked);
        });
        expect(yield* Effect.flip(read)).toMatchObject({ reason: "unavailable" });
        return;
      }
      const [folder, intact] =
        which === "own" ? ([root, "acme/api"] as const) : ([tracked, "acme/web"] as const);
      // Broken when T3 first looks, so every cache remembers the other repository.
      yield* repoint(folder);
      expect(yield* read).toEqual({ listed: [intact], failures: ["failed"] });
      yield* awaitProjectEnrichment(root);
      yield* repair(folder);
      // Neither cache can substitute an earlier remote for the checkout just proven.
      expect(yield* read).toEqual({ listed: ["acme/api", "acme/web"], failures: [] });
    }).pipe(
      Effect.provide(
        Layer.merge(
          testLayer,
          RepositoryIdentityResolver.layer.pipe(Layer.provide(NodeServices.layer)),
        ),
      ),
    ),
);

it.live("does not call a folder unproven when Git could not finish the check", () =>
  Effect.gen(function* () {
    const failing = FeatureCheckoutIdentity.layer.pipe(
      Layer.provide(
        Layer.effect(
          VcsProcess.VcsProcess,
          Effect.map(VcsProcess.VcsProcess, (vcs) =>
            VcsProcess.VcsProcess.of({
              run: (input) =>
                vcs.run(
                  input.operation === "CheckoutOwnership.ownsRepository"
                    ? { ...input, args: ["not-a-command"] }
                    : input,
                ),
            }),
          ),
        ),
      ),
      Layer.provideMerge(dependencies),
    );
    yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const checkouts = yield* FeatureCheckoutIdentity.FeatureCheckoutIdentity;
      const tmp = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-project-worktrees-" }),
      );
      const separate = path.join(tmp, "separate");
      yield* fs.makeDirectory(separate);
      yield* git(separate, "init", "--template=", "--separate-git-dir", path.join(tmp, "store"));
      expect(yield* Effect.flip(checkouts.capture(separate))).toMatchObject({
        reason: "unavailable",
      });
    }).pipe(Effect.provide(failing));
  }),
);

it.live("tells a re-added worktree apart when the disk reuses its inode", () =>
  Effect.gen(function* () {
    const inodes = new Map<string, FileSystem.File.Info["ino"]>();
    const reusing = FeatureProjectRepositories.layer.pipe(
      Layer.provide(
        Layer.effect(
          FileSystem.FileSystem,
          Effect.map(FileSystem.FileSystem, (fs) => ({
            ...fs,
            lstat: (file: string) =>
              fs.lstat(file).pipe(
                Effect.map((info) => {
                  if (!inodes.has(file)) inodes.set(file, info.ino);
                  return { ...info, ino: inodes.get(file) ?? info.ino };
                }),
              ),
          })),
        ),
      ),
      Layer.provideMerge(dependencies),
    );
    yield* Effect.gen(function* () {
      const { at, root, repositories } = yield* fixture;
      yield* git(root, "worktree", "add", "-b", "again", at("again"));
      const project = yield* makeProject(root);
      const id = (yield* repositories.projectWorktrees(project)).worktrees[0]?.id;
      expect((yield* repositories.projectWorktrees(project, id)).worktrees).toHaveLength(1);
      yield* git(root, "worktree", "remove", at("again"));
      yield* git(root, "worktree", "add", at("again"), "again");
      expect((yield* repositories.projectWorktrees(project, id)).worktrees).toEqual([]);
    }).pipe(Effect.provide(reusing));
  }),
);

it.live("bounds a listing: 512 worktrees, two Git processes, none for a malformed id", () =>
  Effect.gen(function* () {
    let running = 0;
    let most = 0;
    let runs = 0;
    const counted = replaceListing((input, vcs) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          runs += 1;
          running += 1;
          most = Math.max(most, running);
        }),
        () => vcs.run(input),
        () => Effect.sync(() => void (running -= 1)),
      ),
    );
    yield* Effect.gen(function* () {
      const { at, fs, root, repositories } = yield* fixture;
      const tracked = ["one", "two", "three", "four"].map((name) => at(name));
      yield* Effect.forEach(tracked, init);
      const project = yield* makeProject(root, tracked);
      // Written by hand: 513 runs of Git would take longer than the rest of this file.
      yield* Effect.forEach(
        Array.from({ length: 513 }, (_, index) => `w${index}`),
        Effect.fnUntraced(function* (name) {
          const admin = at("primary", ".git", "worktrees", name);
          yield* fs.makeDirectory(admin, { recursive: true });
          yield* fs.makeDirectory(at("many", name), { recursive: true });
          yield* fs.writeFileString(at("many", name, ".git"), `gitdir: ${admin}\n`);
          yield* fs.writeFileString(admin + "/gitdir", at("many", name, ".git") + "\n");
          yield* fs.writeFileString(admin + "/commondir", "../..\n");
          yield* fs.writeFileString(admin + "/HEAD", "ref: refs/heads/main\n");
        }),
        { concurrency: 16, discard: true },
      );
      const listing = yield* repositories.projectWorktrees(project);
      expect(listing.worktrees).toHaveLength(512);
      expect(listing).toMatchObject({ truncated: true, partial: false });
      expect([runs, most]).toEqual([5, 2]);

      const id = listing.worktrees[0]?.id ?? "";
      const malformed = yield* repositories.projectWorktrees(project, id + "0");
      expect([malformed.worktrees, runs]).toEqual([[], 5]);
    }).pipe(Effect.provide(counted));
  }),
);

it.effect("gives up on a listing after 20 seconds", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const stuck = replaceListing(() =>
      Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
    );
    yield* Effect.gen(function* () {
      const { root, repositories } = yield* fixture;
      const project = yield* makeProject(root);
      const read = yield* Effect.forkChild(Effect.flip(repositories.projectWorktrees(project)));
      yield* Deferred.await(started);
      yield* TestClock.adjust("20 seconds");
      expect(yield* Fiber.join(read)).toMatchObject({ reason: "unavailable" });
    }).pipe(Effect.provide(stuck));
  }),
);

it.live.each([
  "worktree moved by hand",
  "symlinked .git into a folder named .git",
  "new separate Git directory with untracked files",
  "separate Git directory after an editor's atomic saves",
] as const)("keeps the project's repository without projectFolder: %s", (layout) =>
  Effect.gen(function* () {
    const { at, fs, path, root, repositories } = yield* fixture;
    let folder: string;
    if (layout === "worktree moved by hand") {
      yield* git(root, "worktree", "add", "-b", "topic", at("old"));
      yield* fs.rename(at("old"), at("moved"));
      folder = at("moved");
    } else if (layout === "symlinked .git into a folder named .git") {
      yield* fs.makeDirectory(at("store", "primary"), { recursive: true });
      yield* fs.rename(path.join(root, ".git"), at("store", "primary", ".git"));
      yield* fs.symlink(at("store", "primary", ".git"), path.join(root, ".git"));
      folder = root;
    } else {
      folder = at("separate");
      yield* fs.makeDirectory(at("store"), { recursive: true });
      yield* git(
        at(),
        "init",
        "--template=",
        "-b",
        "main",
        "--separate-git-dir",
        at("store", "separate.git"),
        folder,
      );
      for (const name of ["a", "b", "c"]) yield* fs.writeFileString(path.join(folder, name), name);
      if (layout === "separate Git directory after an editor's atomic saves") {
        yield* git(folder, "add", ".");
        yield* commit(folder);
        for (const name of ["a", "b", "c"]) {
          yield* fs.writeFileString(path.join(folder, ".tmp"), "edited");
          yield* fs.rename(path.join(folder, ".tmp"), path.join(folder, name));
        }
      }
    }
    const project = yield* makeProject(folder);
    expect((yield* repositories.projectInventory(project)).repositories).toMatchObject([
      { root: folder },
    ]);
    expect(yield* repositories.projectRepositories(project)).toMatchObject([{ root: folder }]);
    const scoped = yield* repositories.projectRepositories(project, undefined, true);
    expect([...scoped]).toMatchObject([{ root: folder, checkoutUnavailable: true }]);
    expect(
      yield* Effect.isFailure(repositories.projectRepositories(project, scoped[0]!.id, true)),
    ).toBe(true);
    expect((yield* repositories.readableFolders(project, true, false)).folders.size).toBe(0);
    expect((yield* repositories.projectInventory(project, true)).repositories).toMatchObject([
      { root: folder, checkoutUnavailable: true },
    ]);
  }).pipe(Effect.provide(testLayer)),
);

const interceptProjectGit = (run: VcsProcess.VcsProcess["Service"]["run"]) =>
  FeatureProjectRepositories.FeatureProjectRepositories.pipe(
    Effect.provide(
      Layer.fresh(FeatureProjectRepositories.layer).pipe(
        Layer.provide(Layer.succeed(VcsProcess.VcsProcess, VcsProcess.VcsProcess.of({ run }))),
      ),
    ),
  );

it.live("proves only the workspaces used by a thread or worker page", () =>
  Effect.gen(function* () {
    const { at, root, fs } = yield* fixture;
    const path = yield* Path.Path;
    const nested = Array.from({ length: 8 }, (_, i) => at("primary", "repo-" + i));
    yield* Effect.forEach(nested, init, { concurrency: 2 });
    const paths = ["first", "second"].map((name) => at(name));
    for (const folder of paths) yield* git(root, "worktree", "add", "--detach", folder);
    const project = yield* makeProject(root, [], primaryProjectId, nested);
    const vcs = yield* VcsProcess.VcsProcess;
    const calls: string[] = [];
    const take = makeProject(at("first"), [], otherProjectId).pipe(
      Effect.provideService(ProjectStore.ProjectStoreV2, yield* ProjectStore.ProjectStoreV2),
      Effect.orDie,
    );
    let transfer = false;
    const scoped = yield* interceptProjectGit((input) => {
      calls.push(input.cwd);
      if (transfer && input.cwd === at("second")) {
        transfer = false;
        return take.pipe(Effect.andThen(vcs.run(input)));
      }
      return vcs.run(input);
    });
    // Git's answers are reused while a repository's config is unchanged, so its calls show the proofs.
    const changeConfigs = Effect.forEach([root, ...nested], (folder) => {
      const config = path.join(folder, ".git", "config");
      return Effect.flatMap(fs.readFileString(config), (text) =>
        fs.writeFileString(config, `${text}\n`),
      );
    });
    const inventory = yield* scoped.projectInventory(project, true);
    yield* changeConfigs;
    calls.length = 0;
    const bindings = yield* inventory.checkouts([...paths, ...paths]);
    expect(paths.map((folder) => bindings.get(folder)?.[0]?.checkout)).toEqual(paths);
    expect(calls.filter((path) => nested.includes(path))).toEqual([]);
    expect(calls.length).toBeLessThanOrEqual(6);
    yield* changeConfigs;
    calls.length = 0;
    const grant = yield* scoped.workspaceAccess(primaryProjectId, at("first"));
    yield* grant.verify;
    expect(calls.length).toBeLessThanOrEqual(4);
    expect(calls.filter((path) => nested.includes(path))).toEqual([]);
    yield* changeConfigs;
    calls.length = 0;
    const shared = yield* inventory.checkouts([null, null]);
    expect(shared.get(null)).toHaveLength(nested.length + 1);
    expect(calls.length).toBe(nested.length + 1);
    const subfolder = at("primary", "subfolder");
    yield* fs.makeDirectory(subfolder);
    const mixed = yield* inventory.checkouts([null, subfolder]);
    expect(mixed.get(subfolder)).toEqual([]);
    yield* changeConfigs;
    transfer = true;
    expect(yield* Effect.isFailure(inventory.checkouts(paths))).toBe(true);
    expect(transfer).toBe(false);
  }).pipe(Effect.provide(testLayer)),
);

it.live("retries a timed-out main folder proof and admits a missing mount", () =>
  Effect.gen(function* () {
    const { at, fs, root } = yield* fixture;
    const project = yield* makeProject(root);
    const vcs = yield* VcsProcess.VcsProcess;
    let slow = true;
    const scoped = yield* interceptProjectGit((input) =>
      slow && input.operation === "CheckoutOwnership.resolveCheckout"
        ? Effect.fail(
            new VcsProcessTimeoutError({
              cwd: input.cwd,
              operation: input.operation,
              command: "git",
              timeoutMs: 5_000,
            }),
          )
        : vcs.run(input),
    );
    expect(yield* Effect.isFailure(scoped.projectInventory(project, true))).toBe(true);
    slow = false;
    expect((yield* scoped.projectInventory(project, true)).repositories).toMatchObject([{ root }]);
    yield* fs.rename(root, at("gone"));
    expect((yield* scoped.projectInventory(project, true)).repositories).toEqual([]);
  }).pipe(Effect.provide(testLayer)),
);
