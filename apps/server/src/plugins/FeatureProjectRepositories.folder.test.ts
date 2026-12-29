import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "effect-rstest";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectTrackedFolder } from "@t3tools/contracts/project";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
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
import { FOLDER_LIMITS, makeProjectFolderListing } from "./projectFolderListing.ts";
import * as CheckoutOwnership from "./checkoutOwnership.ts";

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

const moveProject = Effect.fn("ProjectFolderTest.moveProject")(function* (
  projectId: ProjectId,
  workspaceRoot: string,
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
    sequence: 1_000,
    eventId: EventId.make(`event:${projectId}:moved`),
    type: "project.meta-updated",
    payload: { projectId, workspaceRoot, updatedAt: at },
  });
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
  const volumes = new Set<string>();
  const fs = FileSystem.FileSystem.of({
    ...real,
    lstat: (target) =>
      Effect.suspend(() => {
        if (volumes.has(target)) {
          return Effect.map(real.lstat(target), (stat) => ({ ...stat, dev: stat.dev + 1n }));
        }
        if (target !== hook.path) return real.lstat(target);
        hook.path = "";
        return Effect.andThen(hook.run, real.lstat(target));
      }),
  });
  const context = yield* Layer.build(
    Layer.mergeAll(
      FeatureProjectRepositories.layer,
      FeatureCheckoutIdentity.layer,
      CheckoutOwnership.layer,
    ).pipe(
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
  const { directory } = Context.get(context, CheckoutOwnership.CheckoutOwnership);
  /** Lists the workspace alone, with a limit small enough to reach. */
  const listWithin = (
    limits: Partial<typeof FOLDER_LIMITS>,
    isWithheld: (folder: string) => boolean = () => false,
    withheldCount = 0,
  ) =>
    Effect.gen(function* () {
      const listing = yield* makeProjectFolderListing(directory, { ...FOLDER_LIMITS, ...limits });
      return yield* listing.list(
        yield* directory(root),
        (folder) => isWithheld(folder.path),
        withheldCount,
      );
    }).pipe(Effect.provide(context), Effect.provide(services));
  return {
    context,
    listWithin,
    fs: real,
    hook,
    init,
    inside,
    path,
    read,
    repositories,
    root,
    volumes,
    write,
  };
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

it.live("searches an explicit checkout shared with another project up to nested boundaries", () =>
  withFixture(({ root, repositories, write, path }) =>
    Effect.gen(function* () {
      const beta = path.join(root, "beta");
      yield* write("beta/apps/mobile/Caller.tsx");
      yield* write("beta/packages/runtime/actions.ts");
      yield* write("beta/private/src/file.ts");
      yield* write("beta/vendor/src/file.ts");
      yield* write("t3.json", '{"ignoreRepositories":["beta/vendor"]}');
      yield* makeProject(beta, ProjectId.make("project:beta"));
      yield* makeProject(path.join(beta, "private"), ProjectId.make("project:private"));
      const added = yield* makeProject(root, primaryProjectId, [beta]);
      const policy = repositories.checkoutExclusions(added.projectId, beta, beta);
      expect(
        yield* policy.read({
          paths: ["apps/mobile", "packages/runtime", "private/src", "vendor/src"],
        }),
      ).toEqual({
        state: "ready",
        decisions: ["included", "included", "excluded", "excluded"],
      });
      yield* policy.verify;
      const discovered = yield* makeProject(root, ProjectId.make("project:found"), [found(beta)]);
      const other = repositories.checkoutExclusions(discovered.projectId, beta, beta);
      expect(yield* other.read({ paths: ["apps/mobile"] })).toMatchObject({
        decisions: ["excluded"],
      });
      yield* makeProject(path.join(beta, "apps"), ProjectId.make("project:apps"));
      expect(yield* Effect.isFailure(policy.verify)).toBe(true);
    }),
  ),
);

it.live("checks nested candidates against aliases, explicit registrations and current owners", () =>
  withFixture(({ root, repositories, write, path, inside, fs }) =>
    Effect.gen(function* () {
      yield* write("vendor/nested/module/file");
      yield* write("vendor/added/file");
      yield* fs.symlink(path.join(root, "vendor"), path.join(root, "alias"));
      yield* fs.symlink(inside("home"), path.join(root, "escape"));
      yield* write("t3.json", '{ // project only\n "ignoreRepositories": ["alias", "beta",], }');
      const project = yield* makeProject(root, primaryProjectId, [
        path.join(root, "vendor/added"),
        { path: path.join(root, "beta"), name: "Old discovery", discovered: true },
      ]);
      const open = () => repositories.checkoutExclusions(project.projectId, root, root);
      const access = open();
      expect(
        yield* access.read({
          paths: [
            "vendor/nested/module",
            "alias/nested/module",
            "vendor/added",
            "beta",
            "alpha",
            "../outside",
            "/absolute",
            "C:/outside",
            "escape",
            "gone",
          ],
        }),
      ).toEqual({
        state: "ready",
        decisions: [
          "excluded",
          "excluded",
          "included",
          "excluded",
          "included",
          "unknown",
          "unknown",
          "unknown",
          "unknown",
          "unknown",
        ],
      });
      // A question can ask about its folders again without using up what it may ask for.
      const again = { paths: Array.from({ length: 128 }, () => "alpha") } as const;
      for (let count = 0; count < 200; count++)
        expect(yield* access.read(again as never)).toEqual({
          state: "ready",
          decisions: Array.from({ length: 128 }, () => "included"),
        });
      yield* access.verify;
      yield* write("t3.json", '{"ignoreRepositories":["alpha"]}');
      expect(yield* Effect.isFailure(access.verify)).toBe(true);
      const before = open();
      expect(yield* before.read({ paths: ["alpha", "beta"] })).toEqual({
        state: "ready",
        decisions: ["excluded", "included"],
      });
      yield* makeProject(path.join(root, "beta"), ProjectId.make("project:private"));
      expect(yield* Effect.isFailure(before.verify)).toBe(true);
      expect(yield* open().read({ paths: ["beta"] })).toEqual({
        state: "ready",
        decisions: ["excluded"],
      });
    }),
  ),
);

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

it.live("a slow folder listing does not delay a different project's listing", () =>
  withFixture(({ fs, hook, path, root, read, inside }) =>
    Effect.gen(function* () {
      const other = inside("home", "other");
      yield* fs.makeDirectory(other);
      const a = yield* makeProject(root);
      const b = yield* makeProject(other, ProjectId.make("project:other"));
      const started = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      hook.path = path.join(root, "notes.md");
      hook.run = Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(resume)));
      const pending = yield* read(a).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const result = yield* read(b).pipe(
        Effect.timeout("2 seconds"),
        Effect.ensuring(Deferred.succeed(resume, undefined)),
      );
      expect(result.files).toEqual([]);
      yield* Fiber.join(pending);
    }),
  ),
);

it.live("checks Git configuration again after listing the plain folder", () =>
  withFixture(({ root, fs, path, read, hook }) =>
    Effect.gen(function* () {
      const project = yield* makeProject(root);
      hook.path = path.join(root, "notes.md");
      hook.run = fs
        .writeFileString(
          path.join(root, "alpha", ".git", "config"),
          "[core]\nworktree = " + path.join(root, "beta") + "\n",
        )
        .pipe(Effect.orDie);
      expect(yield* Effect.flip(read(project))).toMatchObject({ reason: "unavailable" });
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
      expect([...readable.folders.keys()].toSorted()).toEqual([root, alpha, beta]);
      yield* fs.writeFileString(path.join(beta, ".git", "config"), "[broken");
      const missing = yield* repositories.readableFolders(project);
      expect(missing.complete).toBe(false);
      expect([...missing.folders.keys()].toSorted()).toEqual([root, alpha]);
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
        folders: new Map(),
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

it.live("admits a managed worktree and scratch project under the test home", () =>
  withFixture(({ inside, repositories, init }) =>
    Effect.gen(function* () {
      const checkout = inside("home", ".t3", "worktrees", "topic");
      const scratch = inside("home", ".t3", "scratch", "project");
      const main = inside("home", "workspace", "alpha");
      yield* git(
        main,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.test",
        "commit",
        "--allow-empty",
        "-m",
        "initial",
      );
      yield* git(main, "worktree", "add", "-b", "topic", checkout);
      const project = yield* makeProject(main);
      const threadId = ThreadId.make("thread:managed");
      const thread = makeThread(threadId, DateTime.makeUnsafe(at), {
        projectId: project.projectId,
        worktreePath: checkout,
      });
      yield* (yield* ProjectionStore.ProjectionStoreV2).apply(
        threadCreatedEvent("managed", thread),
      );
      const grant = yield* repositories.workspaceAccess(project.projectId, checkout);
      expect(grant.checkout?.root).toBe(checkout);
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(
        inside("home", "workspace", "alpha", "t3.json"),
        '{"ignoreRepositories":["vendor"]}',
      );
      yield* fs.makeDirectory(inside("home", ".t3", "worktrees", "topic", "vendor", "module"), {
        recursive: true,
      });
      const policy = repositories.checkoutExclusions(project.projectId, checkout, main);
      expect(yield* policy.read({ paths: ["vendor/module"] })).toEqual({
        state: "ready",
        decisions: ["excluded"],
      });
      yield* policy.verify;
      yield* grant.verify;
      expect(
        yield* repositories.threadRepositories({
          scope: { environmentId, projectId: project.projectId, threadId },
          threadCheckoutOnly: true,
          projectFolder: true,
        }),
      ).toMatchObject([{ root: checkout }]);
      yield* init(scratch);
      const other = yield* makeProject(scratch, ProjectId.make("project:scratch"));
      expect((yield* repositories.projectInventory(other, true)).repositories).toMatchObject([
        { root: scratch },
      ]);
      yield* (yield* repositories.workspaceAccess(other.projectId, null)).verify;
    }),
  ),
);

it.live("refuses the home folder, the folders around it and application data", () =>
  withFixture((built) =>
    Effect.gen(function* () {
      const { fs, inside, read, root, repositories } = built;
      const refused = ["home", "home/Library/Mail", "home/.config/tool", "home/AppData/Roaming"];
      for (const name of refused) {
        yield* fs.makeDirectory(inside(name), { recursive: true });
        const project = yield* makeProject(inside(name), ProjectId.make(`project:${name}`));
        yield* repositories.projectInventory(project, true);
        yield* repositories.workspaceAccess(project.projectId, null);
        expect([name, yield* Effect.isFailure(read(project))]).toEqual([name, true]);
      }
      const around = yield* makeProject(inside(), ProjectId.make("project:around-home"));
      expect(yield* Effect.isFailure(read(around))).toBe(true);
      expect((yield* read(yield* makeProject(root))).files).toEqual(ownFiles);
    }),
  ),
);

it.live("refuses the home folder however its path is spelled", () =>
  withFixture((built) =>
    Effect.gen(function* () {
      const { fs, inside, read } = built;
      yield* fs.makeDirectory(inside("home", "Library", "Mail"), { recursive: true });
      const spellings = [inside("HOME"), inside("HOME", "library", "mail")];
      for (const around of ["", inside(), inside("home"), inside("home", "Library", "Mail")]) {
        spellings.push("/System/Volumes/Data" + around);
      }
      for (const [index, folder] of spellings.entries()) {
        // Only macOS has the second volume, and only some file systems ignore case.
        if (!(yield* fs.exists(folder))) continue;
        const project = yield* makeProject(folder, ProjectId.make(`project:spelled-${index}`));
        expect([folder, yield* Effect.isFailure(read(project))]).toEqual([folder, true]);
      }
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
        "credentials.json.bak",
        "passwords.txt.old",
        "mypasswords.txt",
        "id_rsa.bak",
        "id_ed25519 copy",
        "id_ed25519_work",
        "github-token",
        "github_token.txt",
        "prod.env.local",
        "env.production",
        "secrets.yaml.enc",
        "seed phrase.txt",
        "cookies.sqlite",
        "auth.json",
        "pass.txt",
        "kubeconfig.yaml",
        "wallet.dat.bak",
        "credentials 2.csv",
        "htpasswd",
        "server.crt",
        "app.mobileprovision",
        "dump.sql",
        "firebase-adminsdk.json",
      ]) {
        yield* write(name);
      }
      yield* write("src/secrets.ts");
      yield* write("src/tokenizer.json");
      // Ordinary names that only look close.
      const ordinary = [
        "src/env.d.ts",
        "src/env.ts",
        "src/schema.sql",
        "src/auth/login.ts",
        "src/design-tokens.json",
        "src/report (2).pdf",
      ];
      yield* Effect.forEach(ordinary, (name) => write(name));
      yield* fs.makeDirectory(inside("elsewhere"));
      yield* fs.writeFileString(inside("elsewhere", "private.txt"), "private");
      yield* fs.symlink(inside("elsewhere"), path.join(root, "linked-folder"));
      yield* fs.symlink(inside("elsewhere", "private.txt"), path.join(root, "linked.txt"));
      expect(yield* read(yield* makeProject(root))).toEqual({
        ...complete,
        files: expect.toSatisfy(
          (files: ReadonlyArray<string>) =>
            files.toSorted().join() ===
            ["notes.md", "docs/deep/plan.txt", "src/secrets.ts", "src/tokenizer.json", ...ordinary]
              .toSorted()
              .join(),
        ),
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

it.live(
  "lists a repository added by hand inside another project's folder, and nothing around it",
  () =>
    withFixture((built) =>
      Effect.gen(function* () {
        const { init, path, read, repositories, root, write } = built;
        const gamma = path.join(root, "team", "gamma");
        yield* init(gamma);
        yield* write("team/readme.md");
        yield* makeProject(path.join(root, "team"), ProjectId.make("project:team"));
        const project = yield* makeProject(root, primaryProjectId, [gamma]);
        expect(yield* read(project)).toEqual({
          ...complete,
          files: ownFiles,
          repositories: ["alpha", "beta", "team/gamma"],
        });
        const listed = yield* repositories.projectRepositories(project, undefined, true);
        expect(listed.map(({ root }) => root)).toContain(gamma);
      }),
    ),
);

it.live("keeps a repository another project only opened a folder of, or works in", () =>
  withFixture((built) =>
    Effect.gen(function* () {
      const { fs, inside, path, read, root } = built;
      const [alpha, beta] = [path.join(root, "alpha"), path.join(root, "beta")];
      const project = yield* makeProject(root, primaryProjectId, [found(alpha), found(beta)]);
      yield* fs.makeDirectory(path.join(beta, "packages", "x"), { recursive: true });
      yield* makeProject(path.join(beta, "packages", "x"), ProjectId.make("project:sub"));
      const worker = ProjectId.make("project:worker");
      yield* makeProject(inside("elsewhere"), worker);
      const thread = makeThread(ThreadId.make("thread:worker"), DateTime.makeUnsafe(at), {
        projectId: worker,
        worktreePath: alpha,
      });
      yield* (yield* ProjectionStore.ProjectionStoreV2).apply(
        threadCreatedEvent("event:thread:worker", thread),
      );
      expect((yield* read(project)).repositories).toEqual(["alpha", "beta"]);
      expect((yield* readPullRequests(built, project)).listed).toEqual(["acme/alpha", "acme/beta"]);
    }),
  ),
);

it.live("hides another project's repository whatever the project's own folder is", () =>
  withFixture((built) =>
    Effect.gen(function* () {
      const { init, inside, path, repositories } = built;
      for (const folder of [inside("home"), inside("home", ".tools"), inside("mono")]) {
        const nested = path.join(folder, "nested");
        yield* init(nested);
        if (folder === inside("mono")) yield* init(folder);
        const project = yield* makeProject(folder, ProjectId.make(`project:${folder}`));
        const roots = repositories
          .projectRepositories(project, undefined, true)
          .pipe(Effect.map((listed) => listed.map(({ root }) => root)));
        expect(yield* roots).toContain(nested);
        yield* makeProject(nested, ProjectId.make(`project:${nested}`));
        expect(yield* roots).not.toContain(nested);
      }
    }),
  ),
);

it.live("stays on the volume the project folder is on", () =>
  withFixture(({ path, read, root, volumes, write }) =>
    Effect.gen(function* () {
      yield* write("mounted/on-the-volume.md");
      volumes.add(path.join(root, "mounted"));
      expect((yield* read(yield* makeProject(root))).files).toEqual(ownFiles);
    }),
  ),
);

it.live("lists nothing from a subfolder replaced while it is read", () =>
  withFixture(({ fs, hook, inside, path, read, root }) =>
    Effect.gen(function* () {
      const deep = path.join(root, "docs", "deep");
      hook.path = path.join(deep, "plan.txt");
      hook.run = fs
        .rename(deep, inside("moved"))
        .pipe(
          Effect.andThen(fs.makeDirectory(deep)),
          Effect.andThen(fs.writeFileString(path.join(deep, "plan.txt"), "another")),
          Effect.orDie,
        );
      expect(yield* read(yield* makeProject(root))).toMatchObject({
        truncated: false,
        partial: true,
        files: ["notes.md"],
      });
    }),
  ),
);

it.live("lists no files of a folder it could not finish, which may be a repository", () =>
  withFixture((built) =>
    Effect.gen(function* () {
      const { fs, init, listWithin, path, root } = built;
      const large = path.join(root, "large");
      yield* init(large);
      yield* Effect.forEach(
        Array.from({ length: 300 }, (_, index) => index),
        (index) => fs.writeFileString(path.join(large, `file-${index}`), ""),
        { concurrency: 32, discard: true },
      );
      const { files, truncated } = yield* listWithin({ entries: 20 });
      expect(truncated).toBe(true);
      expect(files.filter((file) => file.path.startsWith("large/"))).toEqual([]);
    }),
  ),
);

it.live("does not call the list cut off when only a withheld folder is past a limit", () =>
  withFixture((built) =>
    Effect.gen(function* () {
      const { listWithin, path, root, write } = built;
      yield* write("one/two/three.md");
      const hidden = new Set([path.join(root, "one", "two"), path.join(root, "docs", "deep")]);
      expect((yield* listWithin({ depth: 1 })).truncated).toBe(true);
      const withheld = yield* listWithin({ depth: 1 }, (folder) => hidden.has(folder));
      expect(withheld.truncated).toBe(false);
      // Only notes.md counts when every subfolder is withheld.
      const capped = yield* listWithin({ entries: 1 }, (folder) => folder !== root, 4);
      expect(capped).toMatchObject({
        truncated: false,
        partial: false,
        files: [{ path: "notes.md" }],
      });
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
  warm = false,
  primaryRemote?: string,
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
      if (cwd === project.workspaceRoot && !primaryRemote) return Effect.succeed(null);
      const name = `acme/${primaryRemote ?? path.basename(cwd)}`;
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
  if (warm) yield* service.list({ projectId: project.projectId, state: "open" });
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
it.live("shares the app's cached pull requests only for the same proven sources", () =>
  withFixture((built) =>
    Effect.gen(function* () {
      const { path, root } = built;
      const folders = ["alpha", "beta"].map((name) => found(path.join(root, name)));
      const project = yield* makeProject(root, primaryProjectId, folders);
      const warm = yield* readPullRequests(built, project, [], true);
      expect(warm.asked).toEqual(["acme/alpha", "acme/beta"]);
      yield* makeProject(path.join(root, "beta"), ProjectId.make("project:other"));
      const filtered = yield* readPullRequests(built, project, ["acme/beta"], true);
      expect(filtered.listed).toEqual(["acme/alpha"]);
      expect(filtered.failures).toEqual([]);
    }),
  ),
);

it.live.each(["linked", "subfolder"])(
  "reads the own %s primary folder's pull requests with another project at the root",
  (kind) =>
    withFixture((built) =>
      Effect.gen(function* () {
        const { inside, fs } = built;
        const main = inside("home", "workspace", "alpha");
        const folder =
          kind === "linked" ? inside("linked") : inside("home", "workspace", "alpha", "src");
        if (kind === "linked") {
          yield* git(
            main,
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.test",
            "commit",
            "--allow-empty",
            "-m",
            "initial",
          );
          yield* git(main, "worktree", "add", "-b", "topic", folder);
        } else {
          yield* fs.makeDirectory(folder);
          yield* fs.writeFileString(built.path.join(folder, "tracked"), "yes");
          yield* git(main, "add", "src/tracked");
        }
        yield* makeProject(main, ProjectId.make("project:owner"));
        const project = yield* makeProject(folder);
        expect(yield* readPullRequests(built, project, [], false, "alpha")).toEqual(onlyAlpha);
      }),
    ),
);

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

it.live(
  "keeps an added repository and an own clone, and only the worktree of a task checkout",
  () =>
    withFixture((built) =>
      Effect.gen(function* () {
        const { fs, init, inside, path, read, repositories, root } = built;
        const [alpha, beta] = [path.join(root, "alpha"), path.join(root, "beta")];
        yield* makeProject(beta, ProjectId.make("project:beta"));
        const both = { listed: ["acme/alpha", "acme/beta"], failures: [], truncated: false };
        const added = yield* makeProject(root, ProjectId.make("project:added"), [
          found(alpha),
          beta,
        ]);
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
        yield* git(beta, "worktree", "add", "-b", "secret", inside("beta-fix"));
        const { worktrees, partial } = yield* repositories.projectWorktrees(project);
        expect(worktrees.map(({ branch }) => branch)).toEqual(["one"]);
        expect(partial).toBe(false);
        // The worktree is this project's. The repository is not.
        expect(yield* readPullRequests(built, project)).toEqual(onlyAlpha);
        expect((yield* read(project)).repositories).toEqual(["alpha"]);
        const listed = yield* repositories.projectRepositories(project, undefined, true);
        expect(listed.map(({ root }) => root)).toEqual([alpha]);
      }),
    ),
);

it.live("does not mark a list for a repository it withholds", () =>
  withFixture(({ fs, path, repositories, root }) =>
    Effect.gen(function* () {
      const [alpha, beta] = [path.join(root, "alpha"), path.join(root, "beta")];
      const project = yield* makeProject(root, primaryProjectId, [found(alpha), found(beta)]);
      yield* fs.writeFileString(path.join(beta, ".git", "config"), "[broken");
      const list = repositories.projectRepositories(project, undefined, true);
      expect((yield* list).incomplete).toBe(true);
      yield* makeProject(beta, ProjectId.make("project:beta"));
      const listed = yield* list;
      expect(listed.map(({ root }) => root)).toEqual([alpha]);
      expect(listed.incomplete).toBeUndefined();
      expect((yield* repositories.projectWorktrees(project)).partial).toBe(false);
    }),
  ),
);

it.live.each(["claimed", "released", "replaced"] as const)(
  "answers nothing when a repository is %s while the repositories are read",
  (change) =>
    withFixture((built) =>
      Effect.gen(function* () {
        const { fs, hook, init, inside, path, repositories, root } = built;
        const [alpha, beta] = [path.join(root, "alpha"), path.join(root, "beta")];
        const project = yield* makeProject(root, primaryProjectId, [found(alpha), found(beta)]);
        const other = ProjectId.make("project:other");
        if (change === "released") yield* makeProject(beta, other);
        if (change === "replaced") yield* init(inside("theirs"));
        const services = yield* Effect.context<ProjectStore.ProjectStoreV2>();
        const list = repositories.projectRepositories(project, undefined, true);
        let changed = false;
        // Alpha's proof runs after ownership was decided.
        hook.path = path.join(alpha, ".git");
        hook.run = Effect.gen(function* () {
          changed = true;
          if (change === "claimed") yield* makeProject(beta, other);
          if (change === "released") yield* moveProject(other, inside("elsewhere"));
          if (change === "replaced") {
            yield* fs.rename(beta, inside("moved"));
            yield* fs.rename(inside("theirs"), beta);
          }
        }).pipe(Effect.provide(services), Effect.asVoid, Effect.orDie);
        expect(yield* Effect.flip(list)).toMatchObject({ reason: "unavailable" });
        expect(changed).toBe(true);
        expect((yield* list).length).toBe(change === "claimed" ? 1 : 2);
      }),
    ),
);

it.live.each([
  "repository claimed",
  "repository replaced",
  "folder claimed",
  "folder released",
] as const)("answers nothing with a %s while the folder is read", (change) =>
  withFixture((built) =>
    Effect.gen(function* () {
      const { fs, hook, init, inside, path, read, root, write } = built;
      yield* write("team/readme.md");
      yield* init(inside("theirs"));
      const target = path.join(root, change.startsWith("repository") ? "beta" : "team");
      const project = yield* makeProject(root);
      const other = ProjectId.make("project:other");
      if (change === "folder released") yield* makeProject(target, other);
      const services = yield* Effect.context<ProjectStore.ProjectStoreV2>();
      let changed = false;
      // Reached last, after both the repositories and the folder were listed.
      hook.path = path.join(root, "docs", "deep", "plan.txt");
      hook.run = Effect.gen(function* () {
        changed = true;
        if (change === "folder released") yield* moveProject(other, inside("elsewhere"));
        else if (change === "repository replaced") {
          yield* fs.rename(target, inside("moved"));
          yield* fs.rename(inside("theirs"), target);
        } else yield* makeProject(target, other);
      }).pipe(Effect.provide(services), Effect.asVoid, Effect.orDie);
      expect(yield* Effect.flip(read(project))).toMatchObject({ reason: "unavailable" });
      expect(changed).toBe(true);
      yield* read(project);
    }),
  ),
);

it.live("binds a replacement to a new proof and reports only missing discoveries it owns", () =>
  withFixture(({ fs, init, inside, path, repositories, root }) =>
    Effect.gen(function* () {
      const [alpha, beta] = [path.join(root, "alpha"), path.join(root, "beta")];
      const project = yield* makeProject(root, primaryProjectId, [found(alpha), found(beta)]);
      const read = repositories.readableFolders(project);
      const before = yield* read;
      expect([...before.folders.keys()].toSorted()).toEqual([root, alpha, beta]);
      yield* fs.rename(beta, inside("moved"));
      const missing = yield* read;
      expect(missing.complete).toBe(false);
      expect([...missing.folders.keys()].toSorted()).toEqual([root, alpha]);
      yield* init(beta);
      const after = yield* read;
      expect(after.complete).toBe(true);
      expect(after.folders.get(beta)?.key).not.toBe(before.folders.get(beta)?.key);
      yield* makeProject(beta, ProjectId.make("project:other"));
      yield* fs.rename(beta, inside("theirs"));
      expect((yield* read).complete).toBe(true);
    }),
  ),
);

it.live("keeps a scratch thread in a plain folder and grants no repositories", () =>
  withFixture(({ fs, inside, path, repositories }) =>
    Effect.gen(function* () {
      const scratch = inside("home", ".t3", "scratch");
      const folder = path.join(scratch, "fix-login-abc12345");
      yield* fs.makeDirectory(folder, { recursive: true });
      yield* fs.writeFileString(path.join(folder, "notes.md"), "notes");
      const project = yield* makeProject(scratch, ProjectId.make("project:no-project"));
      const threadId = ThreadId.make("thread:scratch");
      const thread = makeThread(threadId, DateTime.makeUnsafe(at), {
        projectId: project.projectId,
        worktreePath: folder,
      });
      yield* (yield* ProjectionStore.ProjectionStoreV2).apply(
        threadCreatedEvent("scratch", thread),
      );
      const grant = yield* repositories.workspaceAccess(project.projectId, folder);
      expect(grant.checkout).toBeUndefined();
      yield* grant.verify;
      const inventory = yield* repositories.projectInventory(project, true);
      expect((yield* inventory.checkouts([folder])).get(folder)).toEqual([]);
      expect(
        yield* repositories.threadRepositories({
          scope: { environmentId, projectId: project.projectId, threadId },
          threadCheckoutOnly: false,
          projectFolder: true,
        }),
      ).toEqual([]);
      yield* makeProject(folder, ProjectId.make("project:other-scratch"));
      expect(yield* Effect.isFailure(grant.verify)).toBe(true);
      expect((yield* inventory.checkouts([folder])).has(folder)).toBe(false);
    }),
  ),
);
