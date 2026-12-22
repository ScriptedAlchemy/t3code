// oxlint-disable-next-line effecttsgo/node-builtin-import -- Repository keys must use the same deterministic SHA-256 as previous bindings.
import * as NodeCrypto from "node:crypto";

import type { PluginOperationScope } from "@t3tools/contracts";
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
import * as PlatformError from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import { projectFolders } from "../workspace/WorkspaceFolders.ts";
import {
  asUnavailable,
  type Checkout,
  FeatureProjectRepositoryError,
  makeCheckoutOwnership,
} from "./checkoutOwnership.ts";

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
    readonly projectRepositories: (
      project: ProjectStore.ProjectRow,
      repositoryId?: string,
    ) => Effect.Effect<ReadonlyArray<Repository>>;
    readonly threadRepositories: (input: {
      readonly scope: PluginOperationScope;
      readonly repositoryId?: string;
      readonly threadCheckoutOnly: boolean;
    }) => Effect.Effect<ReadonlyArray<ThreadRepository>, FeatureProjectRepositoryError>;
    /** Whether a folder the project works in is gone, or has a repository Git cannot read. */
    readonly hasUnreadableRepository: (project: ProjectStore.ProjectRow) => Effect.Effect<boolean>;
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
/** Shared by every plugin's worktree reads, so they leave Git capacity for the user's own work. */
const WORKTREE_GIT_CONCURRENCY = 2;
const hash = (value: ReadonlyArray<string>) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const isMissing = (error: FeatureProjectRepositoryError) =>
  PlatformError.isPlatformError(error.cause) && error.cause.reason._tag === "NotFound";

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
    resolveOwnCheckout,
  } = yield* makeCheckoutOwnership;
  const worktreeGit = yield* Semaphore.make(WORKTREE_GIT_CONCURRENCY);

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
        candidates: parseLinkedWorktrees(result.stdout),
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
   * Decides which worktrees T3 records as another project's. One record is the innermost
   * registered project root or task folder containing it. The other is the threads that work in
   * it: archived ones keep their folder and count, deleted ones no longer use it and do not.
   * Folders are compared by identity because a path has many spellings.
   */
  const readOtherProjects = Effect.fn("FeatureProjectRepositories.readOtherProjects")(function* (
    project: ProjectStore.ProjectRow,
    worktrees: ReadonlyArray<string>,
  ) {
    const registered = yield* projects.list().pipe(Effect.mapError(asUnavailable));
    const tasks = yield* taskFolders.list.pipe(Effect.mapError(asUnavailable));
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

    const owners = new Map<string, Set<string>>();
    for (const { projectId, root } of [
      ...registered.map((entry) => ({ projectId: entry.projectId, root: entry.workspaceRoot })),
      ...tasks,
    ]) {
      const identity = reachable(root) ? yield* identify(root) : undefined;
      if (identity !== undefined) record(owners, identity, projectId);
    }

    const candidates = new Set<string | undefined>(
      yield* Effect.forEach(worktrees, identify, { concurrency: 8 }),
    );
    const users = new Map<string, Set<string>>();
    const known = new Set<string>(registered.map(({ projectId }) => projectId));
    yield* Effect.forEach(
      uniqueBy(
        threads.filter(
          ({ projectId, worktreePath }) => known.has(projectId) && reachable(worktreePath),
        ),
        ({ projectId, worktreePath }) => projectId + "\0" + worktreePath,
      ),
      Effect.fnUntraced(function* ({ projectId, worktreePath }) {
        const start = yield* canonical(worktreePath);
        if (Option.isNone(start)) return;
        // A thread may work in a folder below its checkout, but not across into another one.
        const checkout = yield* innermost(start.value, (identity, folder) =>
          identity !== undefined && candidates.has(identity)
            ? Effect.succeed(identity)
            : fs.exists(path.join(folder, ".git")).pipe(
                Effect.orElseSucceed(() => true),
                Effect.map((isCheckout) => (isCheckout ? "" : undefined)),
              ),
        );
        if (checkout) record(users, checkout, projectId);
      }),
      { concurrency: 8, discard: true },
    );

    return Effect.fnUntraced(function* (worktree: string) {
      const start = Option.getOrElse(yield* canonical(worktree), () => path.resolve(worktree));
      const owner = yield* innermost(start, (identity) =>
        Effect.succeed(identity === undefined ? undefined : owners.get(identity)),
      );
      const identity = yield* identify(start);
      const threadProjects = identity === undefined ? undefined : users.get(identity);
      return [owner, threadProjects].some(
        (recorded) => recorded !== undefined && !recorded.has(project.projectId),
      );
    });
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
    project: ProjectStore.ProjectRow,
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

  const projectRepositories = Effect.fn("FeatureProjectRepositories.projectRepositories")(
    function* (project: ProjectStore.ProjectRow, repositoryId?: string) {
      if (
        !path.isAbsolute(project.workspaceRoot) ||
        (repositoryId !== undefined && !repositoryIdPattern.test(repositoryId))
      ) {
        return [];
      }
      const sources = yield* repositorySources(project);
      const candidates = yield* Effect.forEach(
        sources,
        Effect.fnUntraced(
          function* ({ original, name }) {
            const key = projectRepositoryKey(project, original);
            if (repositoryId !== undefined && !repositoryId.startsWith(key)) return undefined;
            const source = yield* resolveOwnCheckout(original);
            const id = checkoutId(key, source, source);
            return repositoryId === undefined || repositoryId === id
              ? { id, name, root: source.root.path }
              : undefined;
          },
          Effect.orElseSucceed(() => undefined),
        ),
        { concurrency: 4 },
      );
      return uniqueBy(
        candidates.filter((entry) => entry !== undefined),
        (entry) => entry.root,
      );
    },
  );

  const hasUnreadableRepository = Effect.fn("FeatureProjectRepositories.hasUnreadableRepository")(
    function* (project: ProjectStore.ProjectRow) {
      const unreadable = yield* Effect.forEach(
        yield* repositorySources(project),
        ({ original }) =>
          worktreeGit.withPermit(resolveCheckout(original)).pipe(
            Effect.as(false),
            Effect.catch(() => shouldHaveRepository(original)),
          ),
        { concurrency: 4 },
      );
      return unreadable.includes(true);
    },
  );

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
      const registered = yield* Effect.forEach(
        yield* repositorySources(project),
        Effect.fnUntraced(function* ({ original }) {
          const key = projectRepositoryKey(project, original);
          if (worktreeId !== undefined && !worktreeId.startsWith(key)) return undefined;
          const source = yield* worktreeGit
            .withPermit(resolveOwnCheckout(original))
            .pipe(Effect.option);
          if (Option.isSome(source)) return { key, source: source.value };
          if (yield* shouldHaveRepository(original)) partial = true;
          return undefined;
        }),
        { concurrency: 4 },
      );
      const sources = registered.filter((entry) => entry !== undefined);
      const listed = yield* Effect.forEach(
        // Two registered checkouts of one repository share its worktrees.
        uniqueBy(sources, ({ source }) => source.common.identity),
        Effect.fnUntraced(function* ({ key, source }) {
          const linked = yield* present(listLinkedWorktrees(source));
          if (linked?.readable === false) partial = true;
          return (linked?.candidates ?? []).map((candidate) => ({ key, source, candidate }));
        }),
        { concurrency: 4 },
      );
      const candidates = listed.flat();
      const isOtherProjects =
        candidates.length === 0
          ? () => Effect.succeed(false)
          : yield* readOtherProjects(
              project,
              candidates.map(({ candidate }) => candidate.path),
            );
      const repositoryRoots = new Set(sources.map(({ source }) => source.root.identity));
      const resolved = yield* Effect.forEach(
        candidates,
        Effect.fnUntraced(function* ({ key, source, candidate }) {
          const worktreeKey = hash([key, source.common.path, candidate.path]);
          if (worktreeId !== undefined && !worktreeId.startsWith(key + "." + worktreeKey)) {
            return undefined;
          }
          // Decided before anything that could mark the listing partial and so hint at it.
          if (yield* isOtherProjects(candidate.path)) return undefined;
          // A pruned, unmounted or deleted checkout is absent, not unreadable.
          const target = yield* present(resolveLinkedWorktree(source, candidate.path), isMissing);
          if (target === undefined || repositoryRoots.has(target.root.identity)) return undefined;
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
          const target = yield* resolveTarget(entry.original, source, checkout, context.taskRoot);
          if (target !== source) yield* requireOwnRepository(target);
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
        Effect.orElseSucceed(() => undefined),
      ),
      { concurrency: 4 },
    );
    return uniqueBy(
      candidates.filter((entry) => entry !== undefined),
      (entry) => entry.root,
    );
  });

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
    hasUnreadableRepository,
    projectWorktrees,
    threadRepositories,
    projectInventory,
  });
});

export const layer = Layer.effect(FeatureProjectRepositories, make);
