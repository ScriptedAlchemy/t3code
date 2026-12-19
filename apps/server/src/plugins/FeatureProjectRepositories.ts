// oxlint-disable-next-line effecttsgo/node-builtin-import -- Repository keys must use the same deterministic SHA-256 as previous bindings.
import * as NodeCrypto from "node:crypto";

import type { PluginOperationScope } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import { projectFolders } from "../workspace/WorkspaceFolders.ts";

export class FeatureProjectRepositoryError extends Schema.TaggedError<FeatureProjectRepositoryError>()(
  "FeatureProjectRepositoryError",
  { reason: Schema.Literal("unavailable"), cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "The project repository is unavailable.";
  }
}

interface Repository {
  readonly id: string;
  readonly name: string;
  readonly root: string;
}

interface ThreadRepository extends Repository {
  readonly projectRepositoryId: string;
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
const hash = (value: ReadonlyArray<string>) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const asUnavailable = (cause: unknown) =>
  new FeatureProjectRepositoryError({ reason: "unavailable", cause });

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

  const directory = Effect.fn("FeatureProjectRepositories.directory")(function* (
    candidate: string,
  ) {
    const canonical = yield* fs.realPath(candidate).pipe(Effect.mapError(asUnavailable));
    const stat = yield* fs.lstat(canonical).pipe(Effect.mapError(asUnavailable));
    if (stat.type !== "Directory" || Option.isNone(stat.ino)) {
      return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
    }
    // Linux filesystems reuse a freed inode at once, so a removed and re-added worktree would
    // keep its dev:ino. Birth time tells the two generations apart.
    const born = Option.match(stat.birthtime, { onNone: () => "", onSome: (at) => at.getTime() });
    return { path: canonical, identity: [stat.dev, stat.ino.value, born].join(":") };
  });

  const resolveCheckout = Effect.fn("FeatureProjectRepositories.resolveCheckout")(function* (
    candidate: string,
  ) {
    if (!path.isAbsolute(candidate) || path.resolve(candidate) !== candidate) {
      return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
    }
    const root = yield* directory(candidate);
    const result = yield* git
      .run({
        operation: "FeatureProjectRepositories.resolveCheckout",
        command: "git",
        cwd: root.path,
        spawnCwd,
        args: [
          "--no-optional-locks",
          ...VcsProcess.WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
          "-C",
          root.path,
          "rev-parse",
          "--path-format=absolute",
          "--show-toplevel",
          "--git-common-dir",
          "--absolute-git-dir",
        ],
        env: {
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: platform === "win32" ? "NUL" : "/dev/null",
          GIT_NO_LAZY_FETCH: "1",
        },
        timeoutMs: 5_000,
        maxOutputBytes: 16_384,
        outputMode: "error",
      })
      .pipe(Effect.mapError(asUnavailable));
    const [top, common, gitDirectory, ...rest] = result.stdout.replace(/\n$/, "").split("\n");
    if (
      !top ||
      !common ||
      !gitDirectory ||
      rest.length > 0 ||
      result.stdoutTruncated ||
      result.stdoutInvalidUtf8 ||
      !path.isAbsolute(top) ||
      !path.isAbsolute(common) ||
      !path.isAbsolute(gitDirectory) ||
      (yield* fs.realPath(top).pipe(Effect.mapError(asUnavailable))) !== root.path ||
      root.path.length > 8_192
    ) {
      return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
    }
    const commonDirectory = yield* directory(common);
    return {
      root,
      common: commonDirectory,
      gitDirectory: gitDirectory === common ? commonDirectory : yield* directory(gitDirectory),
    };
  });

  type Checkout = Effect.Success<ReturnType<typeof resolveCheckout>>;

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
            const key = hash([
              "project",
              environmentId,
              project.projectId,
              project.createdAt,
              original,
            ]);
            if (repositoryId !== undefined && !repositoryId.startsWith(key)) return undefined;
            const source = yield* resolveCheckout(original);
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
          const source = yield* resolveCheckout(entry.original);
          const target = yield* resolveTarget(entry.original, source, checkout, context.taskRoot);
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
    threadRepositories,
    projectInventory,
  });
});

export const layer = Layer.effect(FeatureProjectRepositories, make);
