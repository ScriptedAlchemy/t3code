import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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

const environmentId = EnvironmentId.make("environment:project-worktrees");
const primaryProjectId = ProjectId.make("project:project-worktrees");
const otherProjectId = ProjectId.make("project:other");
const at = "2026-11-01T00:00:00.000Z";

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
      trackedFolders: tracked.map((path) => ({ path, name: "Tracked repository" })),
      createdAt: at,
      updatedAt: at,
    },
  });
  return Option.getOrThrow(yield* projects.get(projectId));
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
    for (const name of ["honest", "left", "right", "redirected", "forged"]) {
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
      expect(yield* select(untracked, { ...project, trackedFolders: [] })).toBe(0);
      expect(yield* select(untracked, { ...project, projectId: ProjectId.make("other") })).toBe(0);
      expect(yield* select(untracked.slice(0, -1) + (untracked.endsWith("a") ? "b" : "a"))).toBe(0);
      expect(yield* select(at("untracked"))).toBe(0);
      expect(yield* select(untracked)).toBe(1);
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
      expect(yield* repositories.projectRepositories(project)).toEqual([]);
      expect(yield* repositories.projectRepositories(project, genuine.id)).toEqual([]);
      expect(yield* threadReads(primaryProjectId, root)).toEqual({ root: false, repositories: [] });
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

    const project = yield* makeProject(opened, [submodule, separate]);
    // Git records no folder for a separate directory, so nothing proves this one yet.
    expect(yield* names(project)).toMatchObject({
      names: ["from-submodule", "sibling"],
      partial: true,
    });
    const linkedRoots = [opened, submodule].toSorted();
    expect(yield* threadReads(primaryProjectId, opened)).toEqual({
      root: true,
      repositories: linkedRoots,
    });
    expect((yield* threadReads(primaryProjectId, submodule, submodule)).root).toBe(true);
    expect((yield* threadReads(primaryProjectId, separate, separate)).root).toBe(false);
    yield* git(separate, "config", "core.worktree", separate);
    expect(yield* names(project)).toMatchObject({
      names: ["from-separate", "from-submodule", "sibling"],
      partial: false,
    });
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
    expect(yield* threadReads(primaryProjectId, opened, at("sibling"))).toEqual({
      root: false,
      repositories: [],
    });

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
    const before = yield* repositories.projectWorktrees(project);
    expect(before.worktrees).toHaveLength(5);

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
      expect([name, selected]).toEqual([name, name === "opened" || name === "inside" ? 0 : 1]);
    }
    // A project registered around this one does not take over what sits in this one's folder.
    yield* makeProject(at(), [], ProjectId.make("project:around"));
    expect((yield* names(project)).names).toEqual(["nested", "own-task"]);
  }).pipe(Effect.provide(testLayer)),
);

it.live("tells an unreadable repository from a folder without one", () =>
  Effect.gen(function* () {
    const { at, fs, root, repositories, names } = yield* fixture;
    const plain = at("plain");
    yield* fs.makeDirectory(plain);
    const read = Effect.fnUntraced(function* (project: ProjectStore.ProjectRow) {
      return [
        (yield* names(project)).partial,
        yield* repositories.hasUnreadableRepository(project),
      ];
    });
    const tracked = at("tracked");
    yield* init(tracked);
    const project = yield* makeProject(root, [tracked, plain]);
    expect(yield* read(project)).toEqual([false, false]);
    const config = at("tracked", ".git", "config");
    const intact = yield* fs.readFileString(config);
    yield* fs.writeFileString(config, intact + "\n[broken\n");
    expect(yield* read(project)).toEqual([true, true]);
    yield* fs.writeFileString(config, intact);
    yield* fs.rename(tracked, at("unmounted"));
    expect(yield* read(project)).toEqual([true, true]);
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

      const project = yield* makeProject(root, [parent, child]);
      expect(
        (yield* repositories.projectRepositories(project)).map(({ root }) => root).toSorted(),
      ).toEqual([root, parent, child].toSorted());
      expect(yield* names(project)).toMatchObject({ names: ["topic"], partial: false });
      expect(yield* threadReads(primaryProjectId, root)).toEqual({
        root: true,
        repositories: [root, parent, child].toSorted(),
      });
      expect((yield* threadReads(primaryProjectId, parent, parent)).root).toBe(true);
      const other = yield* makeProject(pointing, [], otherProjectId);
      expect(yield* repositories.projectRepositories(other)).toEqual([]);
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
