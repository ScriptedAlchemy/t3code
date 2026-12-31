// oxlint-disable-next-line effecttsgo/node-builtin-import -- Repository keys must use the same deterministic SHA-256 as previous bindings.
import * as NodeCrypto from "node:crypto";

import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PluginOperationScope } from "@t3tools/contracts/plugins";
import { PROJECT_TRACKED_FOLDERS_MAX } from "@t3tools/contracts/project";
import type {
  FeatureCheckoutExclusionsQuery,
  FeatureCheckoutExclusionsPage,
} from "@t3tools/plugin-api/feature-project-workers";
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
import {
  discoverFolders,
  ignoredRepositories,
  projectFolders,
} from "../workspace/WorkspaceFolders.ts";
import * as CheckoutOwnership from "./checkoutOwnership.ts";
import {
  asUnavailable,
  type Checkout,
  FeatureProjectRepositoryError,
  isMissing,
} from "./checkoutOwnership.ts";
import {
  keepDecisions,
  keptDecisionsHold,
  noKeptDecisions,
  undecidedFolders,
} from "./keptCheckoutDecisions.ts";
import { makeProjectFolderListing, type FolderListing } from "./projectFolderListing.ts";

export { FeatureProjectRepositoryError };

interface Repository {
  readonly id: string;
  readonly name: string;
  readonly root: string;
  readonly checkoutUnavailable?: true;
}

interface ThreadRepository extends Repository {
  readonly sourceRoot?: string;
  readonly projectRepositoryId: string;
}

interface ProjectWorktree extends Repository {
  readonly sourceRoot?: string;
  readonly repositoryId: string;
  readonly branch: string | null;
  readonly branchUnknown?: true;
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

export interface ProjectInventory {
  readonly primaryMissing?: boolean;
  readonly verify: Effect.Effect<void, FeatureProjectRepositoryError>;
  readonly checkoutIds: ReadonlyArray<string>;
  readonly repositories: ReadonlyArray<Repository>;
  readonly checkouts: (
    worktreePaths: ReadonlyArray<string | null>,
  ) => Effect.Effect<
    ReadonlyMap<string | null, ReadonlyArray<RepositoryCheckout>>,
    FeatureProjectRepositoryError
  >;
}

export type WorkspaceAccess = (
  projectId: ProjectId,
  worktreePath: string | null,
) => Effect.Effect<
  {
    readonly verify: Effect.Effect<void, FeatureProjectRepositoryError>;
    readonly checkout: { readonly gitDirectory: string; readonly root: string } | undefined;
    /** The added repository this task checkout was made from. Absent for the project's own. */
    readonly sourceRoot?: string;
  },
  FeatureProjectRepositoryError
>;

export class FeatureProjectRepositories extends Context.Service<
  FeatureProjectRepositories,
  {
    readonly workspaceAccess: WorkspaceAccess;
    /** One invocation only. Verify every decision before delivering the worker's answer. */
    readonly checkoutExclusions: (
      projectId: ProjectId,
      activeRoot: string,
      sourceRoot: string,
    ) => {
      readonly read: (
        query: FeatureCheckoutExclusionsQuery,
      ) => Effect.Effect<FeatureCheckoutExclusionsPage, FeatureProjectRepositoryError>;
      readonly verify: Effect.Effect<void, FeatureProjectRepositoryError>;
    };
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
    /** Whether no Git repository contains this folder. Looks at names only and never starts Git. */
    readonly isPlainFolder: (
      folder: string,
    ) => Effect.Effect<boolean, FeatureProjectRepositoryError>;
    /** Names and sizes in a project folder that is not in a Git repository. */
    readonly projectFolder: (
      project: ProjectStore.ProjectRow,
    ) => Effect.Effect<ProjectFolder, FeatureProjectRepositoryError>;
    readonly threadRepositories: (input: {
      readonly scope: PluginOperationScope;
      readonly repositoryId?: string;
      readonly threadCheckoutOnly: boolean;
      readonly projectFolder?: boolean;
    }) => Effect.Effect<ReadonlyArray<ThreadRepository>, FeatureProjectRepositoryError>;
    /** False when the thread's folder sits in another project's task folder, or strays in one. */
    readonly ownsThreadCheckout: (
      project: Pick<ProjectStore.ProjectRow, "projectId" | "workspaceRoot">,
      worktreePath: string | null,
    ) => Effect.Effect<boolean>;
    /** Folders this project works in that plugins are refused until someone repairs them. */
    readonly refusedFolders: (projectId: ProjectId) => Effect.Effect<ReadonlyArray<string>>;
    /** A plain folder has no Git directory and can never resolve a remote. */
    readonly readableFolders: (
      project: ProjectStore.ProjectRow,
      primaryOnly?: boolean,
      withholdOthers?: boolean,
    ) => Effect.Effect<
      {
        readonly folders: ReadonlyMap<
          string,
          { readonly key: string; readonly gitDirectory: string | undefined }
        >;
        readonly complete: boolean;
      },
      FeatureProjectRepositoryError
    >;
    /** Linked worktrees of the project's repositories, or the one an id still selects. */
    readonly projectWorktrees: (
      project: ProjectStore.ProjectRow,
      worktreeId?: string,
    ) => Effect.Effect<ProjectWorktrees, FeatureProjectRepositoryError>;
    readonly projectInventory: (
      project: ProjectStore.ProjectRow,
      projectFolder?: boolean,
    ) => Effect.Effect<ProjectInventory, FeatureProjectRepositoryError>;
  }
>()("t3/plugins/FeatureProjectRepositories") {}

interface RepositorySource {
  readonly original: string;
  readonly name: string;
  readonly primary: boolean;
  readonly discovered?: boolean;
  readonly stale?: boolean;
}

const repositoryIdPattern = /^[a-f0-9]{64}\.[a-f0-9]{64}$/;
const worktreeIdPattern = /^[a-f0-9]{64}\.[a-f0-9]{64}\.[a-f0-9]{64}$/;
const gitObjectIdPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
/** One repository can hold hundreds of agent worktrees. */
const PROJECT_WORKTREE_LIMIT = 512;
const WORKTREE_READ_TIMEOUT = "20 seconds";
const FOLDER_READ_TIMEOUT = "15 seconds";
// Folders one question may ask about. A search asks for all that hold a match: rspack has 7,400.
const CHECKOUT_FOLDERS_MAX = 16_384;
/** Shared by every plugin's worktree reads, so they leave Git capacity for the user's own work. */
const WORKTREE_GIT_CONCURRENCY = 2;
const hash = (value: ReadonlyArray<string>) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

interface WorktreeCandidate {
  readonly path: string;
  readonly branch: string | null;
  readonly branchUnknown?: true;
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
    locateCheckout,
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
              "--git-dir",
              source.gitDirectory.path,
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
    folders: ReadonlyArray<string> = [],
    /** Folders that the caller has just read, by real path. The answers are about those. */
    observed: ReadonlyMap<string, string> = new Map(),
  ) {
    const registered = yield* projects.list().pipe(Effect.mapError(asUnavailable));
    // The records of a deleted project outlive it, and nobody could release what they claim.
    const known = new Set<string>(registered.map(({ projectId }) => projectId));
    const rootsOfTasks = yield* taskFolders.roots.pipe(Effect.mapError(asUnavailable));
    const threads =
      worktrees.length === 0
        ? []
        : yield* projections
            .getThreadWorktreePaths({ includeArchived: true })
            .pipe(Effect.mapError(asUnavailable));

    // On Windows, touching a network path signs in to its host, and agents can write thread paths.
    const reachable = (folder: string) =>
      path.isAbsolute(folder) &&
      (platform !== "win32" || !isNetworkPath(folder) || isNetworkPath(project.workspaceRoot));
    const canonical = (folder: string) => fs.realPath(folder).pipe(Effect.option);
    const identities = new Map<string, string | undefined>(observed);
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
    // Compare possible ancestors to the indexed spellings first. Only a matching directory
    // identity grants or withholds access. Avoid a filesystem walk per unrelated task.
    const spelling = (folder: string) =>
      platform === "darwin"
        ? folder
            .replace(/^\/System\/Volumes\/Data(?=\/)/, "")
            .normalize("NFD")
            .toLowerCase()
        : platform === "win32"
          ? folder.toLowerCase()
          : folder;
    const around = new Set<string>();
    const locations = new Map(observed.keys().map((folder) => [folder, folder]));
    const located = Effect.fnUntraced(function* (worktree: string) {
      const known = locations.get(worktree);
      if (known !== undefined) return known;
      const found = Option.getOrElse(yield* canonical(worktree), () => path.resolve(worktree));
      locations.set(worktree, found);
      return found;
    });
    const workspace = spelling(yield* located(project.workspaceRoot));
    const targets = [...folders, ...worktrees, project.workspaceRoot];
    yield* Effect.forEach(
      targets,
      Effect.fnUntraced(function* (target) {
        if (!reachable(target)) return;
        for (
          let dir = yield* located(target);
          !around.has(spelling(dir));
          dir = path.dirname(dir)
        ) {
          around.add(spelling(dir));
        }
      }),
      { concurrency: 8, discard: true },
    );
    const near = (root: string) => {
      const name = spelling(root);
      return around.has(name) || name.startsWith(workspace + path.sep);
    };
    const tasks = rootsOfTasks.filter(
      ({ projectId, root, realRoot }) => known.has(projectId) && (near(root) || near(realRoot)),
    );
    const owners = new Map<string, Set<string>>();
    // Tracking a folder someone else opened does not make it shared.
    const followers = new Map<string, Set<string>>();
    for (const [folders, claims] of [
      [[...roots, ...tasks], owners],
      [tracked, followers],
    ] as const) {
      yield* Effect.forEach(
        folders,
        Effect.fnUntraced(function* ({ projectId, root }) {
          if (!reachable(root)) return;
          const identity = yield* identify(root);
          // A missing checkout has no inode. Keep its stored claim for omission only.
          record(claims, identity ?? spelling(path.resolve(root)), projectId);
        }),
        { concurrency: 8, discard: true },
      );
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
    const worktreeRoots = new Set(
      worktrees.map((target) => spelling(locations.get(target) ?? target)),
    );
    const taskLocations = new Map(rootsOfTasks.map(({ root, realRoot }) => [root, realRoot]));
    yield* Effect.forEach(
      uniqueBy(
        threads.filter(
          ({ projectId, worktreePath }) =>
            candidates.size > 0 && known.has(projectId) && reachable(worktreePath),
        ),
        ({ projectId, worktreePath }) => projectId + "\0" + worktreePath,
      ),
      Effect.fnUntraced(function* ({ projectId, worktreePath }) {
        const stored = taskLocations.get(worktreePath);
        const start = stored ?? Option.getOrUndefined(yield* canonical(worktreePath));
        if (!start) return;
        let parent = start;
        while (!worktreeRoots.has(spelling(parent))) {
          const next = path.dirname(parent);
          if (parent === next) return;
          parent = next;
        }
        const worktree = yield* worktreeAround(yield* located(worktreePath));
        if (worktree) record(users, worktree, projectId);
      }),
      { concurrency: 8, discard: true },
    );

    const isOthers = (recorded: ReadonlySet<string> | undefined) =>
      recorded !== undefined && !recorded.has(project.projectId);
    const claims = (identity: string | undefined) =>
      identity === undefined ? undefined : (owners.get(identity) ?? followers.get(identity));
    // Git may reveal a store outside all the paths used to select nearby tasks.
    // Look up just its ancestors and confirm the recorded root still names each one.
    const tasksByLocation = Map.groupBy(rootsOfTasks, ({ realRoot }) => spelling(realRoot));
    /** Whether another project has the folder. */
    const contains = Effect.fnUntraced(function* (worktree: string, checkout?: string) {
      const start = yield* located(worktree);
      const owner = yield* innermost(
        start,
        Effect.fnUntraced(function* (identity, folder) {
          // Search can reach the explicitly added checkout even if another project opened it.
          // The innermost walk still stops at any separate claim below that root.
          if (identity && identity === checkout && followers.get(identity)?.has(project.projectId))
            return followers.get(identity);
          if (identity && !near(folder)) {
            for (const { projectId, root } of tasksByLocation.get(spelling(folder)) ?? []) {
              if (known.has(projectId) && reachable(root) && (yield* identify(root)) === identity)
                record(owners, identity, projectId);
            }
          }
          return claims(identity ?? spelling(folder));
        }),
      );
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
    const withheldCount = [...new Set([...owners.keys(), ...followers.keys()])].filter(
      startsAt,
    ).length;
    const nestedClaims = [...roots, ...tracked].flatMap(({ projectId, root }) =>
      projectId !== project.projectId &&
      reachable(root) &&
      spelling(root).startsWith(workspace + path.sep)
        ? [root]
        : [],
    );
    return { contains, usesWorktree, identityOf, startsAt, withheldCount, nestedClaims };
  });

  // Only the host can supply these roots. A linked checkout stands in for its source in the
  // project's configuration. A worker names children of that checkout, never the project itself.
  const checkoutExclusions: FeatureProjectRepositories["Service"]["checkoutExclusions"] = (
    projectId,
    activeRoot,
    sourceRoot,
  ) => {
    const observe = Effect.fn("FeatureProjectRepositories.observeExclusions")(function* (
      paths: ReadonlyArray<string>,
    ) {
      const row = yield* projects.get(projectId).pipe(Effect.mapError(asUnavailable));
      if (Option.isNone(row) || row.value.deletedAt !== null || row.value.archivedAt !== null)
        return yield* unavailable();
      const project = row.value;
      const [home, active, source, configured] = yield* Effect.all([
        directory(project.workspaceRoot),
        directory(activeRoot),
        directory(sourceRoot),
        ignoredRepositories(project.workspaceRoot).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.mapError(asUnavailable),
        ),
      ]);
      const physical = (folder: string) =>
        fs.realPath(folder).pipe(
          Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(folder)),
          Effect.mapError(asUnavailable),
        );
      const place = (folder: string) =>
        isWithinRoot(path, folder, source.path)
          ? path.resolve(active.path, path.relative(source.path, folder))
          : isWithinRoot(path, source.path, folder)
            ? active.path
            : folder;
      const spellings = Effect.fnUntraced(function* (entry: string) {
        const written = path.resolve(home.path, entry);
        // An absolute entry may use the project's registered alias.
        const original = path.resolve(project.workspaceRoot, entry);
        if (
          platform === "win32" &&
          isNetworkPath(original) &&
          !isNetworkPath(project.workspaceRoot)
        )
          return [];
        const mapped = place(written);
        return [mapped, yield* physical(mapped), place(yield* physical(original))];
      });
      const ignored = (yield* Effect.forEach(configured, spellings, { concurrency: 8 })).flat();
      const registered = new Set(
        (yield* Effect.forEach(
          project.trackedFolders.filter((entry) => !entry.discovered),
          (entry) => spellings(entry.path),
          { concurrency: 8 },
        )).flat(),
      );
      const candidates = yield* Effect.forEach(
        paths,
        Effect.fnUntraced(function* (name) {
          if (
            /[\\:\0]/.test(name) ||
            name.split("/").some((part) => !part || part === "." || part === "..")
          )
            return undefined;
          const written = path.resolve(active.path, name);
          const folder = yield* directory(written).pipe(Effect.option);
          if (
            Option.isNone(folder) ||
            folder.value.path === active.path ||
            !isWithinRoot(path, folder.value.path, active.path)
          )
            return undefined;
          return { written, ...folder.value };
        }),
        { concurrency: 8 },
      );
      const observed = new Map(
        candidates.flatMap((candidate) =>
          candidate ? [[candidate.path, candidate.identity] as const] : [],
        ),
      );
      const others = yield* readOtherProjects(
        project,
        [...observed.keys()],
        [active.path],
        observed,
      );
      const checkout = active.identity === source.identity ? active.identity : undefined;
      const decisions = yield* Effect.forEach(
        candidates,
        Effect.fnUntraced(function* (candidate) {
          if (!candidate) return "unknown" as const;
          if (yield* others.contains(candidate.path, checkout)) return "excluded" as const;
          if (registered.has(candidate.path)) return "included" as const;
          return ignored.some(
            (parent) =>
              isWithinRoot(path, candidate.written, parent) ||
              isWithinRoot(path, candidate.path, parent),
          )
            ? ("excluded" as const)
            : ("included" as const);
        }),
        { concurrency: 8 },
      );
      const key = hash([
        project.createdAt,
        home.identity,
        active.identity,
        source.identity,
        hash(configured),
        hash([...registered]),
        ...candidates.flatMap((candidate) =>
          candidate ? [candidate.identity, candidate.path] : [""],
        ),
        ...decisions,
      ]);
      return { key, decisions };
    });
    // One question asks about the same folders again and again. `verify` proves the kept answers.
    let kept = noKeptDecisions<"included" | "excluded" | "unknown">();
    return {
      read: Effect.fn("FeatureProjectRepositories.readExclusions")(function* ({ paths }) {
        const added = undecidedFolders(kept, paths);
        if (kept.decided.size + added.length > CHECKOUT_FOLDERS_MAX) return yield* unavailable();
        if (added.length > 0) kept = keepDecisions(kept, added, yield* observe(added));
        return { state: "ready" as const, decisions: paths.map((name) => kept.decided.get(name)!) };
      }),
      verify: Effect.suspend(() => {
        const checked = kept;
        return Effect.forEach(checked.batches, (batch) =>
          observe(batch.names).pipe(Effect.map((after) => after.key)),
        ).pipe(
          Effect.flatMap((again) =>
            keptDecisionsHold(checked, again) ? Effect.void : Effect.fail(unavailable()),
          ),
        );
      }),
    };
  };

  const repositorySources = Effect.fn("FeatureProjectRepositories.repositorySources")(function* (
    project: ProjectStore.ProjectRow,
    includeTracked = true,
    scoped = false,
  ) {
    const sources: RepositorySource[] = [
      { original: path.resolve(project.workspaceRoot), name: project.title, primary: true },
    ];
    if (includeTracked) {
      const tracked = yield* (
        scoped
          ? discoverFolders(project.workspaceRoot).pipe(
              Effect.map((found) => {
                const added = project.trackedFolders.filter((entry) => !entry.discovered);
                const chosen = new Set(added.map(({ path }) => path));
                return [...found.filter((entry) => !chosen.has(entry.path)), ...added];
              }),
            )
          : projectFolders(project)
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      for (const folder of tracked) {
        if (path.isAbsolute(folder.path)) {
          sources.push({
            original: path.resolve(folder.path),
            name: folder.name,
            primary: false,
            discovered: folder.discovered === true,
          });
        }
      }
      if (scoped) {
        // Disappearing from discovery is never an opt-in. A missing folder can explain
        // an incomplete answer, but an old record cannot authorize a new checkout.
        for (const folder of project.trackedFolders) {
          if (folder.discovered && isWithinRoot(path, folder.path, project.workspaceRoot)) {
            sources.push({
              original: path.resolve(folder.path),
              name: folder.name,
              primary: false,
              discovered: true,
              stale: true,
            });
          }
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
    let task = shared
      ? null
      : yield* taskFolders.findContaining(cwd).pipe(Effect.mapError(asUnavailable));
    if (task && task.projectId !== project.projectId) {
      const owner = yield* projects
        .get(task.projectId, { includeDeleted: true })
        .pipe(Effect.mapError(asUnavailable));
      if (Option.isSome(owner) && owner.value.deletedAt !== null) task = null;
    }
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

  // An observed folder can grant its checkout without granting the repository behind it.
  // In particular, opening a linked checkout cannot give away its owner's other branches.
  const decideProjectAccess = (
    projectFolder: boolean,
    project: ProjectStore.ProjectRow,
    observed: ReadonlyArray<{
      entry: RepositorySource;
      identity: string | undefined;
      foreign: boolean;
      foreignCommon: boolean;
      source: Checkout | undefined;
      enclosing: Checkout | undefined;
      missed: boolean;
      unproven: boolean;
    }>,
  ) => {
    const visible = observed
      .filter(
        ({ entry, foreign, foreignCommon }) =>
          !projectFolder || (!foreign && (entry.primary || !foreignCommon)),
      )
      .map((item) => ({
        ...item,
        restricted: projectFolder && item.foreignCommon,
        key: projectRepositoryKey(project, item.entry.original),
      }));
    const repositories = visible.flatMap(({ entry, key, source }) =>
      source ? [{ entry, key, source, id: checkoutId(key, source, source) }] : [],
    );
    const signature = JSON.stringify(
      visible.map(({ entry, identity, source, enclosing, restricted, missed, unproven }) => [
        entry.primary ? entry.original : entry,
        identity,
        source ? undefined : enclosing?.root,
        enclosing?.gitDirectory,
        enclosing?.common,
        restricted,
        missed,
        unproven,
      ]),
    );
    return { visible, repositories, signature };
  };

  // Git is needed once for an ordinary checkout. A fresh identity and configuration
  // check can confirm that proof. Follow Git files and includes through Git every time.
  const ordinaryCheckout = Effect.fnUntraced(
    function* (root: string) {
      const dotGit = path.join(root, ".git");
      const git = yield* directory(dotGit);
      if (git.path !== dotGit) return undefined;
      for (const file of ["commondir", "config.worktree"]) {
        if (
          yield* fs.lstat(path.join(dotGit, file)).pipe(
            Effect.as(true),
            Effect.catch((error) => Effect.succeed(error.reason._tag !== "NotFound")),
          )
        )
          return undefined;
      }
      const files: string[] = [];
      for (const name of ["refs", "objects"]) {
        if ((yield* fs.lstat(path.join(dotGit, name))).type !== "Directory") return undefined;
      }
      for (const name of ["config", "HEAD"]) {
        const file = path.join(dotGit, name);
        const stat = yield* fs.lstat(file);
        if (stat.type !== "File" || stat.size > 65536n) return undefined;
        const content = yield* fs.readFileString(file);
        if (name === "config" && /include|worktreeconfig/i.test(content)) return undefined;
        files.push(content);
      }
      return { git, digest: hash(files) };
    },
    Effect.orElseSucceed(() => undefined),
  );

  // Git walks up from an untracked folder too. Only entries in the enclosing
  // checkout's index can give the main folder that repository's remote.
  const tracksFolder = Effect.fn("FeatureProjectRepositories.tracksFolder")(function* (
    checkout: Checkout,
    folder: string,
  ) {
    const relative = path.relative(checkout.root.path, folder);
    if (!relative || !isWithinRoot(path, folder, checkout.root.path)) return false;
    const result = yield* git
      .run({
        operation: "FeatureProjectRepositories.tracksFolder",
        command: "git",
        cwd: checkout.root.path,
        spawnCwd,
        env: gitEnv,
        args: [
          "--no-optional-locks",
          ...VcsProcess.WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
          "--literal-pathspecs",
          "--git-dir",
          checkout.gitDirectory.path,
          "--work-tree",
          checkout.root.path,
          "ls-files",
          "--cached",
          "-z",
          "--",
          relative.split(path.sep).join("/") + "/",
        ],
        timeoutMs: 5_000,
        maxOutputBytes: 16384,
        outputMode: "truncate",
      })
      .pipe(Effect.mapError(asUnavailable));
    return result.stdout.length > 0;
  });

  type Proof = { checkout: Checkout; digest: string };
  const projectAccess = Effect.fn("FeatureProjectRepositories.projectAccess")(function* (
    project: ProjectStore.ProjectRow,
    projectFolder: boolean,
    options: {
      readonly primaryOnly?: boolean;
      readonly workspaces?: ReadonlySet<string>;
      readonly enclosing?: boolean;
      readonly select?: string;
      readonly worktrees?: boolean;
      readonly remotes?: boolean;
      readonly query?: boolean;
      readonly inside?: string;
    } = {},
    previous?: ReadonlyMap<string, Proof>,
  ) {
    if (!path.isAbsolute(project.workspaceRoot) || project.deletedAt !== null)
      return yield* unavailable();
    const sources: RepositorySource[] = options.workspaces
      ? Array.from(options.workspaces, (original) => {
          const primary = original === path.resolve(project.workspaceRoot);
          const added = project.trackedFolders.some(
            (folder) => !folder.discovered && path.resolve(folder.path) === original,
          );
          return { original, name: "", primary, discovered: !primary && !added };
        })
      : yield* repositorySources(project, !options.primaryOnly, projectFolder);
    const others = projectFolder
      ? yield* readOtherProjects(
          project,
          [],
          sources.map(({ original }) => original),
        )
      : undefined;
    // Discovery excludes Git files (links, separate stores and submodules). Their owners
    // can still supply the source of a worktree this project uses, never a repository grant.
    if (options.worktrees && others) {
      const listed = new Set(sources.map(({ original }) => original));
      for (const original of new Set(others.nestedClaims)) {
        if (listed.has(original)) continue;
        const stat = yield* fs.lstat(path.join(original, ".git")).pipe(Effect.option);
        if (
          Option.isSome(stat) &&
          (stat.value.type === "File" || stat.value.type === "SymbolicLink")
        )
          sources.push({ original, name: "", primary: false, discovered: true, stale: true });
      }
    }
    // Decide every candidate before starting Git. A hidden repository must never occupy a Git
    // permit, set an error flag, or displace a visible discovery from the bounded list.
    const candidates = yield* Effect.forEach(
      sources,
      Effect.fnUntraced(function* (entry) {
        const identity = others
          ? yield* others.identityOf(entry.original)
          : yield* directory(entry.original).pipe(
              Effect.map((d) => d.identity),
              Effect.orElseSucceed(() => undefined),
            );
        const foreign = !!(entry.discovered && others && (yield* others.contains(entry.original)));
        return { entry, identity, foreign };
      }),
      { concurrency: 8 },
    );
    let remaining =
      PROJECT_TRACKED_FOLDERS_MAX -
      project.trackedFolders.filter((folder) => !folder.discovered).length;
    const selected = candidates
      .filter(({ entry, identity, foreign }) =>
        entry.stale
          ? foreign
            ? options.worktrees
            : !identity
          : options.workspaces !== undefined || !entry.discovered || foreign || remaining-- > 0,
      )
      .filter(
        ({ entry }) =>
          !options.select ||
          options.select.startsWith(projectRepositoryKey(project, entry.original)),
      );
    const proofs = new Map<string, Proof>();
    const observed = yield* Effect.forEach(
      selected,
      Effect.fnUntraced(function* (item) {
        const { entry, identity, foreign } = item;
        const empty = {
          ...item,
          source: undefined,
          enclosing: undefined,
          missed: false,
          unproven: false,
          foreignCommon: false,
        };
        if (foreign) return empty;
        if (entry.stale) return { ...empty, missed: true };
        const original = entry.original;
        const root = yield* directory(original).pipe(Effect.option);
        if (Option.isNone(root)) return { ...empty, missed: true };
        if (root.value.identity !== identity) return yield* unavailable();
        if (options.inside && !isWithinRoot(path, root.value.path, options.inside)) return empty;
        const enclosing = options.enclosing
          ? yield* plainFolder.enclosingRepository(root.value.path)
          : (yield* shouldHaveRepository(original))
            ? root.value.path
            : undefined;
        if (enclosing === undefined) return empty;
        const own = enclosing === root.value.path;
        const prior = own ? previous?.get(enclosing) : undefined;
        const stamp =
          own && projectFolder && (!options.enclosing || options.workspaces)
            ? yield* ordinaryCheckout(enclosing)
            : undefined;
        if (
          prior &&
          (!stamp ||
            prior.checkout.root.identity !== identity ||
            prior.checkout.common.identity !== stamp.git.identity ||
            prior.digest !== stamp.digest)
        )
          return yield* unavailable();
        // Legacy lists describe what Git sees. Selecting an id, looking up a remote
        // or opting into projectFolder requires the stronger, reciprocal check.
        const resolve =
          projectFolder || options.remotes || options.select || options.query
            ? resolveOwnCheckout
            : resolveCheckout;
        const proof = yield* Effect.result(
          prior ? Effect.succeed(prior.checkout) : resolve(enclosing),
        );
        if (proof._tag === "Failure")
          return { ...empty, missed: true, unproven: proof.failure.reason === "unproven-checkout" };
        const source = proof.success;
        if (own && source.root.identity !== identity) return yield* unavailable();
        if (options.remotes && !own && !(yield* tracksFolder(source, root.value.path)))
          return empty;
        const linked = source.common.identity !== source.gitDirectory.identity;
        if (stamp && !linked && stamp.git.identity === source.common.identity)
          proofs.set(enclosing, { checkout: source, digest: stamp.digest });
        // Opening a linked project grants that checkout. A thread path alone cannot
        // grant another project's Git store, even with a valid link back to the path.
        const foreignCommon = !!(
          others &&
          ((entry.primary && linked) || (options.workspaces && entry.discovered)) &&
          (yield* others.contains(source.common.path))
        );
        return { ...empty, source: own ? source : undefined, enclosing: source, foreignCommon };
      }),
      { concurrency: 4 },
    );
    return {
      ...decideProjectAccess(projectFolder, project, observed),
      proofs,
      hidden: observed.filter((entry) => entry.foreign),
      startsAt: (identity: string) => others?.startsAt(identity) ?? false,
      withheldCount: others?.withheldCount ?? 0,
    };
  });
  type ProjectAccess = Effect.Success<ReturnType<typeof projectAccess>>;
  const unavailable = () => new FeatureProjectRepositoryError({ reason: "unavailable" });

  const verifyAccess = Effect.fn("FeatureProjectRepositories.verifyAccess")(function* (
    project: ProjectStore.ProjectRow,
    before: ProjectAccess,
    options?: Parameters<typeof projectAccess>[2],
    includeArchived = false,
  ) {
    const latest = yield* projects.get(project.projectId).pipe(Effect.mapError(asUnavailable));
    if (
      Option.isNone(latest) ||
      latest.value.createdAt !== project.createdAt ||
      latest.value.workspaceRoot !== project.workspaceRoot ||
      (!includeArchived && latest.value.archivedAt !== project.archivedAt)
    )
      return yield* unavailable();
    const now = yield* projectAccess(latest.value, true, options, before.proofs);
    if (now.signature !== before.signature) return yield* unavailable();
    return now;
  });

  // This id belongs to the folder and never selects a checkout, even after repair.
  const unavailablePrimary = (access: ProjectAccess) => {
    const primary = access.visible.find(({ entry }) => entry.primary);
    if (!primary?.missed || !primary.identity) return undefined;
    return Object.freeze({
      id: primary.key + "." + hash(["unavailable", primary.identity]),
      name: primary.entry.name,
      root: primary.entry.original,
      checkoutUnavailable: true as const,
    });
  };
  const listedRepositories = (access: ProjectAccess, repositoryId?: string, scoped = false) => {
    const entries = uniqueBy(
      access.repositories.flatMap(({ id, entry, source }) =>
        repositoryId === undefined || id === repositoryId
          ? [{ id, name: entry.name, root: source.root.path }]
          : [],
      ),
      (entry) => entry.root,
    );
    const primary = scoped && !repositoryId && unavailablePrimary(access);
    if (primary) entries.unshift(primary);
    return !repositoryId && access.visible.some(({ missed }) => missed)
      ? Object.assign(entries, { incomplete: true })
      : entries;
  };

  const projectRepositories = Effect.fn("FeatureProjectRepositories.projectRepositories")(
    function* (project: ProjectStore.ProjectRow, repositoryId?: string, projectFolder = false) {
      if (
        !path.isAbsolute(project.workspaceRoot) ||
        (repositoryId !== undefined && !repositoryIdPattern.test(repositoryId))
      )
        return [];
      const options = repositoryId === undefined ? {} : { select: repositoryId };
      const access = yield* projectAccess(project, projectFolder, options);
      if (projectFolder) yield* verifyAccess(project, access, options);
      if (repositoryId && access.visible.some(({ unproven }) => unproven))
        return yield* new FeatureProjectRepositoryError({ reason: "unproven-checkout" });
      return listedRepositories(access, repositoryId, projectFolder);
    },
  );

  const projectFolder: FeatureProjectRepositories["Service"]["projectFolder"] = Effect.fn(
    "FeatureProjectRepositories.projectFolder",
  )(
    function* (project) {
      const root = yield* plainFolder.capture(project.workspaceRoot);
      const options = { inside: root.path };
      const decision = yield* projectAccess(project, true, options);
      const visible = new Map(listedRepositories(decision).map(({ id, root }) => [root, id]));
      const met = new Map<string, boolean>();
      const listing = yield* plainFolder.list(
        root,
        (folder) => {
          const theirs = decision.startsAt(folder.identity);
          met.set(folder.identity, theirs);
          return theirs && !visible.has(folder.path);
        },
        decision.withheldCount,
      );
      yield* plainFolder.verify(project.workspaceRoot, root);
      const now = yield* verifyAccess(project, decision, options);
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
    Effect.timeoutOrElse({
      duration: FOLDER_READ_TIMEOUT,
      orElse: () => Effect.fail(new FeatureProjectRepositoryError({ reason: "unavailable" })),
    }),
  );

  const isPlainFolder = Effect.fn("FeatureProjectRepositories.isPlainFolder")(function* (
    folder: string,
  ) {
    const { path: root } = yield* directory(folder);
    return (yield* plainFolder.enclosingRepository(root)) === undefined;
  });

  const readableFolders = Effect.fn("FeatureProjectRepositories.readableFolders")(function* (
    project: ProjectStore.ProjectRow,
    primaryOnly = false,
    withholdOthers = true,
  ) {
    const { visible } = yield* projectAccess(project, withholdOthers, {
      primaryOnly,
      enclosing: true,
      remotes: true,
    });
    const folders = new Map<string, { key: string; gitDirectory: string | undefined }>();
    let complete = true;
    for (const { entry, identity, enclosing, missed } of visible) {
      if (missed || !identity) {
        complete = false;
        continue;
      }
      folders.set(entry.original, {
        key: enclosing ? checkoutId(identity, enclosing, enclosing) : identity,
        gitDirectory: enclosing?.gitDirectory.path,
      });
    }
    return { folders, complete };
  });

  const usedWorktrees = Effect.fn("FeatureProjectRepositories.usedWorktrees")(function* (
    project: ProjectStore.ProjectRow,
    access: ProjectAccess,
  ) {
    const restricted = access.visible.flatMap(({ key, source, restricted }) =>
      source && restricted ? [{ key, source }] : [],
    );
    const empty = { rows: [], partial: false };
    if (!restricted.length && !access.hidden.length) return empty;
    const tasks = yield* taskFolders
      .forProject(project.projectId)
      .pipe(Effect.mapError(asUnavailable));
    const threads = yield* projections
      .getThreadWorktreePaths({ includeArchived: true, projectId: project.projectId })
      .pipe(Effect.mapError(asUnavailable));
    const nested = yield* plainFolder.taskCheckouts(
      tasks.flatMap(({ root }) =>
        path.isAbsolute(root) &&
        (platform !== "win32" || !isNetworkPath(root) || isNetworkPath(project.workspaceRoot))
          ? [root]
          : [],
      ),
    );
    const paths = new Set([
      ...nested.linked,
      ...tasks.flatMap((task) => [
        task.projectPath,
        ...task.repositories.map(({ worktreePath }) => worktreePath),
      ]),
      ...threads.map(({ worktreePath }) => worktreePath),
    ]);
    let partial = nested.partial;
    if (!paths.size) return { rows: [], partial };
    const hidden = yield* Effect.forEach(
      access.hidden,
      Effect.fnUntraced(
        function* ({ entry, identity }) {
          const source = yield* locateCheckout(entry.original);
          if (source.root.identity !== identity) return undefined;
          return { key: projectRepositoryKey(project, entry.original), source };
        },
        Effect.orElseSucceed(() => undefined),
      ),
      { concurrency: 8 },
    );
    const sources = [...restricted, ...hidden.filter((item) => item !== undefined)];
    const owners = yield* readOtherProjects(project, [], [...paths]);
    const used = yield* Effect.forEach(
      paths,
      Effect.fnUntraced(
        function* (target) {
          if (
            !path.isAbsolute(target) ||
            (platform === "win32" && isNetworkPath(target) && !isNetworkPath(project.workspaceRoot))
          )
            return undefined;
          const root = yield* plainFolder.enclosingRepository((yield* directory(target)).path);
          if (!root || (yield* fs.lstat(path.join(root, ".git"))).type !== "File") return undefined;
          if (yield* owners.contains(root)) return undefined;
          const decided = yield* owners.identityOf(root);
          const located = yield* locateCheckout(root);
          if (
            located.root.identity !== decided ||
            located.common.identity === located.gitDirectory.identity
          )
            return undefined;
          const match = sources.find(
            ({ source }) => source.common.identity === located.common.identity,
          );
          if (!match || !(yield* resolveLinkedWorktree(match.source, root))) return undefined;
          const checkout = yield* resolveOwnCheckout(root);
          if (
            checkout.root.identity !== decided ||
            checkout.gitDirectory.identity !== located.gitDirectory.identity ||
            checkout.common.identity !== match.source.common.identity
          )
            return undefined;
          // A matched thread needs only the source's identity. Its own worktree
          // has already named the store and been named back by it.
          yield* requireOwnRepository(match.source, "identity");
          const read = (args: ReadonlyArray<string>) =>
            git
              .run({
                operation: "FeatureProjectRepositories.usedWorktree",
                command: "git",
                cwd: root,
                spawnCwd,
                env: gitEnv,
                args: [
                  "--no-optional-locks",
                  ...VcsProcess.WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
                  "--git-dir",
                  checkout.gitDirectory.path,
                  ...args,
                ],
                timeoutMs: 500,
                maxOutputBytes: 16384,
                outputMode: "error",
              })
              .pipe(
                Effect.map(({ stdout }) => stdout.trim()),
                Effect.catch((error) =>
                  Effect.sync(() => {
                    // symbolic-ref -q and rev-parse -q use exit 1 for detached or unborn HEAD.
                    if (error._tag === "VcsProcessExitError" && error.exitCode === 1) return null;
                    partial = true;
                    return undefined;
                  }),
                ),
              );
          const branch = yield* read(["symbolic-ref", "--quiet", "--short", "HEAD"]);
          const head = yield* read(["rev-parse", "--verify", "--quiet", "HEAD"]);
          return {
            ...match,
            restricted: true,
            candidates: [
              {
                path: root,
                branch: branch ?? null,
                ...(branch === undefined && { branchUnknown: true as const }),
                head: head && gitObjectIdPattern.test(head) ? head : null,
              } satisfies WorktreeCandidate,
            ],
          };
        },
        Effect.timeout("750 millis"),
        Effect.catch((error) =>
          Effect.sync(() => {
            if (error._tag === "TimeoutError") partial = true;
            return undefined;
          }),
        ),
      ),
      { concurrency: 2 },
    );
    return { rows: used.filter((row) => row !== undefined), partial };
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
      const options = { worktrees: true, ...(worktreeId && { select: worktreeId }) };
      const access = yield* projectAccess(project, true, options);
      partial = access.visible.some(({ missed }) => missed);
      const sources = access.visible.flatMap(({ source, key, restricted }) =>
        source ? [{ source, key, restricted }] : [],
      );
      const full = uniqueBy(
        sources.filter(({ restricted }) => !restricted),
        ({ source }) => source.common.identity,
      );
      const repositories = yield* Effect.forEach(
        full,
        Effect.fnUntraced(function* ({ key, source }) {
          const linked = yield* listLinkedWorktrees(source).pipe(
            Effect.orElseSucceed(() => ({ candidates: [], readable: false })),
          );
          if (!linked.readable) partial = true;
          return { key, source, candidates: linked.candidates, restricted: false };
        }),
        { concurrency: 4 },
      );
      // Start from the project's own checkouts. Never enumerate an unrelated repository,
      // even when its main checkout happens to be inside this project's folder.
      const limited = yield* usedWorktrees(project, access);
      if (limited.partial) partial = true;
      const all = [
        ...repositories,
        ...limited.rows.filter(
          ({ source }) =>
            !full.some((entry) => entry.source.common.identity === source.common.identity),
        ),
      ];
      const decide = Effect.gen(function* () {
        const candidates = all.flatMap((entry) => entry.candidates);
        const others = yield* readOtherProjects(
          project,
          candidates.map((candidate) => candidate.path),
        );
        const rows = yield* Effect.forEach(
          all,
          Effect.fnUntraced(function* ({ candidates, key, source, restricted }) {
            return yield* Effect.forEach(
              candidates,
              Effect.fnUntraced(function* (candidate) {
                if (yield* others.contains(candidate.path)) return undefined;
                if (restricted && !(yield* others.usesWorktree(candidate.path))) return undefined;
                return {
                  key,
                  source,
                  candidate,
                  restricted,
                  folder: yield* others.identityOf(candidate.path),
                };
              }),
              { concurrency: 8 },
            );
          }),
        );
        return rows.flat().filter((row) => row !== undefined);
      });
      const visible = yield* decide;

      const repositoryRoots = new Set(sources.map(({ source }) => source.root.identity));
      const resolved = yield* Effect.forEach(
        visible,
        Effect.fnUntraced(function* ({ key, source, candidate, folder, restricted }) {
          const worktreeKey = hash([key, source.common.path, candidate.path]);
          if (worktreeId !== undefined && !worktreeId.startsWith(key + "." + worktreeKey)) {
            return undefined;
          }
          // A pruned, unmounted or deleted checkout is absent, not unreadable.
          const linked = resolveLinkedWorktree(source, candidate.path);
          const target = yield* restricted
            ? linked.pipe(Effect.orElseSucceed(() => undefined))
            : present(linked, isMissing);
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
          const verify = resolveLinkedWorktree(source, candidate.path).pipe(
            Effect.flatMap((latest) =>
              latest && key + "." + checkoutId(worktreeKey, source, latest) === id
                ? Effect.void
                : Effect.fail(unavailable()),
            ),
          );
          return {
            verify,
            id,
            repositoryId: restricted ? hash([id]) : checkoutId(key, source, source),
            name: path.basename(target.root.path),
            branch: candidate.branch,
            ...(candidate.branchUnknown && { branchUnknown: true as const }),
            head: candidate.head,
            root: target.root.path,
            ...(worktreeId && { sourceRoot: source.root.path }),
          };
        }),
        { concurrency: 8 },
      );
      const worktrees = uniqueBy(
        resolved.filter((entry) => entry !== undefined),
        (entry) => entry.root,
      );
      yield* verifyAccess(project, access, options);
      const now = yield* decide;
      const decision = (rows: typeof now) =>
        JSON.stringify(rows.map(({ key, candidate, folder }) => [key, candidate.path, folder]));
      if (decision(now) !== decision(visible)) return yield* unavailable();
      const page = worktrees.slice(0, PROJECT_WORKTREE_LIMIT);
      yield* Effect.forEach(page, ({ verify }) => verify, { concurrency: 8, discard: true });
      return {
        worktrees: page.map(({ verify: _verify, ...row }) => row),
        truncated: worktrees.length > PROJECT_WORKTREE_LIMIT,
        partial,
      };
    },
    Effect.timeoutOrElse({
      duration: WORKTREE_READ_TIMEOUT,
      orElse: () => Effect.fail(new FeatureProjectRepositoryError({ reason: "unavailable" })),
    }),
  );

  const workspaceKey = (
    project: ProjectStore.ProjectRow,
    canonical: string | undefined,
    tasks: ReadonlyArray<string | null | undefined>,
    access: ProjectAccess,
    result: ReadonlyMap<string | null, ReadonlyArray<RepositoryCheckout>>,
  ) =>
    JSON.stringify([
      project.createdAt,
      project.workspaceRoot,
      canonical,
      tasks,
      access.signature,
      Array.from(result),
    ]);

  // The host supplies these paths from thread and task records. A page shares one
  // ownership decision for its paths and the source repositories they actually use.
  const observeWorkspaces = Effect.fn("FeatureProjectRepositories.observeWorkspaces")(function* (
    projectId: ProjectId,
    paths: ReadonlySet<string | null>,
    registered: ProjectAccess["repositories"] = [],
    previous?: ReadonlyMap<string, Proof>,
  ) {
    const row = yield* projects.get(projectId).pipe(Effect.mapError(asUnavailable));
    if (Option.isNone(row) || row.value.deletedAt !== null) return yield* unavailable();
    const project = row.value;
    const workspaces = new Set<string>();
    const contexts = yield* Effect.forEach(
      paths,
      Effect.fnUntraced(function* (worktreePath) {
        const context = yield* checkoutContext(project, worktreePath).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (!context || context.foreign) return undefined;
        workspaces.add(context.cwd);
        const bindings = registered.flatMap(({ entry, source }) => {
          const target = checkoutPath(entry, context);
          if (!target || !path.isAbsolute(target)) return [];
          workspaces.add(entry.original);
          workspaces.add(target);
          return [{ original: entry.original, source, target }];
        });
        return { worktreePath, context, bindings };
      }),
    );
    const access = yield* projectAccess(project, true, { enclosing: true, workspaces }, previous);
    const visible = new Map(access.visible.map((item) => [item.entry.original, item]));
    const base = yield* fs
      .realPath(project.workspaceRoot)
      .pipe(Effect.orElseSucceed(() => undefined));
    const result = new Map<string | null, ReadonlyArray<RepositoryCheckout>>();
    for (const item of contexts) {
      if (!item) continue;
      const { worktreePath, context, bindings } = item;
      const own = visible.get(context.cwd);
      if (!own || own.missed) continue;
      const checkout = own.enclosing;
      if (
        own.entry.discovered &&
        !context.task &&
        (!checkout || checkout.common.identity === checkout.gitDirectory.identity)
      ) {
        const root = yield* directory(context.cwd).pipe(Effect.orElseSucceed(() => undefined));
        if (
          !base ||
          !root ||
          root.identity !== own.identity ||
          !isWithinRoot(path, root.path, base)
        )
          continue;
      }
      const targets = bindings.flatMap(({ original, source, target }) => {
        const current = visible.get(original)?.source;
        const resolved = visible.get(target)?.source;
        if (
          !current ||
          !resolved ||
          current.root.identity !== source.root.identity ||
          current.gitDirectory.identity !== source.gitDirectory.identity ||
          current.common.identity !== source.common.identity ||
          resolved.common.identity !== source.common.identity ||
          (context.taskRoot && !isWithinRoot(path, resolved.root.path, context.taskRoot))
        )
          return [];
        return [
          Object.freeze({
            repositoryId: projectRepositoryId(project, source.root.path),
            checkout: resolved.root.path,
          }),
        ];
      });
      result.set(worktreePath, Object.freeze(uniqueBy(targets, (target) => target.repositoryId)));
    }
    const key = workspaceKey(
      project,
      base,
      contexts.map((item) => item?.context.taskRoot),
      access,
      result,
    );
    return { key, result, visible, contexts, proofs: access.proofs };
  });

  const workspaceAccess = Effect.fn("FeatureProjectRepositories.workspaceAccess")(function* (
    projectId: ProjectId,
    worktreePath: string | null,
  ) {
    const paths = new Set([worktreePath]);
    const before = yield* observeWorkspaces(projectId, paths);
    const item = before.visible.values().next().value;
    if (item?.unproven)
      return yield* new FeatureProjectRepositoryError({ reason: "unproven-checkout" });
    if (!before.result.has(worktreePath)) return yield* unavailable();
    const checkout = item?.enclosing;
    const context = before.contexts[0]?.context;
    const added = context?.task?.repositories.find(
      (entry) => path.resolve(entry.worktreePath) === context.cwd,
    );
    return {
      ...(added && { sourceRoot: added.repositoryPath }),
      verify: observeWorkspaces(projectId, paths, [], before.proofs).pipe(
        Effect.flatMap((after) =>
          after.key === before.key ? Effect.void : Effect.fail(unavailable()),
        ),
      ),
      checkout: checkout && { gitDirectory: checkout.gitDirectory.path, root: checkout.root.path },
    };
  });

  const threadRepositories: FeatureProjectRepositories["Service"]["threadRepositories"] = Effect.fn(
    "FeatureProjectRepositories.threadRepositories",
  )(function* ({ scope, repositoryId, threadCheckoutOnly, projectFolder = false }) {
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
    const options = {
      query: repositoryId !== undefined,
      primaryOnly: context.task === null && (!context.shared || threadCheckoutOnly),
    };
    const access = yield* projectAccess(project.value, projectFolder, options);
    const grant =
      projectFolder && thread.worktreePath !== null
        ? yield* workspaceAccess(scope.projectId, thread.worktreePath)
        : undefined;
    const candidates = yield* Effect.forEach(
      access.visible,
      Effect.fnUntraced(
        function* ({ entry, source, unproven }) {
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
          if (!source) {
            if (unproven && repositoryId)
              return yield* new FeatureProjectRepositoryError({ reason: "unproven-checkout" });
            return undefined;
          }
          const target =
            checkout === entry.original || (!projectFolder && repositoryId === undefined)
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
                ...(repositoryId && { sourceRoot: source.root.path }),
              }
            : undefined;
        },
        skipUnless(repositoryId !== undefined),
      ),
      { concurrency: 4 },
    );
    if (projectFolder) {
      yield* verifyAccess(project.value, access, options);
      if (grant) yield* grant.verify;
      const latest = yield* projections
        .getThreadShell(scope.threadId)
        .pipe(Effect.mapError(asUnavailable));
      if (
        !latest ||
        latest.projectId !== scope.projectId ||
        latest.deletedAt !== null ||
        latest.archivedAt !== null ||
        latest.worktreePath !== thread.worktreePath ||
        DateTime.formatIso(latest.createdAt) !== DateTime.formatIso(thread.createdAt)
      )
        return yield* unavailable();
    }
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
    projectFolder = false,
  ) {
    const options = { enclosing: projectFolder };
    const access = yield* projectAccess(project, projectFolder, options);
    // Retry a failed observation. A completed refusal keeps its marked folder,
    // and a missing mount still has thread history.
    if (
      projectFolder &&
      access.visible.some(
        ({ entry, missed, unproven, identity }) =>
          entry.primary && missed && !unproven && identity !== undefined,
      )
    )
      return yield* unavailable();
    const registered = access.repositories.map(({ entry, source }) => ({
      entry,
      source,
      repository: Object.freeze({
        id: projectRepositoryId(project, source.root.path),
        name: entry.name,
        root: source.root.path,
      }),
    }));
    const verify = projectFolder
      ? verifyAccess(project, access, options, true).pipe(Effect.asVoid)
      : Effect.void;
    const checkouts = Effect.fn("FeatureProjectRepositories.projectInventory.checkouts")(function* (
      worktreePaths: ReadonlyArray<string | null>,
    ) {
      const result = new Map<string | null, ReadonlyArray<RepositoryCheckout>>();
      if (worktreePaths.length === 0) return result;
      if (projectFolder) {
        const paths = new Set(worktreePaths);
        const observe = (previous?: ReadonlyMap<string, Proof>) =>
          observeWorkspaces(project.projectId, paths, access.repositories, previous);
        const before = yield* observe();
        if ((yield* observe(before.proofs)).key !== before.key) return yield* unavailable();
        return before.result;
      }
      if (registered.length === 0) return result;
      const live = (yield* Effect.forEach(
        registered,
        ({ entry, repository }) =>
          resolveCheckout(entry.original).pipe(
            Effect.map((source) =>
              source.root.path === repository.root ? { entry, repository, source } : undefined,
            ),
            Effect.orElseSucceed(() => undefined),
          ),
        { concurrency: 4 },
      )).filter((row) => row !== undefined);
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
    const primary = projectFolder && unavailablePrimary(access);
    if (primary) repositories.unshift(primary);
    yield* verify;
    return {
      repositories: Object.freeze(repositories),
      checkouts,
      verify,
      primaryMissing:
        projectFolder &&
        access.visible.some(
          ({ entry, missed, identity }) => entry.primary && missed && identity === undefined,
        ),
      checkoutIds: access.repositories.map(({ id }) => id),
    };
  });

  return FeatureProjectRepositories.of({
    projectRepositories,
    workspaceAccess,
    checkoutExclusions,
    isPlainFolder,
    projectFolder,
    readableFolders,
    projectWorktrees,
    threadRepositories,
    ownsThreadCheckout,
    refusedFolders,
    projectInventory,
  });
});

export const layerFromOwnership = Layer.effect(FeatureProjectRepositories, make);
export const layer = layerFromOwnership.pipe(Layer.provide(CheckoutOwnership.layer));
