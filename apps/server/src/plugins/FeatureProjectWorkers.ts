import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PluginOperationJson } from "@t3tools/contracts/plugins";
import type { FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import { FeatureEvidenceError, FeatureProjectEvidence } from "@t3tools/plugin-api/feature-evidence";
import {
  FeatureProjectStorage,
  FeatureProjectStorageError,
  FeatureProjectStorageWriter,
} from "@t3tools/plugin-api/feature-project-storage";
import {
  FeatureProjectWorker,
  FeatureProjectWorkerError,
  FeatureProjectWorkerResources,
  type FeatureCheckoutBytesQuery,
  type FeatureCheckoutExclusionsQuery,
  type FeatureCheckoutSearchQuery,
  type FeatureProjectMemberPage,
  type FeatureProjectMemberQuery,
  type FeatureProjectWorkerImplementation,
  type FeatureProjectWorktreePage,
  type FeatureProjectWorktreeQuery,
} from "@t3tools/plugin-api/feature-project-workers";
import { FeatureResourceError } from "@t3tools/plugin-api/feature-resources";
import {
  FeatureServiceError,
  FeatureServiceInvocation,
  FeatureServices,
} from "@t3tools/plugin-api/feature-services";
import { FeatureState } from "@t3tools/plugin-api/feature-state";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import { holdsServerInternalPaths } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { forkParked } from "../serverActivation.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import type * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import type * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import { sameProjectFolders } from "../workspace/WorkspaceFolders.ts";
import * as CheckoutGit from "./FeatureCheckoutGit.ts";
import { admitSearch } from "./FeatureCheckoutSearch.ts";
import * as CheckoutIdentity from "./FeatureCheckoutIdentity.ts";
import * as EvidenceHost from "./FeatureEvidenceHost.ts";
import * as ProjectRepositories from "./FeatureProjectRepositories.ts";
import {
  ProjectStorageWorker,
  trackCommitsByOwner,
  unavailableProjectStorage,
  type ProjectStorageBinding,
} from "./FeatureProjectStorageStore.ts";
import * as WorkerResources from "./FeatureWorkerResources.ts";
import {
  prepareWorkerCache,
  removeDeletedProjectCaches,
  removeProjectCaches,
  removeWorkerCache,
  type WorkerCache,
} from "./featureWorkerCache.ts";
import { readProjectWorktrees } from "./featureWorktreeInventory.ts";
import { makeWorkerQueryChannel } from "./workerQueryChannel.ts";

type Json = typeof PluginOperationJson.Type;

export interface ProjectWorkerStatus {
  readonly pluginId: string;
  readonly workerId: string;
  readonly projectId: ProjectId;
  readonly generation: string;
  readonly attempt: number;
  readonly status: "running" | "retrying" | "failed" | "stopped";
  readonly reason?:
    | "exited"
    | "failure"
    | "deleted"
    | "archived"
    | "workspace-changed"
    | "unloaded";
}

export interface ProjectWorkersRegistration extends FeaturePluginIdentity {
  readonly workers: ReadonlyArray<FeatureProjectWorkerImplementation>;
  readonly projectFolder?: boolean;
  readonly checkoutExclusions?: boolean;
  readonly latestCompaction?: boolean;
  /** Verified resource root; this release's files are under its `featureResourceDirectory`. */
  readonly resourceRoot: string | undefined;
  readonly state: FeatureState["Service"];
  readonly projectStorage?: ProjectStorageBinding;
  readonly services?: FeatureServices["Service"];
  readonly evidence?: Pick<EvidenceHost.FeatureEvidenceHost["Service"], "bindProject">;
  /** Release the supervisor only once the plugin has activated successfully. */
  readonly awaitReady?: Effect.Effect<void>;
  readonly isCurrent: () => boolean;
}

export class ProjectWorkersError extends Schema.TaggedError<
  ProjectWorkersError,
  { readonly brand: unique symbol }
>()("ProjectWorkersError", {
  reason: Schema.Literals(["duplicate", "unavailable", "storage"]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {}
class WorkerCallbackError extends Schema.TaggedError<
  WorkerCallbackError,
  { readonly brand: unique symbol }
>()("WorkerCallbackError", { cause: Schema.Defect() }) {}

type VerifyCheckout = Effect.Effect<void, { readonly _tag: string }>;

type QueryEntry = (
  resourceId: string,
  worktreePath: string | null,
  input: Json,
  repositoryRoot?: string,
  verifyCheckout?: VerifyCheckout,
  sourceRoot?: string,
) => Effect.Effect<Json, FeatureResourceError>;

/** Runs a project worker query. Byte reads require the caller's ongoing checkout authorization. */
export type QueryProjectWorker = (
  projectId: ProjectId,
  worktreePath: string | null,
  workerId: string,
  resourceId: string,
  input: Json,
  repositoryRoot?: string,
  verifyCheckout?: VerifyCheckout,
  sourceRoot?: string,
) => Effect.Effect<Json, ProjectWorkersError>;

export class FeatureProjectWorkers extends Context.Service<
  FeatureProjectWorkers,
  {
    readonly register: (
      input: ProjectWorkersRegistration,
    ) => Effect.Effect<QueryProjectWorker, ProjectWorkersError, Scope.Scope>;
    readonly statuses: () => ReadonlyArray<ProjectWorkerStatus>;
  }
>()("t3/plugins/FeatureProjectWorkers") {}

const encodeIdentity = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const CacheRoot = Context.Reference<string | undefined>(
  "t3/plugins/FeatureProjectWorkers/CacheRoot",
  { defaultValue: () => undefined },
);
/** T3's file index by checkout root. Without it, every read is `unavailable`. */
export const CheckoutFiles = Context.Reference<
  WorkspaceEntries.WorkspaceEntries["Service"]["readIndexedFiles"] | undefined
>("t3/plugins/FeatureProjectWorkers/CheckoutFiles", { defaultValue: () => undefined });
export const CheckoutBytes = Context.Reference<
  WorkspaceFileSystem.WorkspaceFileSystem["Service"]["readCheckoutBytes"] | undefined
>("t3/plugins/FeatureProjectWorkers/CheckoutBytes", { defaultValue: () => undefined });
const isProjectWorkersError = Schema.is(ProjectWorkersError);
const isProjectWorkerError = Schema.is(FeatureProjectWorkerError);
const normalizeError = (cause: unknown) =>
  isProjectWorkersError(cause) ? cause : new ProjectWorkersError({ reason: "storage", cause });

const sameWorktreePage = (
  before: Effect.Success<ReturnType<typeof readProjectWorktrees>>,
  after: Effect.Success<ReturnType<typeof readProjectWorktrees>>,
) =>
  before.complete === after.complete &&
  before.nextThreadId === after.nextThreadId &&
  before.rows.length === after.rows.length &&
  before.rows.every((row, i) => {
    const next = after.rows[i]!;
    return (
      next.threadId === row.threadId &&
      next.worktreePath === row.worktreePath &&
      next.archived === row.archived &&
      next.branch === row.branch
    );
  });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const path = yield* Path.Path;
  const files = yield* Effect.context<FileSystem.FileSystem | Path.Path | Digest.Digest>();
  const random = yield* SecureRandom.SecureRandom;
  const resources = yield* WorkerResources.FeatureWorkerResources;
  const repositories = yield* ProjectRepositories.FeatureProjectRepositories;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* identity.getEnvironmentId;
  const configuredRoot = yield* CacheRoot;
  const checkoutFiles = yield* CheckoutFiles;
  const checkoutBytes = yield* CheckoutBytes;
  const checkoutIdentity = Option.getOrUndefined(
    yield* Effect.serviceOption(CheckoutIdentity.FeatureCheckoutIdentity),
  );
  const checkoutGit = Option.getOrUndefined(
    yield* Effect.serviceOption(CheckoutGit.FeatureCheckoutGit),
  );
  const configuration = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const holdsServerFiles = (folder: string) =>
    Option.isSome(configuration)
      ? holdsServerInternalPaths(configuration.value, folder)
      : Effect.succeed(true);
  const cacheRoot =
    configuredRoot ??
    (Option.isSome(configuration)
      ? path.join(configuration.value.stateDir, "plugin-project-cache")
      : undefined);
  if (cacheRoot === undefined) return yield* new ProjectWorkersError({ reason: "unavailable" });
  const registrations = new Map<string, () => ReadonlyArray<ProjectWorkerStatus>>();
  // Owned here, not by a registration, so a worker of a plugin that is turned on again never runs
  // beside its predecessor's write.
  const commits = trackCommitsByOwner();
  // Later events start after the watermark, so no change falls between the list and the stream.
  const readProjects = sql
    .withTransaction(
      Effect.gen(function* () {
        const watermark = Math.max(
          yield* events.latestEvidenceSequence,
          yield* events.prunedThroughSequence,
        );
        return { watermark, projects: yield* projects.list({ includeDeleted: true }) };
      }),
    )
    .pipe(NodeSqliteClient.readOnly);

  // Each registration below cleans up its own plugin. This covers plugins that are not loaded,
  // and a removal that a stopped server left unfinished.
  const removeCaches = (projectIds: ReadonlyArray<ProjectId>) =>
    Effect.suspend(() =>
      removeDeletedProjectCaches({ cacheRoot, projectIds, loaded: registrations.keys() }),
    ).pipe(Effect.provide(files));
  yield* forkParked(
    Effect.gen(function* () {
      const snapshot = yield* readProjects;
      yield* removeCaches(
        snapshot.projects.flatMap((project) =>
          project.deletedAt === null ? [] : [project.projectId],
        ),
      );
      yield* events
        .streamProjectedApplicationEvents({
          afterSequence: snapshot.watermark,
          filter: (event) => "aggregateKind" in event && event.type === "project.deleted",
          project: (event) => ({
            sequence: event.sequence,
            projectId: "aggregateKind" in event ? ProjectId.make(event.aggregateId) : undefined,
          }),
        })
        .pipe(
          Stream.runForEach(({ projectId }) =>
            projectId === undefined ? Effect.void : removeCaches([projectId]),
          ),
        );
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Deleted project cache cleanup stopped", { cause }),
      ),
    ),
  );

  const register = Effect.fn("FeatureProjectWorkers.register")(function* (
    input: ProjectWorkersRegistration,
  ) {
    if (
      !input.evidence &&
      input.workers.some((worker) => worker.declaration.evidence !== undefined)
    )
      return yield* new ProjectWorkersError({ reason: "unavailable" });
    if (
      (checkoutBytes === undefined || checkoutIdentity === undefined) &&
      input.workers.some(({ declaration }) =>
        declaration.resources?.some(({ protocol }) => protocol === "query-v3"),
      )
    )
      return yield* new ProjectWorkersError({ reason: "unavailable" });
    const storage = input.projectStorage ?? unavailableProjectStorage;
    const services =
      input.services ??
      FeatureServices.of({
        resolve: Effect.fn("FeatureProjectWorkers.undeclaredService")(() =>
          Effect.fail(new FeatureServiceError({ reason: "undeclared" })),
        ),
      });
    const owner = yield* Effect.scope;
    const parent = yield* Scope.fork(owner, "sequential");
    let live = true;
    const isLive = () => live && owner.state._tag !== "Closed" && parent.state._tag !== "Closed";
    const initialProjects = yield* Deferred.make<void>();
    // What plugins are told. Unlike `initialProjects`, it waits for each worker's run to begin.
    const projectsStarted = yield* Deferred.make<void, FeatureProjectWorkerError>();
    const endStartup = Deferred.fail(
      projectsStarted,
      new FeatureProjectWorkerError({ reason: "unavailable" }),
    );
    /** Workers of the startup snapshot that have not begun, been refused or been given up. */
    const awaited = new Set<string>();
    let gaveUp = false;
    const settleStartup = (key?: string, outcome: "settled" | "gave-up" = "settled") =>
      Effect.suspend(() => {
        if (key !== undefined && !awaited.delete(key)) return Effect.void;
        if (outcome === "gave-up") gaveUp = true;
        if (awaited.size > 0) return Effect.void;
        return gaveUp ? endStartup : Deferred.succeed(projectsStarted, undefined);
      });
    type Entry = {
      project: ProjectStore.ProjectRow;
      readonly scope: Scope.Closeable;
      cache?: WorkerCache;
      active: boolean;
      generation: string;
      status: ProjectWorkerStatus;
      readonly bound: Deferred.Deferred<void>;
      /** An earlier attempt's COMMIT has not settled, so this worker has not started. */
      readonly isHeld: () => boolean;
      query?: QueryEntry;
    };
    const entries = new Map<string, Entry>();
    yield* Effect.acquireRelease(
      Effect.suspend(() => {
        if (!isLive()) return Effect.fail(new ProjectWorkersError({ reason: "unavailable" }));
        if (registrations.has(input.pluginId))
          return Effect.fail(new ProjectWorkersError({ reason: "duplicate" }));
        registrations.set(input.pluginId, () => [...entries.values()].map((entry) => entry.status));
        return Effect.void;
      }),
      () =>
        Effect.sync(() => {
          live = false;
          registrations.delete(input.pluginId);
        }).pipe(Effect.andThen(Deferred.succeed(initialProjects, undefined))),
    ).pipe(Scope.provide(parent));
    const closeEntry = Effect.fn("FeatureProjectWorkers.closeEntry")(function* (
      entry: Entry,
      reason: NonNullable<ProjectWorkerStatus["reason"]>,
    ) {
      entry.active = false;
      entry.status = { ...entry.status, status: "stopped", reason };
      yield* Scope.close(entry.scope, Exit.void);
    });

    const prepared = new Map<string, WorkerResources.PreparedWorkerResources>();
    yield* Effect.gen(function* () {
      for (const worker of input.workers) {
        const declared = worker.declaration.resources !== undefined;
        if (declared && input.resourceRoot === undefined)
          return yield* new ProjectWorkersError({ reason: "unavailable" });
        prepared.set(
          worker.declaration.localId,
          yield* resources
            .prepare(input, worker.declaration, input.resourceRoot ?? cacheRoot)
            .pipe(
              Effect.mapError((cause) => new ProjectWorkersError({ reason: "unavailable", cause })),
            ),
        );
      }
    }).pipe(
      Scope.provide(parent),
      Effect.onError((cause) => Scope.close(parent, Exit.failCause(cause))),
    );
    if (!isLive()) return yield* new ProjectWorkersError({ reason: "unavailable" });
    const workerScope = yield* Scope.fork(parent, "parallel");

    const start = Effect.fn("FeatureProjectWorkers.start")(function* (
      project: ProjectStore.ProjectRow,
      worker: FeatureProjectWorkerImplementation,
    ) {
      if (!isLive()) return;
      const declaration = worker.declaration;
      const workerId = yield* encodeIdentity([input.pluginId, declaration.localId]);
      const ownCommits = commits.forOwner(
        yield* encodeIdentity([input.pluginId, project.projectId, declaration.localId]),
      );
      const scope = yield* Scope.fork(workerScope, "sequential");
      const initial = yield* random.uuidV4();
      const entry: Entry = {
        project,
        scope,
        bound: yield* Deferred.make<void>(),
        isHeld: ownCommits.pending,
        active: true,
        generation: initial,
        status: {
          pluginId: input.pluginId,
          workerId: declaration.localId,
          projectId: project.projectId,
          generation: initial,
          attempt: 0,
          status: ownCommits.pending() ? "retrying" : "running",
        },
      };
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          entry.active = false;
          delete entry.query;
          if (entry.status.status !== "stopped")
            entry.status = { ...entry.status, status: "stopped", reason: "unloaded" };
        }).pipe(Effect.andThen(Deferred.succeed(entry.bound, undefined))),
      );
      const key = yield* encodeIdentity([project.projectId, declaration.localId]);
      entries.set(key, entry);

      const execute = Effect.gen(function* () {
        const attempts = declaration.restart?.attempts ?? 2;
        for (let attempt = 0; attempt <= attempts; attempt++) {
          if (ownCommits.pending())
            yield* Effect.logWarning("Project worker waits for an earlier save before it starts", {
              pluginId: input.pluginId,
              workerId: declaration.localId,
              projectId: project.projectId,
              attempt,
            });
          yield* ownCommits.settled;
          if (!isLive() || !entry.active || !input.isCurrent()) break;
          entry.generation = yield* random.uuidV4();
          const generation = entry.generation;
          const closed = yield* Deferred.make<void>();
          let running = true;
          const isCurrent = () =>
            running &&
            isLive() &&
            entry.active &&
            entry.generation === generation &&
            input.isCurrent();
          const current = Effect.gen(function* () {
            if (!isCurrent()) return false;
            const latest = yield* projects.get(project.projectId);
            if (!isCurrent()) return false;
            if (Option.isNone(latest)) {
              entry.active = false;
              entry.status = { ...entry.status, status: "stopped", reason: "deleted" };
              return false;
            }
            return (
              latest.value.workspaceRoot === project.workspaceRoot &&
              latest.value.createdAt === project.createdAt &&
              sameProjectFolders(latest.value.trackedFolders, project.trackedFolders) &&
              (declaration.includeArchived === true || latest.value.archivedAt === null)
            );
          });
          const logAdmissionError = (error: { readonly _tag: string }) =>
            Effect.logDebug("Project worker admission failed", { errorType: error._tag });
          // Inventory and binding share the worker's retry budget. A failed attempt must
          // leave the startup barrier pending until a run begins or the last attempt fails.
          const run = Effect.gen(function* () {
            const isLimited = (inventory: ProjectRepositories.ProjectInventory) =>
              inventory.repositories.some((row) => row.checkoutUnavailable);
            const bindCache = (inventory: ProjectRepositories.ProjectInventory) =>
              prepareWorkerCache({
                cacheRoot,
                pluginId: input.pluginId,
                projectId: project.projectId,
                workerLocalId: declaration.localId,
                workspaceRoot: project.workspaceRoot,
                projectCreatedAt: project.createdAt,
                workerVersion: declaration.version,
                checkoutIds: inventory.checkoutIds,
              }).pipe(
                Effect.map((cache) => ({ ...inventory, cache: Object.freeze({ ...cache }) })),
                Effect.provide(files),
              );
            // Repositories, checks, checkout IDs and the cache revision are replaced together.
            let binding = yield* bindCache(
              yield* repositories.projectInventory(entry.project, input.projectFolder),
            );
            entry.cache = binding.cache;
            // A main folder repaired after this generation bound is admitted by its next process.
            const admitProcess = Effect.gen(function* () {
              if (binding.primaryMissing || isLimited(binding)) {
                const inventory = yield* repositories.projectInventory(entry.project, true);
                if (binding.primaryMissing && inventory.primaryMissing)
                  return yield* binding.verify;
                if (isLimited(inventory) || !isCurrent())
                  return yield* new FeatureProjectWorkerError({ reason: "unavailable" });
                const next = yield* bindCache(inventory);
                if (!isCurrent())
                  return yield* new FeatureProjectWorkerError({ reason: "unavailable" });
                binding = next;
                entry.cache = next.cache;
              }
              if (input.projectFolder) yield* binding.verify;
            });
            if (input.projectFolder) {
              yield* binding.verify;
              if (!(yield* current))
                return yield* new FeatureProjectWorkerError({ reason: "unavailable" });
            }
            if (!isCurrent())
              return yield* new FeatureProjectWorkerError({ reason: "unavailable" });
            const readWorktrees = Effect.fn("FeatureProjectWorker.worktrees")(
              function* (query: FeatureProjectWorktreeQuery | FeatureProjectMemberQuery) {
                if (!(yield* current))
                  return yield* new FeatureProjectWorkerError({ reason: "unavailable" });
                const readPage = readProjectWorktrees(project.projectId, query).pipe(
                  Effect.provideService(SqlClient.SqlClient, sql),
                );
                const page = yield* readPage;
                const position = {
                  complete: page.complete,
                  ...(page.nextThreadId === undefined ? {} : { nextThreadId: page.nextThreadId }),
                };
                if (query.checkouts === false) {
                  if (!(yield* current))
                    return yield* new FeatureProjectWorkerError({ reason: "unavailable" });
                  return {
                    items: page.rows.map(({ threadId, archived }) => ({ threadId, archived })),
                    ...position,
                  };
                }
                const bindings = yield* binding.checkouts(page.rows.map((row) => row.worktreePath));
                if (input.projectFolder && !sameWorktreePage(page, yield* readPage)) {
                  return yield* new FeatureProjectWorkerError({ reason: "unavailable" });
                }
                if (!(yield* current))
                  return yield* new FeatureProjectWorkerError({ reason: "unavailable" });
                return {
                  items: page.rows.map((row) => {
                    const repositories = bindings.get(row.worktreePath);
                    return input.projectFolder && !repositories
                      ? {
                          threadId: row.threadId,
                          archived: row.archived,
                          checkoutUnavailable: true as const,
                          worktreePath: null,
                          branch: null,
                          repositories: [],
                        }
                      : { ...row, repositories: repositories ?? [] };
                  }),
                  ...position,
                };
              },
              Effect.mapError((cause) =>
                isProjectWorkerError(cause)
                  ? cause
                  : new FeatureProjectWorkerError({
                      reason:
                        cause._tag === "FeatureProjectRepositoryError" ? "unavailable" : "storage",
                    }),
              ),
            );
            function worktrees(
              query: FeatureProjectMemberQuery,
            ): Effect.Effect<FeatureProjectMemberPage, FeatureProjectWorkerError>;
            function worktrees(
              query: FeatureProjectWorktreeQuery,
            ): Effect.Effect<FeatureProjectWorktreePage, FeatureProjectWorkerError>;
            function worktrees(
              query: FeatureProjectWorktreeQuery | FeatureProjectMemberQuery,
            ): Effect.Effect<
              FeatureProjectMemberPage | FeatureProjectWorktreePage,
              FeatureProjectWorkerError
            > {
              return readWorktrees(query);
            }
            const context: FeatureProjectWorker["Service"] = {
              get project() {
                return Object.freeze({
                  environmentId,
                  projectId: project.projectId,
                  title: entry.project.title,
                  workspaceRoot: project.workspaceRoot,
                  archived: entry.project.archivedAt !== null,
                  repositories: binding.repositories,
                });
              },
              workerId,
              generation,
              get cache() {
                return binding.cache;
              },
              projectsStarted: Deferred.await(projectsStarted),
              worktrees,
            };
            entry.status = { ...entry.status, generation, attempt, status: "running" };
            // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The remote worker's failure ABI is normalized at its host lifetime boundary.
            return yield* worker.run.pipe(
              Effect.mapError((cause) => new WorkerCallbackError({ cause })),
              // From a fiber of its own, so the others hear of this worker once its run is under way.
              (run) => Effect.andThen(Effect.forkChild(settleStartup(key)), run),
              Effect.ensuring(settleStartup(key)),
              Effect.provideService(FeatureProjectWorker, context),
              Effect.provideService(
                FeatureProjectEvidence,
                declaration.evidence === undefined
                  ? EvidenceHost.unavailableProjectEvidence("undeclared")
                  : input.evidence!.bindProject({
                      projectId: project.projectId,
                      ...(input.projectFolder && { workspaceAccess: repositories.workspaceAccess }),
                      workerId,
                      version: declaration.evidence.version,
                      latestCompaction: input.latestCompaction === true,
                      isCurrent: current.pipe(
                        Effect.tapError(logAdmissionError),
                        Effect.mapError(() => new FeatureEvidenceError({ reason: "internal" })),
                      ),
                      awaitClosed: Deferred.await(closed),
                    }),
              ),
              Effect.provideServiceEffect(
                FeatureProjectWorkerResources,
                Effect.map(Effect.scope, (lifetime) => {
                  const bound = prepared.get(declaration.localId)!.bind(
                    context,
                    isCurrent,
                    lifetime,
                    admitProcess.pipe(
                      Effect.tapError(logAdmissionError),
                      Effect.mapError(() => new FeatureResourceError({ code: "unavailable" })),
                    ),
                  );
                  const admitted = current.pipe(
                    Effect.tapError(logAdmissionError),
                    Effect.mapError(() => new FeatureResourceError({ code: "unavailable" })),
                    Effect.flatMap((ok) =>
                      ok ? Effect.void : Effect.fail(new FeatureResourceError({ code: "stale" })),
                    ),
                  );
                  const channel = makeWorkerQueryChannel({
                    owner: lifetime,
                    start: bound.openQuery,
                    limitFor: bound.queryInputLimit,
                    // The root is the one this query was authorized for. The worker never names it.
                    readFilesFor: (resourceId) =>
                      bound.queryReadsFiles(resourceId)
                        ? (worktreePath, repositoryRoot, query, maxPageBytes) =>
                            admitted.pipe(
                              Effect.andThen(
                                checkoutFiles?.(
                                  repositoryRoot ?? worktreePath ?? project.workspaceRoot,
                                  query,
                                  maxPageBytes,
                                ) ?? Effect.succeed({ state: "unavailable" as const }),
                              ),
                              Effect.orElseSucceed(() => ({ state: "unavailable" as const })),
                            )
                        : undefined,
                  });
                  // The project must still be the one this generation bound, before and after.
                  entry.query = Effect.fn("FeatureProjectWorkers.queryCheckout")(
                    function* (
                      resourceId,
                      worktreePath,
                      value,
                      repositoryRoot,
                      verifyCheckout,
                      sourceRoot,
                    ) {
                      yield* admitted;
                      const unavailable = () => new FeatureResourceError({ code: "unavailable" });
                      const grant =
                        input.projectFolder && repositoryRoot === undefined
                          ? yield* repositories
                              .workspaceAccess(project.projectId, worktreePath)
                              .pipe(Effect.mapError(unavailable))
                          : undefined;
                      if (grant) {
                        if (!grant.checkout) return yield* unavailable();
                        yield* admitted;
                      }
                      const checkoutPath = repositoryRoot ?? worktreePath ?? project.workspaceRoot;
                      const useBytes = bound.queryReadsBytes(resourceId);
                      const gitScope = yield* CheckoutGit.InvocationScope;
                      const callerProvesCheckout =
                        gitScope !== undefined &&
                        gitScope.verify === verifyCheckout &&
                        gitScope.checkout?.path === checkoutPath;
                      const checkout =
                        useBytes && checkoutIdentity && !callerProvesCheckout
                          ? yield* checkoutIdentity
                              .capture(checkoutPath)
                              .pipe(Effect.mapError(unavailable))
                          : undefined;
                      const verify = Effect.andThen(
                        verifyCheckout ??
                          (useBytes
                            ? Effect.fail(unavailable())
                            : (gitScope?.verify ?? Effect.void)),
                        grant?.verify ?? Effect.void,
                      ).pipe(
                        Effect.andThen(
                          checkout && checkoutIdentity
                            ? checkoutIdentity.verify(checkout)
                            : Effect.void,
                        ),
                        Effect.andThen(admitted),
                      );
                      const exclusions =
                        input.checkoutExclusions &&
                        input.projectFolder &&
                        bound.queryReadsFiles(resourceId)
                          ? repositories.checkoutExclusions(
                              project.projectId,
                              checkoutPath,
                              sourceRoot ??
                                repositoryRoot ??
                                grant?.sourceRoot ??
                                project.workspaceRoot,
                            )
                          : undefined;
                      const gitRead =
                        gitScope && bound.queryReadsFiles(resourceId)
                          ? checkoutGit?.bind(checkoutPath, {
                              association: gitScope.association,
                              verify: Effect.all(
                                [admitted, gitScope.verify, grant?.verify ?? Effect.void],
                                { discard: true },
                              ),
                            })
                          : undefined;
                      const readExclusions =
                        exclusions &&
                        ((query: FeatureCheckoutExclusionsQuery) =>
                          admitted.pipe(
                            Effect.andThen(exclusions.read(query)),
                            Effect.orElseSucceed(() => ({ state: "unavailable" as const })),
                          ));
                      const readBytes =
                        useBytes && checkoutBytes
                          ? (query: FeatureCheckoutBytesQuery) => checkoutBytes(checkoutPath, query)
                          : undefined;
                      const gone = new Set<string>();
                      const result = yield* channel(
                        resourceId,
                        worktreePath,
                        value,
                        repositoryRoot,
                        readBytes && {
                          verify,
                          read: readBytes,
                          // Only a release that asks for exclusions can be told what T3 withholds.
                          ...(gitRead &&
                            readExclusions && {
                              search: ({ terms }: FeatureCheckoutSearchQuery) =>
                                gitRead.search(terms).pipe(
                                  Effect.zip(holdsServerFiles(checkoutPath)),
                                  Effect.flatMap(([found, holds]) =>
                                    admitSearch(found, readExclusions, readBytes, holds, gone),
                                  ),
                                  Effect.provideService(Path.Path, path),
                                ),
                            }),
                        },
                        readExclusions,
                        verify,
                      ).pipe(Effect.provideService(CheckoutGit.BoundRead, gitRead));
                      if (gitRead && !(yield* gitRead.verify))
                        return yield* new FeatureResourceError({ code: "stale" });
                      if (exclusions) yield* exclusions.verify.pipe(Effect.mapError(unavailable));
                      if (useBytes) yield* verify.pipe(Effect.mapError(unavailable));
                      else if (grant) yield* grant.verify.pipe(Effect.mapError(unavailable));
                      yield* admitted;
                      return result;
                    },
                  );
                  return { open: bound.open, dataPath: bound.dataPath };
                }).pipe(Effect.tap(() => Deferred.succeed(entry.bound, undefined))),
              ),
              Effect.provideService(FeatureProjectStorage, storage.reader),
              Effect.provideService(FeatureProjectStorageWriter, storage.writer),
              Effect.provideServiceEffect(
                ProjectStorageWorker,
                Effect.map(Effect.scope, (scope) => ({
                  workerId,
                  generation,
                  projectId: project.projectId,
                  scope,
                  isCurrent: current.pipe(
                    Effect.tapError(logAdmissionError),
                    Effect.mapError(
                      () => new FeatureProjectStorageError({ reason: "unavailable" }),
                    ),
                  ),
                  claimCommit: () => (isCurrent() ? ownCommits.claim() : undefined),
                })),
              ),
              Effect.provideService(FeatureServiceInvocation, {
                scope: { type: "project", environmentId, projectId: project.projectId },
                principal: { workerId, generation },
                pluginId: input.pluginId,
                consumerPluginId: input.pluginId,
              }),
              Effect.provideService(FeatureServices, services),
              Effect.provideService(FeatureState, input.state),
              Effect.ensuring(
                Effect.sync(() => {
                  running = false;
                  delete entry.query;
                }).pipe(
                  Effect.andThen(Deferred.succeed(closed, undefined)),
                  // No new COMMIT can be claimed now. One already claimed counts as before the end.
                  Effect.andThen(
                    ownCommits.settledOrStuck(
                      owner,
                      Effect.logWarning("Project worker ended before its commit settled", {
                        pluginId: input.pluginId,
                        workerId: declaration.localId,
                        projectId: project.projectId,
                      }),
                    ),
                  ),
                ),
              ),
              Effect.scoped,
            );
          });
          const result = yield* Effect.exit(run);
          if (!entry.active || !isLive() || !input.isCurrent()) break;
          const reason = Exit.isSuccess(result) ? "exited" : "failure";
          entry.status = {
            ...entry.status,
            status: attempt < attempts ? "retrying" : "failed",
            reason,
          };
          yield* Effect.logWarning("Feature project worker stopped", {
            pluginId: input.pluginId,
            workerId: declaration.localId,
            projectId: project.projectId,
            attempt,
            reason,
          });
          if (attempt < attempts)
            yield* Effect.sleep(
              Math.min(30_000, (declaration.restart?.delayMs ?? 1_000) * 2 ** attempt),
            );
        }
      });
      yield* execute.pipe(
        Effect.ensuring(Deferred.succeed(entry.bound, undefined)),
        // One the host stopped is settled by whatever stopped it, or replaced by a new entry.
        Effect.ensuring(
          Effect.suspend(() => (entry.active ? settleStartup(key, "gave-up") : Effect.void)),
        ),
        Effect.forkIn(scope),
      );
    });

    const reconcile = Effect.fn("FeatureProjectWorkers.reconcile")(function* (
      projectId: ProjectId,
    ) {
      const project = Option.getOrUndefined(
        yield* projects.get(projectId, { includeDeleted: true }),
      );
      const removed = project === undefined || project.deletedAt !== null;
      for (const worker of input.workers) {
        const key = yield* encodeIdentity([projectId, worker.declaration.localId]);
        const entry = entries.get(key);
        const archived =
          project !== undefined &&
          project.archivedAt !== null &&
          worker.declaration.includeArchived !== true;
        const workspaceChanged =
          entry !== undefined &&
          project !== undefined &&
          (entry.project.workspaceRoot !== project.workspaceRoot ||
            entry.project.createdAt !== project.createdAt);
        const foldersChanged =
          entry !== undefined &&
          project !== undefined &&
          !sameProjectFolders(entry.project.trackedFolders, project.trackedFolders);
        if (
          entry !== undefined &&
          (!entry.active || removed || archived || workspaceChanged || foldersChanged)
        ) {
          yield* closeEntry(
            entry,
            removed ? "deleted" : archived ? "archived" : "workspace-changed",
          );
          entries.delete(key);
          if (workspaceChanged && entry.cache)
            yield* removeWorkerCache(cacheRoot, entry.cache).pipe(Effect.provide(files));
        }
        if (removed || archived) {
          yield* settleStartup(key);
          continue;
        }
        const existing = entries.get(key);
        if (existing === undefined) yield* start(project, worker);
        else existing.project = project;
      }
      if (removed)
        yield* removeProjectCaches({ cacheRoot, pluginId: input.pluginId, projectId }).pipe(
          Effect.provide(files),
        );
    });

    const supervise = Effect.gen(function* () {
      if (input.awaitReady) yield* input.awaitReady;
      const snapshot = yield* readProjects;
      for (const project of snapshot.projects)
        for (const worker of input.workers)
          awaited.add(yield* encodeIdentity([project.projectId, worker.declaration.localId]));
      yield* settleStartup();
      for (const project of snapshot.projects) yield* reconcile(project.projectId);
      yield* Deferred.succeed(initialProjects, undefined);
      yield* events
        .streamProjectedApplicationEvents({
          afterSequence: snapshot.watermark,
          filter: (event) => "aggregateKind" in event && event.aggregateKind === "project",
          project: (event) => ({
            sequence: event.sequence,
            projectId: "aggregateKind" in event ? ProjectId.make(event.aggregateId) : undefined,
          }),
        })
        .pipe(
          Stream.runForEach((event) =>
            event.projectId === undefined ? Effect.void : reconcile(event.projectId),
          ),
        );
    });
    yield* supervise.pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          live = false;
          // First, because closing waits for workers that may be waiting for this.
          yield* endStartup;
          for (const entry of entries.values()) yield* closeEntry(entry, "failure");
          yield* Effect.logWarning("Feature project lifecycle stream failed", {
            pluginId: input.pluginId,
            cause,
          });
        }),
      ),
      Effect.ensuring(Deferred.succeed(initialProjects, undefined)),
      Effect.forkIn(parent),
    );
    // Added last so that it runs first: closing the workers waits for any that wait for this.
    yield* Scope.addFinalizer(parent, endStartup);

    const query: QueryProjectWorker = Effect.fn("FeatureProjectWorkers.query")(function* (
      projectId,
      worktreePath,
      workerId,
      resourceId,
      value,
      repositoryRoot,
      verifyCheckout,
      sourceRoot,
    ) {
      const key = yield* encodeIdentity([projectId, workerId]);
      if (!isLive() || !input.isCurrent())
        return yield* new ProjectWorkersError({ reason: "unavailable" });
      if (!entries.has(key)) yield* Deferred.await(initialProjects);
      const entry = entries.get(key);
      if (entry && !entry.query && !entry.isHeld()) yield* Deferred.await(entry.bound);
      if (!isLive() || !input.isCurrent() || !entry?.active || !entry.query)
        return yield* new ProjectWorkersError({ reason: "unavailable" });
      return yield* entry
        .query(resourceId, worktreePath, value, repositoryRoot, verifyCheckout, sourceRoot)
        .pipe(
          Effect.mapError((cause) => new ProjectWorkersError({ reason: "unavailable", cause })),
        );
    }, Effect.mapError(normalizeError));
    return query;
  }, Effect.mapError(normalizeError));

  return FeatureProjectWorkers.of({
    register,
    statuses: () => [...registrations.values()].flatMap((read) => read()),
  });
});

export const layerFromCacheRoot = (root: string) =>
  Layer.effect(FeatureProjectWorkers, make).pipe(Layer.provide(Layer.succeed(CacheRoot, root)));
export const layer = Layer.effect(FeatureProjectWorkers, make);
