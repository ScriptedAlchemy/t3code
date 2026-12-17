// @effect-diagnostics-next-line nodeBuiltinImport:off -- The checkout digest must match the isolated worker's SHA-256 of the native realpath.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Use native realpath and bigint directory identities for Git checkout evidence.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "@effect/platform-node/NodePath";
import {
  EnvironmentId,
  OrchestrationV2ConversationMessageJson,
  PluginOperationScope,
  ProjectId,
  RunId,
  type TaskFolderError,
  ThreadId,
} from "@t3tools/contracts";
import {
  FeatureCheckoutIdentity,
  FeatureEvidence,
  FeatureEvidenceChanges,
  FeatureEvidenceChangesQuery,
  FeatureEvidenceError,
  FeatureEvidencePage,
  FeatureEvidenceQuery,
  FeatureEvidenceRecord,
  FeatureEvidenceRecordQuery,
  FeatureEvidenceWorkspace,
  FeatureLinkedPullRequest,
  FeatureLinkedPullRequestQuery,
  FeatureProjectEvidence,
  FeatureProjectEvidenceChanges,
  FeatureProjectEvidenceChangesQuery,
} from "@t3tools/plugin-api/feature-evidence";
import type {
  FeatureProjectRepository,
  FeatureProjectRepositoryCheckout,
} from "@t3tools/plugin-api/feature-project-workers";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { ChildProcessSpawner } from "effect/process";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  legacyThreadPullRequestKey,
  normalizeThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import { projectFolders } from "../workspace/WorkspaceFolders.ts";
import { freezeDecodedInput } from "./DomainPlanner.ts";

const Cursor = Schema.fromJsonString(
  Schema.Struct({
    scope: PluginOperationScope,
    revision: FeatureEvidencePage.fields.revision,
    kind: FeatureEvidenceQuery.fields.kind,
    runId: Schema.NullOr(RunId),
    activeOnly: FeatureEvidenceQuery.fields.activeOnly,
    turnItemFilter: FeatureEvidenceQuery.fields.turnItemFilter,
    messageMetadata: FeatureEvidenceQuery.fields.messageMetadata,
    afterId: FeatureEvidenceRecordQuery.fields.id,
  }),
);
const decodeCursor = Schema.decodeUnknownEffect(Cursor);
const encodeCursor = Schema.encodeEffect(Cursor);
const decodeQuery = Schema.decodeUnknownEffect(FeatureEvidenceQuery);
const decodeRecordQuery = Schema.decodeUnknownEffect(FeatureEvidenceRecordQuery);
const decodeChangesQuery = Schema.decodeUnknownEffect(FeatureEvidenceChangesQuery);
const decodeScope = Schema.decodeUnknownEffect(PluginOperationScope);
const decodeWorkspace = Schema.decodeEffect(FeatureEvidenceWorkspace);
const checkoutDirectory = Schema.Struct({ path: Schema.String, identity: Schema.String });
const encodeCheckoutBinding = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Tuple([checkoutDirectory, checkoutDirectory, checkoutDirectory])),
);
const decodeCheckoutIdentity = Schema.decodeEffect(FeatureCheckoutIdentity);
const decodeRevision = Schema.decodeUnknownEffect(FeatureEvidencePage.fields.revision);
const decodePage = Schema.decodeEffect(FeatureEvidencePage);
const decodeMessageItems = Schema.decodeUnknownEffect(
  Schema.Array(FeatureEvidencePage.fields.items.value),
);
const decodeMessageTimestamp = Schema.decodeUnknownOption(
  OrchestrationV2ConversationMessageJson.fields.createdAt,
);
const decodeRecord = Schema.decodeEffect(FeatureEvidenceRecord);
const decodeChanges = Schema.decodeEffect(FeatureEvidenceChanges);
const decodeLinkedPullRequestQuery = Schema.decodeUnknownEffect(FeatureLinkedPullRequestQuery);
const decodeLinkedPullRequest = Schema.decodeUnknownEffect(FeatureLinkedPullRequest);
const isEvidenceError = Schema.is(FeatureEvidenceError);
// Older project cursors may have acknowledged moves whose previous owners were pruned.
const PROJECT_CURSOR_METADATA_VERSION = `${OrchestrationEventStore.THREAD_METADATA_VERSION}:1`;
const ProjectCursor = Schema.fromJsonString(
  Schema.Struct({
    environmentId: EnvironmentId,
    projectId: ProjectId,
    workerId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2_048)),
    afterSequence: FeatureEvidenceChangesQuery.fields.afterSequence,
    throughSequence: Schema.NullOr(FeatureEvidenceChangesQuery.fields.afterSequence),
    evidenceVersion: Schema.optionalKey(Schema.Literal("2")),
    metadataVersion: Schema.optionalKey(Schema.String),
    coveredAfter: Schema.optionalKey(FeatureEvidenceChangesQuery.fields.afterSequence),
    prunedThrough: Schema.optionalKey(FeatureEvidenceChangesQuery.fields.afterSequence),
    afterThreadId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  }),
);
const decodeProjectCursor = Schema.decodeUnknownEffect(ProjectCursor);
const decodeProjectCursorText = Schema.decodeUnknownEffect(
  FeatureProjectEvidenceChanges.fields.cursor,
);
const encodeProjectCursor = Schema.encodeEffect(ProjectCursor);
const decodeProjectQuery = Schema.decodeUnknownEffect(FeatureProjectEvidenceChangesQuery);
const decodeProjectChanges = Schema.decodeUnknownEffect(FeatureProjectEvidenceChanges);
const decodeThreadId = Schema.decodeUnknownEffect(ThreadId);
const executionKinds = new Set(["node", "subagent", "runtime-request", "provider-thread"]);
const kindsWithoutRun = new Set(["thread", "runtime-request", "provider-thread"]);
const kindsWithoutActiveStatus = new Set(["thread", "message", "turn-item"]);

const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest("hex");
const repositoryIdPattern = /^[a-f0-9]{64}\.[a-f0-9]{64}$/;
const encodeRepositoryKey = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
type RepositoryBinding = NonNullable<FeatureEvidenceWorkspace["repositories"]>[number];
const uniqueRepositories = (candidates: ReadonlyArray<RepositoryBinding | undefined>) => {
  const seen = new Set<string>();
  return candidates.filter((entry): entry is RepositoryBinding => {
    if (entry === undefined || seen.has(entry.root)) return false;
    seen.add(entry.root);
    return true;
  });
};

type RepositorySource = {
  readonly original: string;
  readonly name: string;
  readonly primary: boolean;
};
interface ProjectRepositoryInventory {
  readonly repositories: ReadonlyArray<FeatureProjectRepository>;
  readonly checkouts: (
    paths: ReadonlyArray<string | null>,
  ) => Effect.Effect<
    ReadonlyMap<string | null, ReadonlyArray<FeatureProjectRepositoryCheckout>>,
    TaskFolderError
  >;
}
const checkoutUnavailable = () => new FeatureEvidenceError({ reason: "unavailable" });
const realPath = (path: string) =>
  Effect.tryPromise({ try: () => NodeFSP.realpath(path), catch: checkoutUnavailable });
const directory = Effect.fn("FeatureEvidenceHost.checkoutDirectory")(function* (path: string) {
  const canonical = yield* realPath(path);
  const stat = yield* Effect.tryPromise({
    try: () => NodeFSP.lstat(canonical, { bigint: true }),
    catch: checkoutUnavailable,
  });
  if (!stat.isDirectory()) return yield* checkoutUnavailable();
  return { path: canonical, identity: [stat.dev, stat.ino].join(":") };
});

export const unavailableEvidence = (reason: "undeclared" | "unavailable") => {
  const fail = () => Effect.fail(new FeatureEvidenceError({ reason }));
  return FeatureEvidence.of({
    readWorkspace: Effect.suspend(fail),
    readCheckoutIdentity: fail,
    query: fail,
    readRecord: fail,
    readChanges: fail,
    readLinkedPullRequest: fail,
  });
};

export const unavailableProjectEvidence = (reason: "undeclared" | "unavailable") => {
  const fail = () => Effect.fail(new FeatureEvidenceError({ reason }));
  return FeatureProjectEvidence.of({ thread: fail, readChanges: fail, awaitChange: fail });
};

export interface LinkedPullRequestSource {
  readonly scope: PluginOperationScope;
  readonly linkKey: FeatureLinkedPullRequest["linkKey"];
  readonly revision: string;
}
export class LinkedPullRequestObservation extends Context.Service<
  LinkedPullRequestObservation,
  { readonly record: (source: LinkedPullRequestSource) => void }
>()("t3/plugins/FeatureEvidenceHost/LinkedPullRequestObservation") {}

export interface EvidenceChangeSource {
  readonly scope: PluginOperationScope;
  readonly revision: string;
}
export class EvidenceChangeObservation extends Context.Service<
  EvidenceChangeObservation,
  { readonly record: (source: EvidenceChangeSource) => void }
>()("t3/plugins/FeatureEvidenceHost/EvidenceChangeObservation") {}

export class FeatureEvidenceHost extends Context.Service<
  FeatureEvidenceHost,
  {
    readonly bindProjectRepositories: (
      project: ProjectStore.ProjectRow,
    ) => Effect.Effect<ProjectRepositoryInventory>;
    readonly projectRepositories: (
      project: ProjectStore.ProjectRow,
      repositoryId?: string,
    ) => Effect.Effect<ReadonlyArray<RepositoryBinding>>;
    readonly repositories: (input: {
      readonly scope: PluginOperationScope;
      readonly repositoryId?: string;
      readonly threadCheckoutOnly: boolean;
    }) => Effect.Effect<ReadonlyArray<RepositoryBinding>, FeatureEvidenceError>;
    readonly bind: (input: {
      readonly scope: PluginOperationScope;
      readonly version?: "1" | "2" | "3";
      readonly isCurrent: Effect.Effect<boolean, FeatureEvidenceError>;
    }) => FeatureEvidence["Service"];
    readonly bindProject: (input: {
      readonly projectId: ProjectId;
      readonly workerId: string;
      readonly version?: "1" | "2";
      readonly isCurrent: Effect.Effect<boolean, FeatureEvidenceError>;
      readonly awaitClosed?: Effect.Effect<void>;
    }) => FeatureProjectEvidence["Service"];
  }
>()("t3/plugins/FeatureEvidenceHost") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* identity.getEnvironmentId;
  const pullRequests = yield* Effect.serviceOption(PullRequestService.PullRequestService);
  const paths = yield* Path.Path;
  const fileSystem = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
  const taskFolders = Option.getOrUndefined(
    yield* Effect.serviceOption(TaskFolderStore.TaskFolderStore),
  );
  const platform = yield* HostProcess.Platform;
  const vcs = yield* Effect.serviceOption(VcsProcess.VcsProcess);
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const git = Option.isSome(vcs)
    ? vcs.value
    : Option.isSome(spawner)
      ? yield* VcsProcess.make.pipe(
          Effect.provideService(
            ProcessRunner.ProcessRunner,
            yield* ProcessRunner.make().pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
            ),
          ),
        )
      : undefined;

  const resolveCheckout = Effect.fn("FeatureEvidenceHost.resolveCheckout")(function* (
    path: string,
  ) {
    if (!git || !paths.isAbsolute(path) || paths.resolve(path) !== path)
      return yield* checkoutUnavailable();
    const root = yield* directory(path);
    const result = yield* git
      .run({
        operation: "FeatureEvidenceHost.resolveCheckout",
        command: "git",
        cwd: root.path,
        spawnCwd: process.cwd(),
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
      .pipe(Effect.mapError(checkoutUnavailable));
    const [top, common, gitDirectory, ...rest] = result.stdout.replace(/\n$/, "").split("\n");
    if (
      !top ||
      !common ||
      !gitDirectory ||
      rest.length > 0 ||
      result.stdoutInvalidUtf8 ||
      !paths.isAbsolute(top) ||
      !paths.isAbsolute(common) ||
      !paths.isAbsolute(gitDirectory) ||
      (yield* realPath(top)) !== root.path
    )
      return yield* checkoutUnavailable();
    return { root, common: yield* directory(common), gitDirectory };
  });

  const repositorySources = Effect.fn("FeatureEvidenceHost.repositorySources")(function* (
    project: ProjectStore.ProjectRow,
    includeTracked: boolean,
  ) {
    const sources: RepositorySource[] = [
      { original: paths.resolve(project.workspaceRoot), name: project.title, primary: true },
    ];
    if (includeTracked && fileSystem) {
      const tracked = yield* projectFolders(project).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, paths),
      );
      for (const { name, path } of tracked) {
        if (paths.isAbsolute(path))
          sources.push({ original: paths.resolve(path), name, primary: false });
      }
    }
    return sources;
  });

  const checkoutContext = Effect.fn("FeatureEvidenceHost.checkoutContext")(function* (
    project: ProjectStore.ProjectRow,
    worktreePath: string | null,
  ) {
    const threadRoot = worktreePath ?? project.workspaceRoot;
    if (!paths.isAbsolute(project.workspaceRoot) || !paths.isAbsolute(threadRoot))
      return yield* checkoutUnavailable();
    const workspaceRoot = paths.resolve(project.workspaceRoot);
    const cwd = paths.resolve(threadRoot);
    const task =
      worktreePath === null || !taskFolders ? null : yield* taskFolders.findContaining(cwd);
    if (task !== null) {
      if (task.projectId !== project.projectId || paths.resolve(task.projectRoot) !== workspaceRoot)
        return yield* checkoutUnavailable();
      const taskRoot = yield* realPath(task.root);
      if (!isWithinRoot(paths, yield* realPath(cwd), taskRoot)) return yield* checkoutUnavailable();
      return { workspaceRoot, cwd, task, taskRoot };
    }
    return { workspaceRoot, cwd, task, taskRoot: null };
  });

  const checkoutPath = (
    entry: RepositorySource,
    context: Effect.Success<ReturnType<typeof checkoutContext>>,
    worktreePath: string | null,
  ) => {
    const { task, cwd } = context;
    if (entry.primary)
      return task === null || task.projectIsWorktree ? (task?.projectPath ?? cwd) : undefined;
    if (task === null) return worktreePath === null ? entry.original : undefined;
    const matches = task.repositories.filter(
      ({ repositoryPath }) => paths.resolve(repositoryPath) === entry.original,
    );
    return matches.length === 1 ? matches[0]!.worktreePath : undefined;
  };

  const resolveTarget = Effect.fn("FeatureEvidenceHost.resolveTarget")(function* (
    original: string,
    source: Effect.Success<ReturnType<typeof resolveCheckout>>,
    checkout: string,
    taskRoot: string | null,
  ) {
    const target = checkout === original ? source : yield* resolveCheckout(checkout);
    if (
      source.common.path !== target.common.path ||
      source.common.identity !== target.common.identity ||
      (taskRoot !== null && !isWithinRoot(paths, target.root.path, taskRoot)) ||
      target.root.path.length > 8_192
    )
      return yield* checkoutUnavailable();
    return target;
  });

  const checkoutId = Effect.fn("FeatureEvidenceHost.checkoutId")(function* (
    key: string,
    source: Effect.Success<ReturnType<typeof resolveCheckout>>,
    target: Effect.Success<ReturnType<typeof resolveCheckout>>,
  ) {
    const gitDirectory = yield* directory(target.gitDirectory);
    const binding = yield* encodeCheckoutBinding([source.root, target.root, source.common]);
    const fingerprint = yield* encodeRepositoryKey([
      binding,
      gitDirectory.path,
      gitDirectory.identity,
    ]);
    return `${key}.${sha256(fingerprint)}`;
  });

  const projectRepositoryId = (project: ProjectStore.ProjectRow, root: string) =>
    sha256(JSON.stringify([environmentId, project.projectId, project.createdAt, root]));

  const bindProjectRepositories: FeatureEvidenceHost["Service"]["bindProjectRepositories"] =
    Effect.fn("FeatureEvidenceHost.bindProjectRepositories")(function* (project) {
      const sources =
        !git || !paths.isAbsolute(project.workspaceRoot)
          ? []
          : yield* repositorySources(project, true);
      const bound = yield* Effect.forEach(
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
      const registered = bound.flatMap(Option.toArray);
      const catalog = new Map<string, FeatureProjectRepository>();
      for (const { repository } of registered) {
        if (!catalog.has(repository.id)) catalog.set(repository.id, repository);
      }

      const checkouts: ProjectRepositoryInventory["checkouts"] = Effect.fn(
        "FeatureEvidenceHost.projectRepositoryCheckouts",
      )(function* (worktreePaths) {
        const result = new Map<string | null, ReadonlyArray<FeatureProjectRepositoryCheckout>>();
        if (registered.length === 0 || worktreePaths.length === 0) return result;
        const current = yield* Effect.forEach(
          registered,
          ({ entry, repository }) =>
            resolveCheckout(entry.original).pipe(
              Effect.filterOrFail(
                (source) => source.root.path === repository.root,
                checkoutUnavailable,
              ),
              Effect.map((source) => ({ entry, repository, source })),
              Effect.option,
            ),
          { concurrency: 4 },
        );
        const live = current.flatMap(Option.toArray);
        for (const worktreePath of new Set(worktreePaths)) {
          const context = yield* checkoutContext(project, worktreePath).pipe(
            Effect.catchTags({ FeatureEvidenceError: () => Effect.succeed(null) }),
          );
          if (context === null) continue;
          const targets = yield* Effect.forEach(
            live,
            ({ entry, repository, source }) => {
              const checkout = checkoutPath(entry, context, worktreePath);
              if (checkout === undefined) return Effect.succeedNone;
              return resolveTarget(entry.original, source, checkout, context.taskRoot).pipe(
                Effect.map((target) =>
                  Object.freeze({
                    repositoryId: repository.id,
                    checkout: target.root.path,
                  }),
                ),
                Effect.option,
              );
            },
            { concurrency: 4 },
          );
          const unique = new Map<string, FeatureProjectRepositoryCheckout>();
          for (const target of targets.flatMap(Option.toArray)) {
            if (!unique.has(target.repositoryId)) unique.set(target.repositoryId, target);
          }
          result.set(worktreePath, Object.freeze([...unique.values()]));
        }
        return result;
      });
      return { repositories: Object.freeze([...catalog.values()]), checkouts };
    });

  const projectRepositories: FeatureEvidenceHost["Service"]["projectRepositories"] = Effect.fn(
    "FeatureEvidenceHost.projectRepositories",
  )(function* (project, repositoryId) {
    if (
      !git ||
      !paths.isAbsolute(project.workspaceRoot) ||
      (repositoryId !== undefined && !repositoryIdPattern.test(repositoryId))
    )
      return [];
    const candidates = yield* Effect.forEach(
      yield* repositorySources(project, true),
      Effect.fnUntraced(
        function* ({ original, name }) {
          const key = sha256(
            yield* encodeRepositoryKey([
              "project",
              environmentId,
              project.projectId,
              project.createdAt,
              original,
            ]),
          );
          // The key names one registration, so a selected read runs Git for that folder only.
          if (repositoryId !== undefined && !repositoryId.startsWith(`${key}.`)) return undefined;
          const source = yield* resolveCheckout(original);
          const id = yield* checkoutId(key, source, source);
          return repositoryId === undefined || repositoryId === id
            ? { id, name, root: source.root.path }
            : undefined;
        },
        Effect.orElseSucceed(() => undefined),
      ),
      { concurrency: 4 },
    );
    return uniqueRepositories(candidates);
  });

  const repositories: FeatureEvidenceHost["Service"]["repositories"] = Effect.fn(
    "FeatureEvidenceHost.repositories",
  )(function* ({ scope, repositoryId, threadCheckoutOnly }) {
    if (
      repositoryId !== undefined &&
      (typeof repositoryId !== "string" || !repositoryIdPattern.test(repositoryId))
    )
      return [];
    if (!git || !fileSystem || !taskFolders || scope.environmentId !== environmentId)
      return yield* checkoutUnavailable();
    const project = yield* projects.get(scope.projectId);
    const thread = yield* projections.getThreadShell(scope.threadId);
    if (
      Option.isNone(project) ||
      project.value.deletedAt !== null ||
      project.value.archivedAt !== null ||
      thread === null ||
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      thread.projectId !== scope.projectId
    )
      return yield* checkoutUnavailable();

    const context = yield* checkoutContext(project.value, thread.worktreePath);
    const { workspaceRoot, cwd, task, taskRoot } = context;
    const hasMappedCheckout =
      task?.repositories.some(({ worktreePath }) => paths.resolve(worktreePath) === cwd) ?? false;
    const sources = yield* repositorySources(
      project.value,
      (!threadCheckoutOnly || hasMappedCheckout) && (thread.worktreePath === null || task !== null),
    );
    const candidates = yield* Effect.forEach(
      sources,
      Effect.fnUntraced(
        function* (entry) {
          const { original, name } = entry;
          const checkout = checkoutPath(entry, context, thread.worktreePath);
          if (checkout === undefined || !paths.isAbsolute(checkout)) return undefined;
          if (threadCheckoutOnly && paths.resolve(checkout) !== cwd) return undefined;
          const key = sha256(
            yield* encodeRepositoryKey([
              scope.environmentId,
              scope.projectId,
              scope.threadId,
              project.value.createdAt,
              DateTime.formatIso(thread.createdAt),
              workspaceRoot,
              cwd,
              task?.root ?? "",
              original,
              checkout,
            ]),
          );
          if (repositoryId !== undefined && !repositoryId.startsWith(`${key}.`)) return undefined;
          const source = yield* resolveCheckout(original);
          const target = yield* resolveTarget(original, source, checkout, taskRoot);
          const id = yield* checkoutId(key, source, target);
          return repositoryId === undefined || repositoryId === id
            ? {
                id,
                projectRepositoryId: projectRepositoryId(project.value, source.root.path),
                name,
                root: target.root.path,
              }
            : undefined;
        },
        Effect.orElseSucceed(() => undefined),
      ),
      { concurrency: 4 },
    );
    return uniqueRepositories(candidates);
  }, Effect.mapError(checkoutUnavailable));

  const readMessageMetadata = Effect.fn("FeatureEvidenceHost.readMessageMetadata")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly runId?: RunId;
      readonly afterId?: string;
      readonly limit: number;
    }) {
      // Limit extracted provenance values to the evidence record identifier budget.
      const field = (path: string) => sql`CASE
        WHEN json_type(message.payload_json, ${path}) = 'text'
          AND length(json_extract(message.payload_json, ${path})) <= 2048
        THEN json_extract(message.payload_json, ${path}) END`;
      const rows = yield* sql<{
        id: string;
        runId: string | null;
        characters: number;
        threadId: string;
        role: string;
        createdAt: string;
        createdBy: string | null;
        creationSource: string | null;
        senderThreadId: string | null;
        hasSender: number;
        linkedEnvironmentId: string | null;
        linkedThreadId: string | null;
        hasLinkedSender: number;
        consistent: number | null;
      }>`
        WITH page AS MATERIALIZED (
          SELECT message_id
          FROM orchestration_v2_projection_messages
          WHERE thread_id = ${input.threadId}
            ${input.runId === undefined ? sql`` : sql`AND run_id = ${input.runId}`}
            ${input.afterId === undefined ? sql`` : sql`AND message_id > ${input.afterId}`}
          ORDER BY message_id
          LIMIT ${input.limit}
        )
        SELECT message.message_id AS id, message.run_id AS "runId",
          length(message.payload_json) AS characters, message.thread_id AS "threadId",
          message.role, message.created_at AS "createdAt",
          ${field("$.createdBy")} AS "createdBy",
          ${field("$.creationSource")} AS "creationSource",
          ${field("$.senderThreadId")} AS "senderThreadId",
          json_type(message.payload_json, '$.senderThreadId') IS NOT NULL AS "hasSender",
          ${field("$.linkedSender.environmentId")} AS "linkedEnvironmentId",
          ${field("$.linkedSender.threadId")} AS "linkedThreadId",
          json_type(message.payload_json, '$.linkedSender') IS NOT NULL AS "hasLinkedSender",
          (
            ${field("$.id")} IS message.message_id
            AND ${field("$.threadId")} IS message.thread_id
            AND ${field("$.role")} IS message.role
            AND ${field("$.createdAt")} IS message.created_at
            AND CASE WHEN message.run_id IS NULL
              THEN json_type(message.payload_json, '$.runId') = 'null'
              ELSE ${field("$.runId")} IS message.run_id END
          ) AS consistent
        FROM page JOIN orchestration_v2_projection_messages AS message USING (message_id)
        ORDER BY message.message_id
      `;
      if (
        rows.some(
          (row) => row.consistent !== 1 || Option.isNone(decodeMessageTimestamp(row.createdAt)),
        )
      )
        return yield* new FeatureEvidenceError({ reason: "internal" });
      return yield* decodeMessageItems(
        rows.map((row) => ({
          id: row.id,
          runId: row.runId,
          characters: row.characters,
          message: {
            threadId: row.threadId,
            role: row.role,
            createdAt: row.createdAt,
            createdBy: row.createdBy,
            creationSource: row.creationSource,
            ...(row.hasSender ? { senderThreadId: row.senderThreadId } : {}),
            ...(row.hasLinkedSender
              ? {
                  linkedSender: {
                    environmentId: row.linkedEnvironmentId,
                    threadId: row.linkedThreadId,
                  },
                }
              : {}),
          },
        })),
      );
    },
  );

  const bind: FeatureEvidenceHost["Service"]["bind"] = ({
    scope: inputScope,
    isCurrent,
    version = "1",
  }) => {
    const scope = Object.freeze({ ...inputScope });
    const current = Effect.gen(function* () {
      if (!(yield* isCurrent)) return yield* new FeatureEvidenceError({ reason: "stale" });
    });
    const workspace = Effect.gen(function* () {
      yield* decodeScope(scope).pipe(
        Effect.mapError(() => new FeatureEvidenceError({ reason: "invalid-scope" })),
      );
      if (scope.environmentId !== environmentId)
        return yield* new FeatureEvidenceError({ reason: "invalid-scope" });
      const project = yield* projects.get(scope.projectId, { includeDeleted: true });
      const thread = yield* projections.findThread(scope.threadId);
      if (Option.isNone(project) || thread === null || thread.projectId !== scope.projectId)
        return yield* new FeatureEvidenceError({ reason: "invalid-scope" });
      const pruned = yield* events.prunedThroughSequence;
      const sequence = yield* events.scopeRevision({
        ...scope,
        ...(version === "3" ? { includeExecutionInvalidations: true as const } : {}),
      });
      const watermark = Math.max(pruned, yield* events.latestApplicationSequence);
      return {
        scope,
        revision: OrchestrationEventStore.evidenceRevision(
          sequence,
          version === "3" ? "execution" : "thread",
        ),
        watermark,
        projectTitle: project.value.title.slice(0, 2_048),
        threadTitle: thread.title.slice(0, 2_048),
        workspaceRoot: project.value.workspaceRoot,
        cwd: thread.worktreePath ?? project.value.workspaceRoot,
        worktreePath: thread.worktreePath,
        branch: thread.branch,
        projectDeleted: project.value.deletedAt !== null,
        threadDeleted: thread.deletedAt !== null,
        projectArchived: project.value.archivedAt !== null,
        threadArchived: thread.archivedAt !== null,
      } satisfies FeatureEvidenceWorkspace;
    });
    const read = <A, E>(
      allowDeleted: boolean,
      callback: (snapshot: FeatureEvidenceWorkspace) => Effect.Effect<A, E>,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* current;
            const snapshot = yield* workspace;
            if (!allowDeleted && (snapshot.projectDeleted || snapshot.threadDeleted))
              return yield* new FeatureEvidenceError({ reason: "invalid-scope" });
            return yield* callback(snapshot);
          }),
        )
        .pipe(
          NodeSqliteClient.readOnly,
          Effect.tap(() => current),
          Effect.mapError((cause) =>
            isEvidenceError(cause) ? cause : new FeatureEvidenceError({ reason: "internal" }),
          ),
          Effect.map(freezeDecodedInput),
        );

    return FeatureEvidence.of({
      readWorkspace: read(true, (snapshot) =>
        Effect.gen(function* () {
          if (version === "1") return yield* decodeWorkspace(snapshot);
          const linkedPullRequestRevision = OrchestrationEventStore.evidenceRevision(
            yield* events.linkedPullRequestRevision(scope),
            "linked-pr",
          );
          return yield* decodeWorkspace({ ...snapshot, linkedPullRequestRevision });
        }),
      ),
      readCheckoutIdentity: Effect.fn("FeatureEvidence.readCheckoutIdentity")(function* (input) {
        const revision = yield* decodeRevision(input).pipe(
          Effect.mapError(() => new FeatureEvidenceError({ reason: "invalid-input" })),
        );
        const checkedWorkspace = read(false, (snapshot) => {
          if (snapshot.revision !== revision)
            return Effect.fail(new FeatureEvidenceError({ reason: "stale" }));
          if (snapshot.projectArchived || snapshot.threadArchived)
            return Effect.fail(new FeatureEvidenceError({ reason: "invalid-scope" }));
          return Effect.succeed(snapshot);
        });
        const before = yield* checkedWorkspace;
        const project = yield* resolveCheckout(before.workspaceRoot);
        const checkout =
          before.cwd === before.workspaceRoot ? project : yield* resolveCheckout(before.cwd);
        if (
          checkout.common.path !== project.common.path ||
          checkout.common.identity !== project.common.identity
        )
          return yield* checkoutUnavailable();

        const stillBound = Effect.fnUntraced(function* (
          path: string,
          expected: typeof project.root,
        ) {
          const observed = yield* directory(path).pipe(
            Effect.mapError(() => new FeatureEvidenceError({ reason: "stale" })),
          );
          if (observed.path !== expected.path || observed.identity !== expected.identity)
            return yield* new FeatureEvidenceError({ reason: "stale" });
        });
        yield* stillBound(before.workspaceRoot, project.root);
        if (before.cwd !== before.workspaceRoot) yield* stillBound(before.cwd, checkout.root);
        yield* stillBound(project.common.path, project.common);

        const after = yield* checkedWorkspace;
        if (before.cwd !== after.cwd || before.workspaceRoot !== after.workspaceRoot)
          return yield* new FeatureEvidenceError({ reason: "stale" });
        const binding = yield* encodeCheckoutBinding([
          project.root,
          checkout.root,
          project.common,
        ]).pipe(Effect.mapError(() => new FeatureEvidenceError({ reason: "internal" })));
        return yield* decodeCheckoutIdentity({
          digest: sha256(checkout.root.path),
          binding: sha256(binding),
        }).pipe(
          Effect.map(freezeDecodedInput),
          Effect.mapError(() => new FeatureEvidenceError({ reason: "internal" })),
        );
      }),
      readLinkedPullRequest: Effect.fn("FeatureEvidence.readLinkedPullRequest")(function* (input) {
        if (version === "1") return yield* new FeatureEvidenceError({ reason: "undeclared" });
        const query = yield* decodeLinkedPullRequestQuery(input).pipe(
          Effect.mapError(() => new FeatureEvidenceError({ reason: "invalid-input" })),
        );
        const source = yield* read(false, (snapshot) =>
          Effect.gen(function* () {
            const thread = yield* projections.findThread(scope.threadId);
            const link =
              thread === null
                ? undefined
                : visibleThreadPullRequests(threadPullRequestsOf(thread)).find((candidate) =>
                    threadPullRequestKeysEqual(candidate, query.linkKey),
                  );
            if (link === undefined) return yield* new FeatureEvidenceError({ reason: "not-found" });
            return {
              snapshot,
              link,
              linkKey: normalizeThreadPullRequestKey(link),
              revision: yield* events.linkedPullRequestRevision(scope),
            };
          }),
        );
        // A contributor can recover provider errors into context based on this local link.
        const observer = yield* Effect.serviceOption(LinkedPullRequestObservation);
        if (Option.isSome(observer)) {
          observer.value.record({
            scope,
            linkKey: source.linkKey,
            revision: OrchestrationEventStore.evidenceRevision(source.revision, "linked-pr"),
          });
        }
        if (Option.isNone(pullRequests))
          return yield* new FeatureEvidenceError({ reason: "unavailable" });
        const reference = { ...source.linkKey, projectId: scope.projectId, allowStale: false };
        // Provider I/O must run outside the read-only transaction. The local revision also
        // detects an unlink/move that was reversed while the provider request was in flight.
        const result = yield* Effect.result(
          Effect.gen(function* () {
            switch (query.part) {
              case "detail":
                return {
                  part: "detail" as const,
                  value: yield* pullRequests.value.detail(reference),
                };
              case "activity":
                return {
                  part: "activity" as const,
                  value: yield* pullRequests.value.activity(reference),
                };
              case "checks":
                return {
                  part: "checks" as const,
                  value: yield* pullRequests.value.checks(reference),
                };
            }
          }).pipe(Effect.mapError(() => new FeatureEvidenceError({ reason: "unavailable" }))),
        );
        const observed = yield* read(false, (snapshot) =>
          Effect.gen(function* () {
            const revision = yield* events.linkedPullRequestRevision(scope);
            if (
              revision !== source.revision ||
              snapshot.workspaceRoot !== source.snapshot.workspaceRoot ||
              snapshot.cwd !== source.snapshot.cwd ||
              snapshot.branch !== source.snapshot.branch ||
              snapshot.worktreePath !== source.snapshot.worktreePath
            )
              return yield* new FeatureEvidenceError({ reason: "stale" });
            const thread = yield* projections.findThread(scope.threadId);
            const link =
              thread === null
                ? undefined
                : visibleThreadPullRequests(threadPullRequestsOf(thread)).find((candidate) =>
                    threadPullRequestKeysEqual(candidate, source.linkKey),
                  );
            if (
              link === undefined ||
              link.linkedAt !== source.link.linkedAt ||
              link.url !== source.link.url ||
              link.source !== source.link.source
            )
              return yield* new FeatureEvidenceError({ reason: "stale" });
            if (Result.isFailure(result)) return yield* result.failure;
            const value = result.success;
            if (
              value.part === "detail" &&
              (value.value.projectId !== scope.projectId ||
                value.value.workspaceRoot !== source.snapshot.workspaceRoot ||
                !threadPullRequestKeysEqual(
                  {
                    host: source.linkKey.host,
                    repository: value.value.repository,
                    number: value.value.number,
                  },
                  source.linkKey,
                ) ||
                !threadPullRequestKeysEqual(
                  legacyThreadPullRequestKey(value.value),
                  source.linkKey,
                ))
            )
              return yield* new FeatureEvidenceError({ reason: "internal" });
            return yield* decodeLinkedPullRequest({
              revision: OrchestrationEventStore.evidenceRevision(revision, "linked-pr"),
              linkKey: source.linkKey,
              ...value,
            });
          }),
        );
        return observed;
      }),
      query: Effect.fn("FeatureEvidence.query")(function* (input) {
        const query = yield* decodeQuery(input).pipe(
          Effect.mapError(() => new FeatureEvidenceError({ reason: "invalid-input" })),
        );
        if (query.messageMetadata === true && query.kind !== "message")
          return yield* new FeatureEvidenceError({ reason: "invalid-input" });
        if (
          (query.kind === "thread" && version === "1") ||
          (executionKinds.has(query.kind) && version !== "3") ||
          ((query.activeOnly === true ||
            query.turnItemFilter !== undefined ||
            query.messageMetadata === true) &&
            version !== "3")
        )
          return yield* new FeatureEvidenceError({ reason: "undeclared" });
        if (
          (kindsWithoutRun.has(query.kind) && query.runId !== undefined) ||
          (kindsWithoutActiveStatus.has(query.kind) && query.activeOnly === true) ||
          (query.turnItemFilter !== undefined && query.kind !== "turn-item") ||
          (query.messageMetadata === true && query.revision === undefined)
        )
          return yield* new FeatureEvidenceError({ reason: "invalid-input" });
        const cursor =
          query.cursor === undefined
            ? undefined
            : yield* decodeCursor(query.cursor).pipe(
                Effect.mapError(() => new FeatureEvidenceError({ reason: "invalid-input" })),
              );
        if (
          cursor !== undefined &&
          (cursor.scope.environmentId !== scope.environmentId ||
            cursor.scope.projectId !== scope.projectId ||
            cursor.scope.threadId !== scope.threadId ||
            cursor.kind !== query.kind ||
            cursor.runId !== (query.runId ?? null) ||
            cursor.activeOnly !== query.activeOnly ||
            cursor.turnItemFilter !== query.turnItemFilter ||
            cursor.messageMetadata !== query.messageMetadata ||
            (query.revision !== undefined && query.revision !== cursor.revision))
        )
          return yield* new FeatureEvidenceError({ reason: "invalid-input" });
        return yield* read(false, (snapshot) =>
          Effect.gen(function* () {
            if ((cursor?.revision ?? query.revision ?? snapshot.revision) !== snapshot.revision)
              return yield* new FeatureEvidenceError({ reason: "stale" });
            const filters = {
              ...(query.activeOnly === undefined ? {} : { activeOnly: query.activeOnly }),
              ...(query.turnItemFilter === undefined
                ? {}
                : { turnItemFilter: query.turnItemFilter }),
            };
            const selection = {
              threadId: scope.threadId,
              ...(query.runId === undefined ? {} : { runId: query.runId }),
              ...(cursor === undefined ? {} : { afterId: cursor.afterId }),
              limit: query.limit + 1,
            };
            const rows = query.messageMetadata
              ? yield* readMessageMetadata(selection)
              : yield* projections.readEvidenceRecords({
                  ...selection,
                  kind: query.kind,
                  ...filters,
                });
            const items = rows.slice(0, query.limit);
            const last = items.at(-1);
            const more = rows.length > query.limit;
            const nextCursor =
              more && last !== undefined
                ? yield* encodeCursor({
                    scope,
                    revision: snapshot.revision,
                    kind: query.kind,
                    runId: query.runId ?? null,
                    ...filters,
                    ...(query.messageMetadata ? { messageMetadata: query.messageMetadata } : {}),
                    afterId: last.id,
                  })
                : null;
            return yield* decodePage({
              revision: snapshot.revision,
              watermark: snapshot.watermark,
              items,
              nextCursor,
              completeness: more ? "more" : "complete",
            });
          }),
        );
      }),
      readRecord: Effect.fn("FeatureEvidence.readRecord")(function* (input) {
        const query = yield* decodeRecordQuery(input).pipe(
          Effect.mapError(() => new FeatureEvidenceError({ reason: "invalid-input" })),
        );
        if (
          (query.kind === "thread" && version === "1") ||
          (executionKinds.has(query.kind) && version !== "3")
        )
          return yield* new FeatureEvidenceError({ reason: "undeclared" });
        return yield* read(false, (snapshot) =>
          Effect.gen(function* () {
            if (query.revision !== snapshot.revision)
              return yield* new FeatureEvidenceError({ reason: "stale" });
            const record = yield* projections.readEvidenceRecord({
              ...query,
              threadId: scope.threadId,
            });
            if (record === null) return yield* new FeatureEvidenceError({ reason: "not-found" });
            if (query.offset > record.characters)
              return yield* new FeatureEvidenceError({ reason: "invalid-input" });
            const nextOffset = query.offset + record.readCharacters;
            const more = nextOffset < record.characters;
            return yield* decodeRecord({
              revision: snapshot.revision,
              encoding: "orchestration-v2-json",
              json: record.json,
              characters: record.characters,
              nextOffset: more ? nextOffset : null,
              completeness: more ? "more" : "complete",
            });
          }),
        );
      }),
      readChanges: Effect.fn("FeatureEvidence.readChanges")(function* (input) {
        const query = yield* decodeChangesQuery(input).pipe(
          Effect.mapError(() => new FeatureEvidenceError({ reason: "invalid-input" })),
        );
        const observed = yield* read(true, (snapshot) =>
          Effect.gen(function* () {
            const throughSequence = query.throughSequence ?? snapshot.watermark;
            if (throughSequence > snapshot.watermark || query.afterSequence > throughSequence)
              return yield* new FeatureEvidenceError({ reason: "invalid-input" });
            const prunedThroughSequence = yield* events.prunedThroughSequence;
            const coveredAfter = version === "3" ? yield* events.executionEvidenceCoveredAfter : 0;
            const requiresResync =
              query.afterSequence < Math.max(prunedThroughSequence, coveredAfter);
            const rows = requiresResync
              ? []
              : yield* events.readScopeChanges({
                  ...scope,
                  afterSequence: query.afterSequence,
                  throughSequence,
                  limit: query.limit + 1,
                  ...(version === "3" ? { includeExecutionInvalidations: true as const } : {}),
                });
            const items = rows.slice(0, query.limit);
            const more = !requiresResync && rows.length > query.limit;
            const page = yield* decodeChanges({
              items,
              nextSequence: more
                ? items.at(-1)!.sequence
                : requiresResync
                  ? query.afterSequence
                  : throughSequence,
              throughSequence,
              prunedThroughSequence,
              completeness: requiresResync ? "resync-required" : more ? "more" : "complete",
            });
            return { page, revision: snapshot.revision };
          }),
        );
        const observer = yield* Effect.serviceOption(EvidenceChangeObservation);
        if (Option.isSome(observer)) observer.value.record({ scope, revision: observed.revision });
        return observed.page;
      }),
    });
  };
  return FeatureEvidenceHost.of({
    bindProjectRepositories,
    projectRepositories,
    repositories,
    bind,
    bindProject: ({
      projectId,
      workerId,
      version = "1",
      isCurrent,
      awaitClosed = Effect.never,
    }) => {
      const current = Effect.gen(function* () {
        if (!(yield* isCurrent)) return yield* new FeatureEvidenceError({ reason: "stale" });
        const project = yield* projects.get(projectId);
        if (Option.isNone(project))
          return yield* new FeatureEvidenceError({ reason: "invalid-scope" });
      }).pipe(
        Effect.mapError((cause) =>
          isEvidenceError(cause) ? cause : new FeatureEvidenceError({ reason: "internal" }),
        ),
      );
      return FeatureProjectEvidence.of({
        awaitChange: Effect.fn("FeatureProjectEvidence.awaitChange")(
          function* (input) {
            const cursor = yield* decodeProjectCursorText(input).pipe(
              Effect.flatMap(decodeProjectCursor),
              Effect.mapError(() => new FeatureEvidenceError({ reason: "invalid-input" })),
            );
            if (
              cursor.environmentId !== environmentId ||
              cursor.projectId !== projectId ||
              cursor.workerId !== workerId ||
              cursor.throughSequence !== null ||
              (version === "1" && cursor.evidenceVersion !== undefined)
            )
              return yield* new FeatureEvidenceError({ reason: "invalid-input" });
            yield* current;
            if (cursor.metadataVersion !== PROJECT_CURSOR_METADATA_VERSION)
              return yield* new FeatureEvidenceError({ reason: "stale" });
            const { prunedThrough, coveredAfter } = cursor;
            const execution =
              version === "2" &&
              cursor.evidenceVersion === "2" &&
              prunedThrough !== undefined &&
              coveredAfter !== undefined
                ? { prunedThrough, coveredAfter }
                : undefined;
            if (version === "2" && execution === undefined)
              return yield* new FeatureEvidenceError({ reason: "stale" });
            const change = yield* events
              .awaitProjectChange({
                projectId,
                afterSequence: cursor.afterSequence,
                ...(execution === undefined ? {} : { execution }),
              })
              .pipe(
                Effect.raceFirst(
                  awaitClosed.pipe(
                    Effect.andThen(Effect.fail(new FeatureEvidenceError({ reason: "stale" }))),
                  ),
                ),
              );
            if (change === "stale") return yield* new FeatureEvidenceError({ reason: "stale" });
            if (change === "ahead")
              return yield* new FeatureEvidenceError({ reason: "invalid-input" });
            yield* current;
          },
          Effect.mapError((cause) =>
            isEvidenceError(cause) ? cause : new FeatureEvidenceError({ reason: "internal" }),
          ),
        ),
        thread: Effect.fn("FeatureProjectEvidence.thread")(function* (input) {
          const threadId = yield* decodeThreadId(input).pipe(
            Effect.mapError(() => new FeatureEvidenceError({ reason: "invalid-input" })),
          );
          yield* current;
          const evidence = bind({
            scope: { environmentId, projectId, threadId },
            isCurrent,
            version: version === "2" ? "3" : "2",
          });
          yield* evidence.readWorkspace;
          return evidence;
        }),
        readChanges: Effect.fn("FeatureProjectEvidence.readChanges")(function* (input) {
          const query = yield* decodeProjectQuery(input).pipe(
            Effect.mapError(() => new FeatureEvidenceError({ reason: "invalid-input" })),
          );
          const cursor =
            query.cursor === undefined
              ? undefined
              : yield* decodeProjectCursor(query.cursor).pipe(
                  Effect.mapError(() => new FeatureEvidenceError({ reason: "invalid-input" })),
                );
          if (
            cursor !== undefined &&
            (cursor.environmentId !== environmentId ||
              cursor.projectId !== projectId ||
              cursor.workerId !== workerId ||
              (version === "1" && cursor.evidenceVersion !== undefined))
          )
            return yield* new FeatureEvidenceError({ reason: "invalid-input" });
          return yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* current;
                const pruned = yield* events.prunedThroughSequence;
                const coveredAfter =
                  version === "2" ? yield* events.executionEvidenceCoveredAfter : 0;
                const watermark = Math.max(pruned, yield* events.latestApplicationSequence);
                const through = cursor?.throughSequence ?? watermark;
                if (through > watermark || (cursor !== undefined && cursor.afterSequence > through))
                  return yield* new FeatureEvidenceError({ reason: "invalid-input" });
                const page =
                  cursor === undefined ||
                  cursor.metadataVersion !== PROJECT_CURSOR_METADATA_VERSION ||
                  cursor.afterSequence < Math.max(pruned, coveredAfter) ||
                  (version === "2" &&
                    (cursor.evidenceVersion !== "2" || cursor.coveredAfter !== coveredAfter))
                    ? undefined
                    : yield* events.readProjectChanges({
                        projectId,
                        afterSequence: cursor.afterSequence,
                        throughSequence: through,
                        limit: query.limit,
                        ...(version === "2"
                          ? { includeExecutionInvalidations: true as const }
                          : {}),
                        ...(cursor.afterThreadId !== undefined
                          ? { afterThreadId: cursor.afterThreadId }
                          : {}),
                      });
                const resync =
                  page === undefined ||
                  page.resync ||
                  (version === "2" &&
                    cursor?.prunedThrough !== pruned &&
                    !page.more &&
                    page.items.length === 0);
                const acknowledgedFloor = resync ? pruned : cursor?.prunedThrough;
                return yield* decodeProjectChanges({
                  items: resync ? [] : page.items,
                  watermark: resync ? watermark : through,
                  completeness: resync ? "resync-required" : page.more ? "more" : "complete",
                  cursor: yield* encodeProjectCursor({
                    environmentId,
                    projectId,
                    workerId,
                    metadataVersion: PROJECT_CURSOR_METADATA_VERSION,
                    afterSequence: resync ? watermark : page.nextSequence,
                    throughSequence: !resync && page.more ? through : null,
                    ...(version === "2"
                      ? {
                          evidenceVersion: "2" as const,
                          coveredAfter,
                          ...(acknowledgedFloor !== undefined
                            ? { prunedThrough: acknowledgedFloor }
                            : {}),
                        }
                      : {}),
                    ...(!resync && page.nextThreadId !== undefined
                      ? { afterThreadId: page.nextThreadId }
                      : {}),
                  }),
                });
              }),
            )
            .pipe(
              NodeSqliteClient.readOnly,
              Effect.tap(() => current),
              Effect.mapError((cause) =>
                isEvidenceError(cause) ? cause : new FeatureEvidenceError({ reason: "internal" }),
              ),
              Effect.map(freezeDecodedInput),
            );
        }),
      });
    },
  });
});

export const layer = Layer.effect(FeatureEvidenceHost, make).pipe(Layer.provide(NodePath.layer));
