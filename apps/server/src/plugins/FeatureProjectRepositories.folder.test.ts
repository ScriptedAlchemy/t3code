import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  ProjectId,
  SourceControlProviderKind,
  type ProjectTrackedFolder,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as FeatureCheckoutIdentity from "./FeatureCheckoutIdentity.ts";
import { readOpenPullRequests } from "./FeatureOpenPullRequests.ts";
import * as FeatureProjectRepositories from "./FeatureProjectRepositories.ts";

const environmentId = EnvironmentId.make("environment:project-folder");
const primaryProjectId = ProjectId.make("project:project-folder");
const at = "2026-11-01T00:00:00.000Z";

const git = Effect.fn("ProjectFolderTest.git")(function* (
  cwd: string,
  ...args: ReadonlyArray<string>
) {
  const vcs = yield* VcsProcess.VcsProcess;
  const platform = yield* HostProcess.Platform;
  yield* vcs.run({
    operation: "test.project-folder",
    command: "git",
    cwd,
    spawnCwd: yield* HostProcess.WorkingDirectory,
    args: ["-C", cwd, ...args],
    env: {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: platform === "win32" ? "NUL" : "/dev/null",
    },
  });
});

const makeProject = Effect.fn("ProjectFolderTest.makeProject")(function* (
  workspaceRoot: string,
  projectId = primaryProjectId,
  tracked: ReadonlyArray<string | ProjectTrackedFolder> = [],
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
      title: "Workspace",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      trackedFolders: tracked.map((folder) =>
        typeof folder === "string" ? { path: folder, name: "Added" } : folder,
      ),
      createdAt: at,
      updatedAt: at,
    },
  });
  return Option.getOrThrow(yield* projects.get(projectId));
});

/** A plain folder with loose files and two repositories. `onStat` runs while files are measured. */
const fixture = Effect.gen(function* () {
  const services = yield* Layer.build(NodeServices.layer);
  const real = Context.get(services, FileSystem.FileSystem);
  const path = Context.get(services, Path.Path);
  const tmp = yield* real.realPath(
    yield* real.makeTempDirectoryScoped({ prefix: "t3-project-folder-" }),
  );
  const inside = (...names: ReadonlyArray<string>) => path.join(tmp, ...names);
  const root = inside("home", "workspace");
  const hook = { path: "", run: Effect.void as Effect.Effect<void> };
  const fs = FileSystem.FileSystem.of({
    ...real,
    lstat: (target) =>
      Effect.suspend(() => {
        if (target !== hook.path) return real.lstat(target);
        hook.path = "";
        return Effect.andThen(hook.run, real.lstat(target));
      }),
  });
  const context = yield* Layer.build(
    Layer.mergeAll(FeatureProjectRepositories.layer, FeatureCheckoutIdentity.layer).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.mergeAll(ProjectStore.layer, ProjectionStore.layer, TaskFolderStore.layer).pipe(
            Layer.provide(SqlitePersistence.layerMemory),
            Layer.provide(NodeCrypto.layerDigest),
          ),
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(environmentId),
          }),
          Layer.succeed(HostProcess.HomeDirectory, inside("home")),
          VcsProcess.layer,
        ),
      ),
      Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, fs)),
      Layer.provide(Layer.succeedContext(services)),
    ),
  );
  const write = Effect.fnUntraced(function* (name: string, text = "text") {
    yield* real.makeDirectory(path.dirname(path.join(root, name)), { recursive: true });
    yield* real.writeFileString(path.join(root, name), text);
  });
  const init = Effect.fnUntraced(function* (folder: string) {
    yield* real.makeDirectory(folder, { recursive: true });
    yield* git(folder, "init", "--template=", "-b", "main");
    yield* real.writeFileString(path.join(folder, "inner.ts"), "inner");
  });
  yield* write("notes.md", "12345");
  yield* write("docs/deep/plan.txt");
  yield* init(path.join(root, "alpha")).pipe(Effect.provide(services), Effect.provide(context));
  yield* init(path.join(root, "beta")).pipe(Effect.provide(services), Effect.provide(context));
  const repositories = Context.get(context, FeatureProjectRepositories.FeatureProjectRepositories);
  const read = (project: ProjectStore.ProjectRow) =>
    repositories.projectFolder(project).pipe(
      Effect.map(({ files, repositories: placed, ...rest }) => ({
        ...rest,
        files: files.map((file) => file.path),
        repositories: placed.map((entry) => entry.path),
      })),
    );
  return { context, fs: real, hook, init, inside, path, read, repositories, root, write };
});

type Fixture = Effect.Success<typeof fixture>;
type Provided = Fixture["context"] extends Context.Context<infer Services> ? Services : never;
const withFixture = <Failure>(run: (built: Fixture) => Effect.Effect<void, Failure, Provided>) =>
  Effect.gen(function* () {
    const built = yield* fixture;
    yield* run(built).pipe(Effect.provide(built.context));
  });
const complete = { truncated: false, partial: false };
const ownFiles = ["notes.md", "docs/deep/plan.txt"];

it.live("lists a plain folder's own files, and where its repositories are", () =>
  withFixture(({ read, repositories, root }) =>
    Effect.gen(function* () {
      const project = yield* makeProject(root);
      expect(yield* read(project)).toEqual({
        ...complete,
        files: ownFiles,
        repositories: ["alpha", "beta"],
      });
      const listing = yield* repositories.projectFolder(project);
      expect(listing.files[0]).toEqual({ path: "notes.md", size: 5 });
      expect(listing.repositories.map(({ repositoryId }) => repositoryId)).toEqual(
        (yield* repositories.projectRepositories(project)).map(({ id }) => id),
      );
    }),
  ),
);

it.live("refuses checkouts, folders inside one, and any .git it cannot rule out", () =>
  withFixture((built) =>
    Effect.gen(function* () {
      const { fs, inside, path, read, root } = built;
      const checkouts = yield* FeatureCheckoutIdentity.FeatureCheckoutIdentity;
      const refuse = Effect.fnUntraced(function* (folder: string, name: string) {
        const project = yield* makeProject(folder, ProjectId.make(`project:${name}`));
        expect([name, yield* Effect.isFailure(read(project))]).toEqual([name, true]);
      });
      yield* refuse(path.join(root, "alpha"), "checkout");
      yield* fs.makeDirectory(path.join(root, "alpha", "src"));
      yield* refuse(path.join(root, "alpha", "src"), "inside-checkout");
      for (const kind of ["empty folder", "garbage file", "dangling link"] as const) {
        const folder = inside("broken", kind);
        yield* fs.makeDirectory(folder, { recursive: true });
        const dotGit = path.join(folder, ".git");
        if (kind === "empty folder") yield* fs.makeDirectory(dotGit);
        else if (kind === "garbage file") yield* fs.writeFileString(dotGit, "not a link");
        else yield* fs.symlink(inside("nowhere"), dotGit);
        yield* refuse(folder, kind);
      }
      const bare = inside("bare");
      yield* fs.makeDirectory(bare);
      yield* git(bare, "init", "--bare", "--template=");
      yield* refuse(bare, "bare");
      // The reads that existing plugins use still take a checkout and nothing else.
      expect(yield* Effect.isFailure(checkouts.capture(root))).toBe(true);
      expect(yield* Effect.isSuccess(checkouts.capture(path.join(root, "alpha")))).toBe(true);
    }),
  ),
);

it.live("counts a project's plain folder as readable, not as a missing repository", () =>
  withFixture(({ fs, path, repositories, root }) =>
    Effect.gen(function* () {
      const project = yield* makeProject(root);
      const [alpha, beta] = [path.join(root, "alpha"), path.join(root, "beta")];
      const readable = yield* repositories.readableFolders(project);
      expect(readable.complete).toBe(true);
      expect([...readable.folders].toSorted()).toEqual([root, alpha, beta]);
      yield* fs.writeFileString(path.join(beta, ".git", "config"), "[broken");
      const missing = yield* repositories.readableFolders(project);
      expect(missing.complete).toBe(false);
      expect([...missing.folders].toSorted()).toEqual([root, alpha]);
    }),
  ),
);

it.live("does not read a folder that cannot prove its repository as a plain one", () =>
  withFixture(({ fs, init, inside, path, read, repositories, root }) =>
    Effect.gen(function* () {
      const separate = Effect.fnUntraced(function* (folder: string, store: string) {
        yield* fs.rename(path.join(folder, ".git"), store);
        yield* fs.writeFileString(path.join(folder, ".git"), `gitdir: ${store}\n`);
      });
      const unproven = inside("unproven");
      yield* init(unproven);
      yield* separate(unproven, inside("store"));
      const own = yield* makeProject(unproven, ProjectId.make("project:unproven"));
      expect(yield* repositories.readableFolders(own)).toEqual({
        folders: new Set(),
        complete: false,
      });
      expect(yield* Effect.isFailure(read(own))).toBe(true);

      // Below a plain folder, its files are not passed off as loose ones either.
      yield* separate(path.join(root, "beta"), inside("beta-store"));
      expect(yield* read(yield* makeProject(root))).toEqual({
        ...complete,
        files: ownFiles,
        repositories: ["alpha"],
      });
    }),
  ),
);

it.live("refuses the home folder, the folders around it and application data", () =>
  withFixture((built) =>
    Effect.gen(function* () {
      const { fs, inside, read, root } = built;
      const refused = ["home", "home/Library/Mail", "home/.config/tool", "home/AppData/Roaming"];
      for (const name of refused) {
        yield* fs.makeDirectory(inside(name), { recursive: true });
        const project = yield* makeProject(inside(name), ProjectId.make(`project:${name}`));
        expect([name, yield* Effect.isFailure(read(project))]).toEqual([name, true]);
      }
      const around = yield* makeProject(inside(), ProjectId.make("project:around-home"));
      expect(yield* Effect.isFailure(read(around))).toBe(true);
      expect((yield* read(yield* makeProject(root))).files).toEqual(ownFiles);
    }),
  ),
);

it.live("leaves out hidden files, credentials and links without saying so", () =>
  withFixture((built) =>
    Effect.gen(function* () {
      const { fs, inside, path, read, root, write } = built;
      for (const name of [
        ".env",
        ".ssh/config",
        "node_modules/pkg/index.js",
        "server.pem",
        "Login.KEYCHAIN-DB",
        "id_ed25519",
        "id_rsa.pub",
        "terraform.tfstate.backup",
        "production.env",
        "credentials",
        "client_secret_123.json",
        "Bank passwords 2026.xlsx",
        "aws-credentials.csv",
        "api_keys.txt",
        "secrets/anything.txt",
        "vault.kdbx",
      ]) {
        yield* write(name);
      }
      yield* write("src/secrets.ts");
      yield* write("src/tokenizer.json");
      yield* fs.makeDirectory(inside("elsewhere"));
      yield* fs.writeFileString(inside("elsewhere", "private.txt"), "private");
      yield* fs.symlink(inside("elsewhere"), path.join(root, "linked-folder"));
      yield* fs.symlink(inside("elsewhere", "private.txt"), path.join(root, "linked.txt"));
      expect(yield* read(yield* makeProject(root))).toEqual({
        ...complete,
        files: ["notes.md", "src/secrets.ts", "src/tokenizer.json", "docs/deep/plan.txt"],
        repositories: ["alpha", "beta"],
      });
    }),
  ),
);

it.live("withholds what T3 records as another project's, without a trace", () =>
  withFixture((built) =>
    Effect.gen(function* () {
      const { fs, init, inside, path, read, repositories, root, write } = built;
      yield* write("team/readme.md");
      yield* init(path.join(root, "team", "gamma"));
      const project = yield* makeProject(root);
      const everything = yield* repositories.projectRepositories(project);
      const beta = everything.find(({ root: at }) => at === path.join(root, "beta"))!;
      expect((yield* read(project)).repositories).toEqual(["alpha", "beta", "team/gamma"]);

      // One repository opened through a link, and one plain folder with a repository in it.
      yield* fs.symlink(path.join(root, "beta"), inside("beta-link"));
      yield* makeProject(inside("beta-link"), ProjectId.make("project:beta"));
      yield* makeProject(path.join(root, "team"), ProjectId.make("project:team"));
      // Broken as well as withheld, which must not show as an incomplete list.
      yield* fs.remove(path.join(root, "beta", ".git"), { recursive: true });
      yield* fs.writeFileString(path.join(root, "beta", ".git"), "not a link");
      yield* fs.chmod(path.join(root, "team"), 0o000);
      const listing = yield* read(project).pipe(
        Effect.ensuring(fs.chmod(path.join(root, "team"), 0o755).pipe(Effect.orDie)),
      );
      expect(listing).toEqual({ ...complete, files: ownFiles, repositories: ["alpha"] });

      // The repository list agrees, so comparing the two reveals nothing.
      const listed = yield* repositories.projectRepositories(project, undefined, true);
      expect(listed.map(({ root: at }) => at)).toEqual([path.join(root, "alpha")]);
      expect(yield* repositories.projectRepositories(project, beta.id, true)).toEqual([]);
    }),
  ),
);

it.live("withholds a folder another project follows, unless this one follows it too", () =>
  withFixture(({ inside, path, read, root, write }) =>
    Effect.gen(function* () {
      const team = path.join(root, "team");
      yield* write("team/readme.md");
      const project = yield* makeProject(root);
      expect((yield* read(project)).files).toContain("team/readme.md");
      const follows = [team, path.join(root, "beta")];
      yield* makeProject(inside("elsewhere"), ProjectId.make("project:follower"), follows);
      expect(yield* read(project)).toEqual({
        ...complete,
        files: ownFiles,
        repositories: ["alpha"],
      });
      // T3 finding a repository in this folder is not this project following it.
      const stored = ["alpha", "beta"].map((name) => found(path.join(root, name)));
      const synced = yield* makeProject(root, ProjectId.make("project:synced"), stored);
      expect((yield* read(synced)).repositories).toEqual(["alpha"]);
      const both = yield* makeProject(root, ProjectId.make("project:both"), follows);
      expect(yield* read(both)).toMatchObject({
        files: ["notes.md", "team/readme.md", "docs/deep/plan.txt"],
        repositories: ["alpha", "beta"],
      });
    }),
  ),
);

it.live("keeps a repository someone added to the project by hand", () =>
  withFixture(({ path, read, root }) =>
    Effect.gen(function* () {
      const beta = path.join(root, "beta");
      yield* makeProject(beta, ProjectId.make("project:beta"));
      const found = yield* makeProject(root, ProjectId.make("project:found"));
      expect((yield* read(found)).repositories).toEqual(["alpha"]);
      const added = yield* makeProject(root, ProjectId.make("project:added"), [beta]);
      // The discovered entry for the same folder must not undo the choice.
      expect((yield* read(added)).repositories).toEqual(["alpha", "beta"]);
    }),
  ),
);

it.live.each(["replaced", "moved", "made a checkout", "swapped for a link"] as const)(
  "refuses a folder %s while it is read",
  (change) =>
    withFixture((built) =>
      Effect.gen(function* () {
        const { fs, hook, inside, path, read, root } = built;
        const project = yield* makeProject(root);
        const other = inside("other");
        yield* fs.makeDirectory(other);
        yield* fs.writeFileString(path.join(other, "stolen.txt"), "stolen");
        const services = yield* Effect.context<Effect.Services<ReturnType<typeof git>>>();
        let changed = false;
        hook.path = path.join(root, "notes.md");
        hook.run = Effect.gen(function* () {
          changed = true;
          if (change === "made a checkout") return yield* git(root, "init", "--template=");
          yield* fs.rename(root, inside("moved"));
          if (change === "replaced") yield* fs.rename(other, root);
          if (change === "swapped for a link") yield* fs.symlink(inside("moved"), root);
        }).pipe(Effect.provide(services), Effect.orDie);
        expect(yield* Effect.isFailure(read(project))).toBe(true);
        expect(changed).toBe(true);
      }),
    ),
);

it.live("stops at its limits, nearest files first, and says so", () =>
  withFixture(({ fs, path, read, root, write }) =>
    Effect.gen(function* () {
      const project = yield* makeProject(root);
      yield* write(`${Array.from({ length: 18 }, (_, depth) => `d${depth}`).join("/")}/bottom.txt`);
      const deep = yield* read(project);
      expect(deep).toMatchObject({ truncated: true, partial: false, files: ownFiles });

      yield* Effect.forEach(
        Array.from({ length: 10_050 }, (_, index) => index),
        (index) => fs.writeFileString(path.join(root, `file-${index}`), ""),
        { concurrency: 64, discard: true },
      );
      const wide = yield* read(project);
      expect(wide).toMatchObject({ truncated: true });
      expect(wide.files).toHaveLength(10_000);
      expect(wide.files.every((file) => !file.includes("/"))).toBe(true);
    }),
  ),
);

/** T3 stores the repositories it finds in a project folder along with the added ones. */
const found = (path: string) => ({ path, name: "Found", discovered: true });

/** Reads open pull requests through the real list. Every folder is a clone of `acme/<its name>`. */
const readPullRequests = Effect.fn("ProjectFolderTest.readPullRequests")(function* (
  { path, repositories }: Fixture,
  project: ProjectStore.ProjectRow,
  broken: ReadonlyArray<string> = [],
) {
  const github = SourceControlProviderKind.make("github");
  const asked: string[] = [];
  const { service } = yield* makePullRequestServiceHarness({
    projects: [
      {
        id: project.projectId,
        title: project.title,
        workspaceRoot: project.workspaceRoot,
        trackedFolders: project.trackedFolders,
        defaultModelSelection: null,
        scripts: [],
        createdAt: at,
        updatedAt: at,
      },
    ],
    resolveRepositoryIdentity: (cwd) => {
      if (cwd === project.workspaceRoot) return Effect.succeed(null);
      const name = `acme/${path.basename(cwd)}`;
      return Effect.succeed({
        canonicalKey: `github.com/${name}`,
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: `https://github.com/${name}.git`,
        },
        provider: github,
        displayName: name,
      });
    },
    providers: [
      fakePullRequestProvider("github", {
        listChangeRequests: ({ repository }) => {
          asked.push(repository);
          return broken.includes(repository)
            ? Effect.fail(
                new PullRequestProviderError({
                  provider: github,
                  operation: "listChangeRequests",
                  reason: "rate-limited",
                  detail: "The host did not answer.",
                }),
              )
            : Effect.succeed({
                items: [
                  {
                    number: 1,
                    title: "Synthetic",
                    url: `https://github.com/${repository}/pull/1`,
                    author: null,
                    headBranch: "topic",
                    headSha: "0123456789abcdef0123456789abcdef01234567",
                    baseBranch: "main",
                    state: "open",
                    isDraft: false,
                    mergeability: "mergeable",
                    additions: 0,
                    deletions: 0,
                    createdAt: at,
                    updatedAt: at,
                    reviewRequestLogins: [],
                    labels: [],
                  },
                ],
                truncated: false,
                continues: false,
              });
        },
      }),
    ],
  });
  const projects = yield* ProjectStore.ProjectStoreV2;
  const { pullRequests, failures, truncated } = yield* readOpenPullRequests(
    project,
    projects,
    service,
    repositories,
    Effect.succeed(true),
  );
  return {
    listed: pullRequests.map(({ repository }) => repository).toSorted(),
    asked: asked.toSorted(),
    failures,
    truncated,
  };
}, Effect.scoped);
const onlyAlpha = {
  listed: ["acme/alpha"],
  asked: ["acme/alpha"],
  failures: [],
  truncated: false,
};

it.live.each(["root", "task folder", "followed folder"] as const)(
  "leaves out pull requests of a repository in another project's %s, without a trace",
  (claim) =>
    withFixture((built) =>
      Effect.gen(function* () {
        const { fs, inside, path, root } = built;
        const [alpha, beta] = [path.join(root, "alpha"), path.join(root, "beta")];
        const project = yield* makeProject(root, primaryProjectId, [found(alpha), found(beta)]);
        expect((yield* readPullRequests(built, project)).listed).toEqual([
          "acme/alpha",
          "acme/beta",
        ]);
        const other = ProjectId.make("project:other");
        const elsewhere = inside("elsewhere");
        yield* makeProject(
          claim === "root" ? beta : elsewhere,
          other,
          claim === "followed folder" ? [beta] : [],
        );
        if (claim === "task folder") {
          yield* (yield* TaskFolderStore.TaskFolderStore).put({
            root: beta,
            projectId: other,
            projectRoot: elsewhere,
            anchor: beta,
            projectPath: beta,
            projectIsWorktree: false,
            repositories: [],
          });
        }
        // The code host failing for it must not show either.
        expect(yield* readPullRequests(built, project, ["acme/beta"])).toEqual(onlyAlpha);
        // Nor its folder being broken, whether or not T3 still finds a repository there.
        yield* fs.writeFileString(path.join(beta, ".git", "config"), "[broken");
        expect(yield* readPullRequests(built, project)).toEqual(onlyAlpha);
        yield* fs.remove(path.join(beta, ".git"), { recursive: true });
        yield* fs.writeFileString(path.join(beta, ".git"), "not a link");
        expect(yield* readPullRequests(built, project)).toEqual(onlyAlpha);
      }),
    ),
);

it.live("answers for a folder of withheld repositories as for one without any", () =>
  withFixture((built) =>
    Effect.gen(function* () {
      const { fs, inside, path, root } = built;
      const folders = [path.join(root, "alpha"), path.join(root, "beta")];
      const project = yield* makeProject(root, primaryProjectId, folders.map(found));
      yield* makeProject(inside("elsewhere"), ProjectId.make("project:follower"), folders);
      const withheld = yield* Effect.flip(readPullRequests(built, project));
      yield* fs.makeDirectory(inside("empty"));
      const empty = yield* makeProject(inside("empty"), ProjectId.make("project:empty"));
      expect(withheld).toEqual(yield* Effect.flip(readPullRequests(built, empty)));
    }),
  ),
);

it.live("keeps pull requests of a repository this project has a checkout of", () =>
  withFixture((built) =>
    Effect.gen(function* () {
      const { fs, init, inside, path, root } = built;
      const [alpha, beta] = [path.join(root, "alpha"), path.join(root, "beta")];
      yield* makeProject(beta, ProjectId.make("project:beta"));
      const both = { listed: ["acme/alpha", "acme/beta"], failures: [], truncated: false };
      const added = yield* makeProject(root, ProjectId.make("project:added"), [found(alpha), beta]);
      expect(yield* readPullRequests(built, added)).toMatchObject(both);

      // Another clone of the same repository, which no other project has.
      const clone = path.join(root, "copies", "beta");
      yield* init(clone);
      const cloned = yield* makeProject(
        root,
        ProjectId.make("project:cloned"),
        [alpha, beta, clone].map(found),
      );
      expect(yield* readPullRequests(built, cloned)).toMatchObject(both);
      yield* fs.remove(path.dirname(clone), { recursive: true });

      const project = yield* makeProject(root, primaryProjectId, [found(alpha), found(beta)]);
      expect(yield* readPullRequests(built, project)).toEqual(onlyAlpha);
      const task = inside("tasks", "one");
      const worktree = path.join(task, "beta");
      yield* (yield* TaskFolderStore.TaskFolderStore).put({
        root: task,
        projectId: primaryProjectId,
        projectRoot: root,
        anchor: task,
        projectPath: task,
        projectIsWorktree: false,
        repositories: [{ repositoryPath: beta, worktreePath: worktree, name: "beta" }],
      });
      // A record alone is not a checkout, and neither is another repository in its place.
      yield* init(worktree);
      expect(yield* readPullRequests(built, project)).toEqual(onlyAlpha);
      yield* fs.remove(worktree, { recursive: true });
      yield* git(
        beta,
        "-c",
        "user.name=T",
        "-c",
        "user.email=t@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "start",
      );
      yield* git(beta, "worktree", "add", "-b", "one", worktree);
      expect(yield* readPullRequests(built, project)).toMatchObject(both);
    }),
  ),
);
