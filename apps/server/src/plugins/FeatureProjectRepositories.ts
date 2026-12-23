// oxlint-disable-next-line effecttsgo/node-builtin-import -- Repository keys must use the same deterministic SHA-256 as previous bindings.
import * as NodeCrypto from "node:crypto";

import type { PluginOperationScope, ProjectId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import { projectFolders } from "../workspace/WorkspaceFolders.ts";
import * as CheckoutOwnership from "./checkoutOwnership.ts";
import {
  asUnavailable,
  type Checkout,
  FeatureProjectRepositoryError,
  isMissing,
} from "./checkoutOwnership.ts";
import { makeProjectFolderListing, type FolderListing } from "./projectFolderListing.ts";

export { FeatureProjectRepositoryError };

interface Repository {
  readonly id: string;
  readonly name: string;
  readonly root: string;
}

interface ThreadRepository extends Repository {
  readonly projectRepositoryId: string;
}

interface ProjectWorktree extends Repository {
  readonly repositoryId: string;
  readonly branch: string | null;
  readonly head: string | null;
}

interface ProjectWorktrees {
  readonly worktrees: ReadonlyArray<ProjectWorktree>;
  readonly truncated: boolean;
  /** A repository or registered worktree could not be read. */
  readonly partial: boolean;
}

interface ProjectFolder extends FolderListing {
  readonly repositories: ReadonlyArray<{ readonly path: string; readonly repositoryId: string }>;
}

interface RepositoryCheckout {
  readonly repositoryId: string;
  readonly checkout: string;
}

interface ProjectInventory {
  readonly repositories: ReadonlyArray<Repository>;
  readonly checkouts: (
    worktreePaths: ReadonlyArray<string | null>,
  ) => Effect.Effect<ReadonlyMap<string | null, ReadonlyArray<RepositoryCheckout>>>;
}

export class FeatureProjectRepositories extends Context.Service<
  FeatureProjectRepositories,
  {
    /**
     * Fails only when an id selects a folder that cannot prove its repository. `incomplete` when a
     * full list leaves out a folder that is gone or whose repository cannot be read or proven.
     * `withholdOthers` also leaves out repositories found in the project folder that T3 records as
     * another project's, without a mark. It fails when who has them changes during the read.
     */
    readonly projectRepositories: (
      project: ProjectStore.ProjectRow,
      repositoryId?: string,
      withholdOthers?: boolean,
    ) => Effect.Effect<
      ReadonlyArray<Repository> & { readonly incomplete?: boolean },
      FeatureProjectRepositoryError
    >;
    /** Names and sizes in a project folder that is not in a Git repository. */
    readonly projectFolder: (
      project: ProjectStore.ProjectRow,
    ) => Effect.Effect<ProjectFolder, FeatureProjectRepositoryError>;
    readonly threadRepositories: (input: {
      readonly scope: PluginOperationScope;
      readonly repositoryId?: string;
      readonly threadCheckoutOnly: boolean;
    }) => Effect.Effect<ReadonlyArray<ThreadRepository>, FeatureProjectRepositoryError>;
    /** False when the thread's folder sits in another project's task folder, or strays in one. */
    readonly ownsThreadCheckout: (
      project: Pick<ProjectStore.ProjectRow, "projectId" | "workspaceRoot">,
      worktreePath: string | null,
    ) => Effect.Effect<boolean>;
    /** Folders this project works in that plugins are refused until someone repairs them. */
    readonly refusedFolders: (projectId: ProjectId) => Effect.Effect<ReadonlyArray<string>>;
    /**
     * The project's folders without repositories found in it that T3 records as another project's,
     * each with the identity of the folder that was decided about. `withheld` when one was left out.
     */
    readonly ownFolders: (project: ProjectStore.ProjectRow) => Effect.Effect<
      {
        readonly folders: ReadonlyMap<string, string | undefined>;
        readonly withheld: boolean;
      },
      FeatureProjectRepositoryError
    >;
    /**
     * The project's folders, or those in `own`, without those that are gone, have a repository Git
     * cannot read, have one that does not name them back, or are no longer the folder `own` was
     * decided about. Each comes with the checkout that was proven, whose key is empty for a folder
     * without its own. `complete` when none was left out.
     */
    readonly readableFolders: (
      project: ProjectStore.ProjectRow,
      own?: ReadonlyMap<string, string | undefined>,
    ) => Effect.Effect<{
      readonly folders: ReadonlyMap<
        string,
        { readonly key: string; readonly gitDirectory: string | undefined }
      >;
      readonly complete: boolean;
    }>;
    /** Linked worktrees of the project's repositories, or the one an id still selects. */
    readonly projectWorktrees: (
      project: ProjectStore.ProjectRow,
      worktreeId?: string,
    ) => Effect.Effect<ProjectWorktrees, FeatureProjectRepositoryError>;
    readonly projectInventory: (
      project: ProjectStore.ProjectRow,
    ) => Effect.Effect<ProjectInventory>;
  }
>()("t3/plugins/FeatureProjectRepositories") {}

interface RepositorySource {
  readonly original: string;
  readonly name: string;
  readonly primary: boolean;
}

const repositoryIdPattern = /^[a-f0-9]{64}\.[a-f0-9]{64}$/;
const worktreeIdPattern = /^[a-f0-9]{64}\.[a-f0-9]{64}\.[a-f0-9]{64}$/;
const gitObjectIdPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
/** One repository can hold hundreds of agent worktrees. */
const PROJECT_WORKTREE_LIMIT = 512;
const WORKTREE_READ_TIMEOUT = "20 seconds";
const FOLDER_READ_TIMEOUT = "15 seconds";
/** Shared by every plugin's worktree reads, so they leave Git capacity for the user's own work. */
const WORKTREE_GIT_CONCURRENCY = 2;
const hash = (value: ReadonlyArray<string>) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

interface WorktreeCandidate {
  readonly path: string;
  readonly branch: string | null;
  readonly head: string | null;
}

/** Parses `git worktree list --porcelain -z`. The first record is the main or bare repository. */
const parseLinkedWorktrees = (output: string): ReadonlyArray<WorktreeCandidate> =>
  output
    .split("\0\0")
    .slice(1)
    .flatMap((record) => {
      const fields = record.split("\0");
      const value = (label: string) =>
        fields.find((field) => field.startsWith(label + " "))?.slice(label.length + 1);
      const worktree = value("worktree");
      const head = value("HEAD");
      if (worktree === undefined) return [];
      return [
        {
          path: worktree,
          branch: value("branch")?.replace(/^refs\/heads\//, "") ?? null,
          head: head && gitObjectIdPattern.test(head) && !/^0+$/.test(head) ? head : null,
        },
      ];
    });

/** A read of many folders skips one that fails. A read of one says when it cannot be proven. */
const skipUnless =
  (selected: boolean) =>
  <A, R>(read: Effect.Effect<A, FeatureProjectRepositoryError, R>) =>
    read.pipe(
      Effect.catchIf(
        (error) => !selected || error.reason !== "unproven-checkout",
        () => Effect.undefined,
      ),
    );

const uniqueBy = <A>(entries: ReadonlyArray<A>, key: (entry: A) => string) => {
  const unique = new Map<string, A>();
  for (const entry of entries) {
    const id = key(entry);
    if (!unique.has(id)) unique.set(id, entry);
  }
  return [...unique.values()];
};

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* VcsProcess.VcsProcess;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const taskFolders = yield* TaskFolderStore.TaskFolderStore;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* identity.getEnvironmentId;
  const platform = yield* HostProcess.Platform;
  const spawnCwd = yield* HostProcess.WorkingDirectory;
  const gitEnv = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: platform === "win32" ? "NUL" : "/dev/null",
    GIT_NO_LAZY_FETCH: "1",
  };

  const {
    directory,
    resolveCheckout,
    resolveLinkedWorktree,
    requireOwnRepository,
    recordRefusal,
    resolveOwnCheckout,
    hasRefusals,
    stillRefused,
  } = yield* CheckoutOwnership.CheckoutOwnership;
  const worktreeGit = yield* Semaphore.make(WORKTREE_GIT_CONCURRENCY);
  const plainFolder = yield* makeProjectFolderListing(directory);
  const folderReads = yield* Semaphore.make(1);

  const listLinkedWorktrees = Effect.fn("FeatureProjectRepositories.listLinkedWorktrees")(
    function* (source: Checkout) {
      const list = (...args: ReadonlyArray<string>) =>
        worktreeGit.withPermit(
          git.run({
            operation: "FeatureProjectRepositories.listLinkedWorktrees",
            command: "git",
            cwd: source.root.path,
            spawnCwd,
            args: [
              "--no-optional-locks",
              ...VcsProcess.WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
              "-C",
              source.root.path,
              "worktree",
              "list",
              "--porcelain",
              ...args,
            ],
            env: gitEnv,
            timeoutMs: 10_000,
            maxOutputBytes: 1_048_576,
            outputMode: "error",
          }),
        );
      // Pre-2.36 Git rejects worktree list -z; normalize its line output to NUL records.
      const result = yield* list("-z").pipe(
        Effect.catchTags({
          VcsProcessExitError: () =>
            list().pipe(
              Effect.map((output) => ({
                ...output,
                stdout: output.stdout.replaceAll("\n", "\0"),
              })),
            ),
        }),
        Effect.mapError(asUnavailable),
      );
      return {
        candidates: parseLinkedWorktrees(result.stdout).map((candidate) => ({
          ...candidate,
          // Before 2.48, Git prints a relative link as stored: relative to its admin folder, all
          // of which sit at this depth.
          path: path.resolve(source.common.path, "worktrees", "_", candidate.path),
        })),
        readable: result.stdoutInvalidUtf8 !== true && !result.stdoutTruncated,
      };
    },
  );

  /** After a failed read: a plain folder never had a repository to miss. */
  const shouldHaveRepository = Effect.fn("FeatureProjectRepositories.shouldHaveRepository")(
    function* (original: string) {
      const folder = yield* fs.stat(original).pipe(Effect.exit);
      if (Exit.isFailure(folder)) return true;
      return yield* fs.lstat(path.join(original, ".git")).pipe(
        Effect.as(true),
        Effect.catch((error) => Effect.succeed(error.reason._tag !== "NotFound")),
      );
    },
  );

  /**
   * Decides which worktrees T3 records as another project's: by the innermost project, task or
   * tracked folder around it, by project folders inside it, and by the threads that work in it.
   * Folders are compared by identity because a path has many spellings.
   */
  const readOtherProjects = Effect.fn("FeatureProjectRepositories.readOtherProjects")(function* (
    project: ProjectStore.ProjectRow,
    worktrees: ReadonlyArray<string>,
  ) {
    const registered = yield* projects.list().pipe(Effect.mapError(asUnavailable));
    // The records of a deleted project outlive it, and nobody could release what they claim.
    const known = new Set<string>(registered.map(({ projectId }) => projectId));
    const tasks = (yield* taskFolders.list.pipe(Effect.mapError(asUnavailable))).filter(
      ({ projectId }) => known.has(projectId),
    );
    const threads = yield* projections
      .getThreadWorktreePaths({ includeArchived: true })
      .pipe(Effect.mapError(asUnavailable));

    // On Windows, touching a network path signs in to its host, and agents can write thread paths.
    const reachable = (folder: string) =>
      path.isAbsolute(folder) &&
      (platform !== "win32" || !isNetworkPath(folder) || isNetworkPath(project.workspaceRoot));
    const canonical = (folder: string) => fs.realPath(folder).pipe(Effect.option);
    const identities = new Map<string, string | undefined>();
    const identify = Effect.fnUntraced(function* (folder: string) {
      if (!identities.has(folder)) {
        const found = yield* directory(folder).pipe(Effect.option);
        identities.set(folder, Option.getOrUndefined(found)?.identity);
      }
      return identities.get(folder);
    });
    /** The value `match` finds for the innermost folder around `start` that it recognizes. */
    const innermost = Effect.fnUntraced(function* <A>(
      start: string,
      match: (identity: string | undefined, folder: string) => Effect.Effect<A | undefined>,
    ) {
      for (let folder = start; ; folder = path.dirname(folder)) {
        const found = yield* match(yield* identify(folder), folder);
        if (found !== undefined || path.dirname(folder) === folder) return found;
      }
    });
    const record = (owners: Map<string, Set<string>>, identity: string, projectId: string) =>
      owners.set(identity, (owners.get(identity) ?? new Set()).add(projectId));

    const roots = registered.map((entry) => ({
      projectId: entry.projectId,
      root: entry.workspaceRoot,
    }));
    const tracked = registered.flatMap(({ projectId, trackedFolders }) =>
      trackedFolders
        // The stored list also holds repositories T3 found in the project, which nobody follows.
        .filter(({ discovered }) => discovered !== true)
        .map((folder) => ({ projectId, root: folder.path })),
    );
    const owners = new Map<string, Set<string>>();
    // Tracking a folder someone else opened does not make it shared.
    const followers = new Map<string, Set<string>>();
    for (const [folders, claims] of [
      [[...roots, ...tasks], owners],
      [tracked, followers],
    ] as const) {
      for (const { projectId, root } of folders) {
        const identity = reachable(root) ? yield* identify(root) : undefined;
        if (identity !== undefined) record(claims, identity, projectId);
      }
    }
    const ownTasks = new Set<string | undefined>();
    for (const { projectId, root } of tasks) {
      if (projectId === project.projectId && reachable(root)) ownTasks.add(yield* identify(root));
    }
    ownTasks.delete(undefined);

    const candidates = new Set<string | undefined>(
      yield* Effect.forEach(worktrees, identify, { concurrency: 8 }),
    );
    /** The listed worktree a folder is in, but not across into another checkout inside it. */
    const worktreeAround = (folder: string) =>
      innermost(folder, (identity, at) =>
        identity !== undefined && candidates.has(identity)
          ? Effect.succeed(identity)
          : fs.exists(path.join(at, ".git")).pipe(
              Effect.orElseSucceed(() => true),
              Effect.map((isCheckout) => (isCheckout ? "" : undefined)),
            ),
      );
    const opened = new Map<string, Set<string>>();
    // Both walks below only look for listed worktrees.
    yield* Effect.forEach(
      candidates.size === 0 ? [] : [...roots, ...tracked].filter(({ root }) => reachable(root)),
      Effect.fnUntraced(function* ({ projectId, root }) {
        // Another branch may lack the folder. The project was still opened in this worktree.
        const start = Option.getOrElse(yield* canonical(root), () => path.resolve(root));
        const worktree = yield* worktreeAround(start);
        if (worktree) record(opened, worktree, projectId);
      }),
      { concurrency: 8, discard: true },
    );
    const users = new Map<string, Set<string>>();
    yield* Effect.forEach(
      uniqueBy(
        threads.filter(
          ({ projectId, worktreePath }) =>
            candidates.size > 0 && known.has(projectId) && reachable(worktreePath),
        ),
        ({ projectId, worktreePath }) => projectId + "\0" + worktreePath,
      ),
      Effect.fnUntraced(function* ({ projectId, worktreePath }) {
        const start = yield* canonical(worktreePath);
        if (Option.isNone(start)) return;
        const worktree = yield* worktreeAround(start.value);
        if (worktree) record(users, worktree, projectId);
      }),
      { concurrency: 8, discard: true },
    );

    const locations = new Map<string, string>();
    const located = Effect.fnUntraced(function* (worktree: string) {
      const known = locations.get(worktree);
      if (known !== undefined) return known;
      const found = Option.getOrElse(yield* canonical(worktree), () => path.resolve(worktree));
      locations.set(worktree, found);
      return found;
    });
    const isOthers = (recorded: ReadonlySet<string> | undefined) =>
      recorded !== undefined && !recorded.has(project.projectId);
    const claims = (identity: string | undefined) =>
      identity === undefined ? undefined : (owners.get(identity) ?? followers.get(identity));
    /** Whether another project has the folder. */
    const contains = Effect.fnUntraced(function* (worktree: string) {
      const start = yield* located(worktree);
      const owner = yield* innermost(start, (identity) => Effect.succeed(claims(identity)));
      const identity = (yield* identify(start)) ?? "";
      return [owner, opened.get(identity), users.get(identity)].some(isOthers);
    });
    /** Whether another project's folder starts exactly here. */
    const startsAt = (identity: string) => isOthers(claims(identity));
    /** Whether this project's own task folders or threads work in the listed worktree. */
    const usesWorktree = Effect.fnUntraced(function* (worktree: string) {
      const start = yield* located(worktree);
      if (users.get((yield* identify(start)) ?? "")?.has(project.projectId)) return true;
      const task = yield* innermost(start, (identity) =>
        Effect.succeed(ownTasks.has(identity) ? true : undefined),
      );
      return task === true;
    });
    /** The folder the answers above are about, to compare with the one a caller reads. */
    const identityOf = (folder: string) => located(folder).pipe(Effect.flatMap(identify));
    return { contains, usesWorktree, identityOf, startsAt };
  });

  const repositorySources = Effect.fn("FeatureProjectRepositories.repositorySources")(function* (
    project: ProjectStore.ProjectRow,
    includeTracked = true,
  ) {
    const sources: RepositorySource[] = [
      { original: path.resolve(project.workspaceRoot), name: project.title, primary: true },
    ];
    if (includeTracked) {
      const tracked = yield* projectFolders(project).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      for (const folder of tracked) {
        if (path.isAbsolute(folder.path)) {
          sources.push({ original: path.resolve(folder.path), name: folder.name, primary: false });
        }
      }
    }
    return uniqueBy(sources, (source) => source.original);
  });

  const checkoutContext = Effect.fn("FeatureProjectRepositories.checkoutContext")(function* (
    project: Pick<ProjectStore.ProjectRow, "projectId" | "workspaceRoot">,
    worktreePath: string | null,
  ) {
    const threadRoot = worktreePath ?? project.workspaceRoot;
    if (!path.isAbsolute(project.workspaceRoot) || !path.isAbsolute(threadRoot)) {
      return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
    }
    const workspaceRoot = path.resolve(project.workspaceRoot);
    const cwd = path.resolve(threadRoot);
    const shared = worktreePath === null;
    const task = shared
      ? null
      : yield* taskFolders.findContaining(cwd).pipe(Effect.mapError(asUnavailable));
    if (task === null)
      return { workspaceRoot, cwd, shared, task, taskRoot: null, taskCwd: null, foreign: false };
    if (task.projectId !== project.projectId || path.resolve(task.projectRoot) !== workspaceRoot) {
      return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
    }
    const taskRoot = yield* fs.realPath(task.root).pipe(Effect.mapError(asUnavailable));
    const taskCwd = yield* fs.realPath(cwd).pipe(Effect.mapError(asUnavailable));
    if (!isWithinRoot(path, taskCwd, taskRoot)) {
      return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
    }
    // Containment alone is not ownership: a stray checkout nested in another task's folder
    // must not inherit that task's repositories.
    const owned =
      cwd === path.resolve(task.root) ||
      cwd === path.resolve(task.projectPath) ||
      task.repositories.some(({ worktreePath }) => cwd === path.resolve(worktreePath));
    return {
      workspaceRoot,
      cwd,
      shared,
      task: owned ? task : null,
      taskRoot,
      taskCwd,
      foreign: !owned,
    };
  });

  const checkoutPath = (
    entry: RepositorySource,
    context: Effect.Success<ReturnType<typeof checkoutContext>>,
  ) => {
    const { task, cwd } = context;
    if (context.foreign) return undefined;
    if (task === null) {
      if (entry.primary) return cwd;
      return context.shared ? entry.original : undefined;
    }
    if (entry.primary) return task.projectIsWorktree ? task.projectPath : undefined;
    const matches = task.repositories.filter(
      ({ repositoryPath }) => path.resolve(repositoryPath) === entry.original,
    );
    return matches.length === 1 ? matches[0]?.worktreePath : undefined;
  };

  const resolveTarget = Effect.fn("FeatureProjectRepositories.resolveTarget")(function* (
    original: string,
    source: Checkout,
    checkout: string,
    taskRoot: string | null,
  ) {
    const target = checkout === original ? source : yield* resolveCheckout(checkout);
    if (
      source.common.path !== target.common.path ||
      source.common.identity !== target.common.identity ||
      (taskRoot !== null && !isWithinRoot(path, target.root.path, taskRoot))
    ) {
      return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
    }
    return target;
  });

  const checkoutId = (key: string, source: Checkout, target: Checkout) => {
    const binding = JSON.stringify([source.root, target.root, source.common]);
    return key + "." + hash([binding, target.gitDirectory.path, target.gitDirectory.identity]);
  };

  const projectRepositoryId = (project: ProjectStore.ProjectRow, root: string) =>
    hash([environmentId, project.projectId, project.createdAt, root]);

  const projectRepositoryKey = (project: ProjectStore.ProjectRow, original: string) =>
    hash(["project", environmentId, project.projectId, project.createdAt, original]);

  /**
   * Which repositories another project has, by the innermost recorded folder at or around each. One
   * opened or added here stays; task checkouts and what happens below do not count. Compare each
   * identity with the folder that is read, and `signature` with a second decision before answering.
   */
  const decideOwners = Effect.fn("FeatureProjectRepositories.decideOwners")(function* (
    project: ProjectStore.ProjectRow,
    sources: ReadonlyArray<RepositorySource>,
  ) {
    const added = new Set(
      project.trackedFolders
        .filter(({ discovered }) => discovered !== true)
        .map((folder) => path.resolve(folder.path)),
    );
    const found = sources.filter(({ original, primary }) => !primary && !added.has(original));
    const identities = new Map<string, string | undefined>();
    const hidden = new Set<string>();
    // No worktrees are asked about, so what happens below or in a repository is not looked up.
    const others = yield* readOtherProjects(project, []);
    for (const { original } of found) {
      identities.set(original, yield* others.identityOf(original));
      if (yield* others.contains(original)) hidden.add(original);
    }
    return {
      startsAt: others.startsAt,
      identities,
      own: sources.filter(({ original }) => !hidden.has(original)),
      signature: [...identities]
        .map(([original, identity]) => [original, identity, hidden.has(original)].join("\0"))
        .join("\0"),
    };
  });
  type OwnerDecision = Effect.Success<ReturnType<typeof decideOwners>>;

  /** Fails when who has a repository changed since `before`, whatever was read in between. */
  const requireSameOwners = Effect.fn("FeatureProjectRepositories.requireSameOwners")(function* (
    project: ProjectStore.ProjectRow,
    sources: ReadonlyArray<RepositorySource>,
    before: OwnerDecision,
  ) {
    const now = yield* decideOwners(project, sources);
    if (now.signature !== before.signature) {
      return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
    }
    return now;
  });

  const readRepositories = Effect.fn("FeatureProjectRepositories.readRepositories")(function* (
    project: ProjectStore.ProjectRow,
    sources: ReadonlyArray<RepositorySource>,
    repositoryId?: string,
    decision?: OwnerDecision,
  ) {
    let incomplete = false;
    let replaced = false;
    const candidates = yield* Effect.forEach(
      // A repository another project has is dropped before anything could mark the list for it.
      decision?.own ?? sources,
      Effect.fnUntraced(
        function* ({ original, name }) {
          const key = projectRepositoryKey(project, original);
          if (repositoryId !== undefined && !repositoryId.startsWith(key)) return undefined;
          const source = yield* resolveOwnCheckout(original).pipe(
            Effect.tapError(() =>
              repositoryId === undefined
                ? shouldHaveRepository(original).pipe(
                    Effect.map((missed) => {
                      if (missed) incomplete = true;
                    }),
                  )
                : Effect.void,
            ),
          );
          const decided = decision?.identities;
          if (decided?.has(original) && decided.get(original) !== source.root.identity) {
            replaced = true;
          }
          const id = checkoutId(key, source, source);
          return repositoryId === undefined || repositoryId === id
            ? { id, name, root: source.root.path }
            : undefined;
        },
        skipUnless(repositoryId !== undefined),
      ),
      { concurrency: 4 },
    );
    if (replaced) return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
    const repositories = uniqueBy(
      candidates.filter((entry) => entry !== undefined),
      (entry) => entry.root,
    );
    return incomplete ? Object.assign(repositories, { incomplete }) : repositories;
  });

  const projectRepositories = Effect.fn("FeatureProjectRepositories.projectRepositories")(
    function* (project: ProjectStore.ProjectRow, repositoryId?: string, withholdOthers = false) {
      if (
        !path.isAbsolute(project.workspaceRoot) ||
        (repositoryId !== undefined && !repositoryIdPattern.test(repositoryId))
      ) {
        return [];
      }
      const sources = yield* repositorySources(project);
      if (!withholdOthers) return yield* readRepositories(project, sources, repositoryId);
      const decision = yield* decideOwners(project, sources);
      const repositories = yield* readRepositories(project, sources, repositoryId, decision);
      yield* requireSameOwners(project, sources, decision);
      return repositories;
    },
  );

  const projectFolder: FeatureProjectRepositories["Service"]["projectFolder"] = Effect.fn(
    "FeatureProjectRepositories.projectFolder",
  )(
    function* (project) {
      const root = yield* plainFolder.capture(project.workspaceRoot);
      const sources = yield* repositorySources(project);
      const decision = yield* decideOwners(project, sources);
      const visible = new Map(
        (yield* readRepositories(project, sources, undefined, decision)).map(({ id, root }) => [
          root,
          id,
        ]),
      );
      const met = new Map<string, boolean>();
      const listing = yield* plainFolder.list(root, (folder) => {
        const theirs = decision.startsAt(folder.identity);
        met.set(folder.identity, theirs);
        return theirs && !visible.has(folder.path);
      });
      yield* plainFolder.verify(project.workspaceRoot, root);
      const now = yield* requireSameOwners(project, sources, decision);
      for (const [folder, theirs] of met) {
        if (now.startsAt(folder) !== theirs) {
          return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
        }
      }
      return {
        ...listing,
        // From the project's own list, so both reads agree. One added by hand can sit inside
        // another project's folder, which the listing does not enter.
        repositories: [...visible]
          .filter(([folder]) => folder !== root.path && isWithinRoot(path, folder, root.path))
          .map(([folder, repositoryId]) => ({
            path: path.relative(root.path, folder).split(path.sep).join("/"),
            repositoryId,
          }))
          .toSorted((a, b) => (a.path < b.path ? -1 : 1)),
      };
    },
    (read) => folderReads.withPermit(read),
    Effect.timeoutOrElse({
      duration: FOLDER_READ_TIMEOUT,
      orElse: () => Effect.fail(new FeatureProjectRepositoryError({ reason: "unavailable" })),
    }),
  );

  const ownFolders = Effect.fn("FeatureProjectRepositories.ownFolders")(function* (
    project: ProjectStore.ProjectRow,
  ) {
    // The stored list, which the pull request list reads, can still name what the disk lost.
    const stored = project.trackedFolders.map((folder): RepositorySource => ({
      original: path.resolve(folder.path),
      name: folder.name,
      primary: false,
    }));
    const sources = uniqueBy(
      [...(yield* repositorySources(project)), ...stored],
      ({ original }) => original,
    );
    const { own, identities } = yield* decideOwners(project, sources);
    return {
      folders: new Map(own.map(({ original }) => [original, identities.get(original)])),
      withheld: own.length < sources.length,
    };
  });

  const readableFolders = Effect.fn("FeatureProjectRepositories.readableFolders")(function* (
    project: ProjectStore.ProjectRow,
    own?: ReadonlyMap<string, string | undefined>,
  ) {
    const sources = (yield* repositorySources(project))
      .map(({ original }) => original)
      .filter((original) => own?.has(original) !== false);
    const checked = yield* Effect.forEach(
      sources,
      (folder) =>
        worktreeGit.withPermit(resolveOwnCheckout(folder)).pipe(
          Effect.map((source) => {
            // Who has it was decided about another folder than the one that is here now.
            const decided = own?.get(folder);
            if (decided !== undefined && decided !== source.root.identity) return undefined;
            return {
              key: checkoutId("", source, source),
              gitDirectory: source.gitDirectory.path,
            };
          }),
          Effect.catch(() =>
            shouldHaveRepository(folder).pipe(
              Effect.map((missed) => (missed ? undefined : { key: "", gitDirectory: undefined })),
            ),
          ),
          Effect.map((checkout) => [folder, checkout] as const),
        ),
      { concurrency: 4 },
    );
    const folders = new Map(
      checked.flatMap(([folder, checkout]) => (checkout ? [[folder, checkout]] : [])),
    );
    return { folders, complete: folders.size === sources.length };
  });

  const projectWorktrees: FeatureProjectRepositories["Service"]["projectWorktrees"] = Effect.fn(
    "FeatureProjectRepositories.projectWorktrees",
  )(
    function* (project, worktreeId) {
      const nothing = { worktrees: [], truncated: false, partial: false };
      if (
        !path.isAbsolute(project.workspaceRoot) ||
        (worktreeId !== undefined && !worktreeIdPattern.test(worktreeId))
      ) {
        return nothing;
      }
      let partial = false;
      /** Drops what cannot be read, and reports the listing partial unless it is truly absent. */
      const present = <A>(
        read: Effect.Effect<A, FeatureProjectRepositoryError>,
        isAbsent: (error: FeatureProjectRepositoryError) => boolean = () => false,
      ) =>
        read.pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              if (!isAbsent(error)) partial = true;
              return undefined;
            }),
          ),
        );
      const added = new Set(
        project.trackedFolders
          .filter(({ discovered }) => discovered !== true)
          .map((folder) => path.resolve(folder.path)),
      );
      const registered = yield* Effect.forEach(
        (yield* repositorySources(project)).filter(
          ({ original }) =>
            worktreeId === undefined ||
            worktreeId.startsWith(projectRepositoryKey(project, original)),
        ),
        Effect.fnUntraced(function* ({ original, primary }) {
          const source = yield* worktreeGit
            .withPermit(resolveOwnCheckout(original))
            .pipe(Effect.option, Effect.map(Option.getOrUndefined));
          return {
            key: projectRepositoryKey(project, original),
            original,
            // Someone opened or added it here, whoever else has it too.
            chosen: primary || added.has(original),
            source,
            missed: source === undefined && (yield* shouldHaveRepository(original)),
          };
        }),
        { concurrency: 4 },
      );
      const sources = registered.flatMap(({ source, ...entry }) =>
        source === undefined ? [] : [{ ...entry, source }],
      );
      const repositories = yield* Effect.forEach(
        // Two registered checkouts of one repository share its worktrees.
        uniqueBy(sources, ({ source }) => source.common.identity),
        Effect.fnUntraced(function* ({ source }) {
          const linked = yield* listLinkedWorktrees(source).pipe(
            Effect.orElseSucceed(() => ({ candidates: [], readable: false })),
          );
          return {
            ...linked,
            checkouts: sources.filter(
              (entry) => entry.source.common.identity === source.common.identity,
            ),
          };
        }),
        { concurrency: 4 },
      );
      /**
       * What this project may see. Another project's repository can sit in this one's folder: then
       * only the worktrees this project's own tasks and threads use are shown.
       */
      const decide = Effect.gen(function* () {
        const found = registered.filter(({ chosen }) => !chosen);
        const candidates = repositories.flatMap((entry) => entry.candidates);
        if (found.length + candidates.length === 0)
          return { hidden: new Set<string>(), visible: [] };
        const others = yield* readOtherProjects(
          project,
          candidates.map((candidate) => candidate.path),
        );
        const hidden = new Set<string>();
        for (const { original, source } of found) {
          // The worktrees were listed from this checkout, so the decision has to be about it too.
          if (source && source.root.identity !== (yield* others.identityOf(original))) {
            return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
          }
          if (yield* others.contains(original)) hidden.add(original);
        }
        const visible = yield* Effect.forEach(
          repositories,
          Effect.fnUntraced(function* ({ candidates, checkouts }) {
            const own = checkouts.find(({ original }) => !hidden.has(original));
            const { key, source } = own ?? checkouts[0]!;
            const shown = yield* Effect.filter(
              candidates,
              Effect.fnUntraced(function* (candidate) {
                if (yield* others.contains(candidate.path)) return false;
                return own !== undefined || (yield* others.usesWorktree(candidate.path));
              }),
              { concurrency: 8 },
            );
            return yield* Effect.forEach(shown, (candidate) =>
              others
                .identityOf(candidate.path)
                .pipe(Effect.map((folder) => ({ key, source, candidate, folder }))),
            );
          }),
        );
        return { hidden, visible: visible.flat() };
      });
      const { hidden, visible } = yield* decide;
      // Only now: a mark for a hidden repository would tell that it is there.
      if (
        registered.some(({ missed, original }) => missed && !hidden.has(original)) ||
        repositories.some(
          ({ readable, checkouts }) =>
            !readable && checkouts.some(({ original }) => !hidden.has(original)),
        )
      ) {
        partial = true;
      }
      const repositoryRoots = new Set(sources.map(({ source }) => source.root.identity));
      const resolved = yield* Effect.forEach(
        visible,
        Effect.fnUntraced(function* ({ key, source, candidate, folder }) {
          const worktreeKey = hash([key, source.common.path, candidate.path]);
          if (worktreeId !== undefined && !worktreeId.startsWith(key + "." + worktreeKey)) {
            return undefined;
          }
          // A pruned, unmounted or deleted checkout is absent, not unreadable.
          const target = yield* present(resolveLinkedWorktree(source, candidate.path), isMissing);
          if (target === undefined || repositoryRoots.has(target.root.identity)) return undefined;
          // Another folder has taken its place since this one was found to be the project's.
          if (target.root.identity !== folder) {
            return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
          }
          const id = key + "." + checkoutId(worktreeKey, source, target);
          if (worktreeId !== undefined) {
            if (worktreeId !== id) return undefined;
            // Git must agree before a worker reads here: worktree config can redirect the root.
            const checkout = yield* present(
              worktreeGit.withPermit(resolveCheckout(target.root.path)),
            );
            if (checkout?.gitDirectory.identity !== target.gitDirectory.identity) return undefined;
          }
          return {
            id,
            repositoryId: checkoutId(key, source, source),
            name: path.basename(target.root.path),
            branch: candidate.branch,
            head: candidate.head,
            root: target.root.path,
          };
        }),
        { concurrency: 8 },
      );
      const worktrees = uniqueBy(
        resolved.filter((entry) => entry !== undefined),
        (entry) => entry.root,
      );
      const now = yield* decide;
      const decision = ({ hidden, visible }: typeof now) =>
        [
          ...hidden,
          "",
          ...visible.map(({ key, candidate, folder }) => [key, candidate.path, folder].join()),
        ].join("\0");
      if (decision(now) !== decision({ hidden, visible })) {
        return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
      }
      return {
        worktrees: worktrees.slice(0, PROJECT_WORKTREE_LIMIT),
        truncated: worktrees.length > PROJECT_WORKTREE_LIMIT,
        partial,
      };
    },
    Effect.timeoutOrElse({
      duration: WORKTREE_READ_TIMEOUT,
      orElse: () => Effect.fail(new FeatureProjectRepositoryError({ reason: "unavailable" })),
    }),
  );

  const threadRepositories: FeatureProjectRepositories["Service"]["threadRepositories"] = Effect.fn(
    "FeatureProjectRepositories.threadRepositories",
  )(function* ({ scope, repositoryId, threadCheckoutOnly }) {
    if (scope.environmentId !== environmentId) {
      return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
    }
    const project = yield* projects.get(scope.projectId).pipe(Effect.mapError(asUnavailable));
    if (
      Option.isNone(project) ||
      project.value.deletedAt !== null ||
      project.value.archivedAt !== null
    ) {
      return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
    }
    const thread = yield* projections
      .getThreadShell(scope.threadId)
      .pipe(Effect.mapError(asUnavailable));
    if (
      thread === null ||
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      thread.projectId !== scope.projectId
    ) {
      return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
    }
    if (repositoryId !== undefined && !repositoryIdPattern.test(repositoryId)) return [];

    const context = yield* checkoutContext(project.value, thread.worktreePath);
    const sources = yield* repositorySources(
      project.value,
      context.task !== null || (context.shared && !threadCheckoutOnly),
    );
    const candidates = yield* Effect.forEach(
      sources,
      Effect.fnUntraced(
        function* (entry) {
          const checkout = checkoutPath(entry, context);
          if (checkout === undefined) return undefined;
          const key = hash([
            scope.environmentId,
            scope.projectId,
            scope.threadId,
            project.value.createdAt,
            DateTime.formatIso(thread.createdAt),
            context.workspaceRoot,
            context.cwd,
            context.task?.root ?? "",
            entry.original,
            checkout,
          ]);
          if (repositoryId !== undefined && !repositoryId.startsWith(key)) return undefined;
          const source = yield* resolveOwnCheckout(entry.original);
          const target =
            checkout === entry.original
              ? yield* resolveTarget(entry.original, source, checkout, context.taskRoot)
              : yield* recordRefusal(
                  checkout,
                  resolveTarget(entry.original, source, checkout, context.taskRoot).pipe(
                    Effect.tap(requireOwnRepository),
                  ),
                );
          if (
            threadCheckoutOnly &&
            context.taskCwd !== null &&
            target.root.path !== context.taskCwd
          ) {
            return undefined;
          }
          const id = checkoutId(key, source, target);
          return repositoryId === undefined || repositoryId === id
            ? {
                id,
                projectRepositoryId: projectRepositoryId(project.value, source.root.path),
                name: entry.name,
                root: target.root.path,
              }
            : undefined;
        },
        skipUnless(repositoryId !== undefined),
      ),
      { concurrency: 4 },
    );
    return uniqueBy(
      candidates.filter((entry) => entry !== undefined),
      (entry) => entry.root,
    );
  });

  const ownsThreadCheckout: FeatureProjectRepositories["Service"]["ownsThreadCheckout"] = (
    project,
    worktreePath,
  ) =>
    checkoutContext(project, worktreePath).pipe(
      Effect.map(({ foreign }) => !foreign),
      Effect.orElseSucceed(() => false),
    );

  const refusedFolders = Effect.fn("FeatureProjectRepositories.refusedFolders")(
    function* (projectId: ProjectId) {
      if (!hasRefusals()) return [];
      const project = yield* projects.get(projectId);
      if (Option.isNone(project) || project.value.deletedAt !== null) return [];
      const threads = yield* projections.getThreadWorktreePaths();
      const tasks = yield* taskFolders.list;
      return yield* stillRefused([
        ...(yield* repositorySources(project.value)).map(({ original }) => original),
        ...threads
          .filter((thread) => thread.projectId === projectId)
          .map(({ worktreePath }) => path.resolve(worktreePath)),
        ...tasks.flatMap((task) =>
          task.projectId === projectId
            ? [task.projectPath, ...task.repositories.map(({ worktreePath }) => worktreePath)]
            : [],
        ),
      ]);
    },
    Effect.orElseSucceed(() => []),
  );

  const projectInventory = Effect.fn("FeatureProjectRepositories.projectInventory")(function* (
    project: ProjectStore.ProjectRow,
  ) {
    const sources = path.isAbsolute(project.workspaceRoot) ? yield* repositorySources(project) : [];
    const candidates = yield* Effect.forEach(
      sources,
      (entry) =>
        resolveCheckout(entry.original).pipe(
          Effect.map((source) => ({
            entry,
            repository: Object.freeze({
              id: projectRepositoryId(project, source.root.path),
              name: entry.name,
              root: source.root.path,
            }),
          })),
          Effect.option,
        ),
      { concurrency: 4 },
    );
    const registered = candidates.flatMap(Option.toArray);

    const checkouts = Effect.fn("FeatureProjectRepositories.projectInventory.checkouts")(function* (
      worktreePaths: ReadonlyArray<string | null>,
    ) {
      const result = new Map<string | null, ReadonlyArray<RepositoryCheckout>>();
      if (registered.length === 0 || worktreePaths.length === 0) return result;
      const current = yield* Effect.forEach(
        registered,
        Effect.fnUntraced(
          function* ({ entry, repository }) {
            const source = yield* resolveCheckout(entry.original);
            return source.root.path === repository.root ? { entry, repository, source } : undefined;
          },
          Effect.orElseSucceed(() => undefined),
        ),
        { concurrency: 4 },
      );
      const live = current.filter((entry) => entry !== undefined);
      for (const worktreePath of new Set(worktreePaths)) {
        const context = yield* checkoutContext(project, worktreePath).pipe(Effect.option);
        if (Option.isNone(context)) continue;
        const targets = yield* Effect.forEach(
          live,
          Effect.fnUntraced(
            function* ({ entry, repository, source }) {
              const checkout = checkoutPath(entry, context.value);
              if (checkout === undefined) return undefined;
              const target = yield* resolveTarget(
                entry.original,
                source,
                checkout,
                context.value.taskRoot,
              );
              return Object.freeze({ repositoryId: repository.id, checkout: target.root.path });
            },
            Effect.orElseSucceed(() => undefined),
          ),
          { concurrency: 4 },
        );
        result.set(
          worktreePath,
          Object.freeze(
            uniqueBy(
              targets.filter((entry) => entry !== undefined),
              (entry) => entry.repositoryId,
            ),
          ),
        );
      }
      return result;
    });
    const repositories = uniqueBy(
      registered.map(({ repository }) => repository),
      (entry) => entry.id,
    );
    return { repositories: Object.freeze(repositories), checkouts };
  });

  return FeatureProjectRepositories.of({
    projectRepositories,
    projectFolder,
    ownFolders,
    readableFolders,
    projectWorktrees,
    threadRepositories,
    ownsThreadCheckout,
    refusedFolders,
    projectInventory,
  });
});

export const layer = Layer.effect(FeatureProjectRepositories, make).pipe(
  Layer.provide(CheckoutOwnership.layer),
);
