import { ProjectId, ThreadId, type PluginOperationJson } from "@t3tools/contracts";
import type { FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import {
  FeatureProjectWorker,
  FeatureProjectWorkerResources,
  FeatureProjectWorkerError,
  FeatureProjectWorktreeQuery,
  type FeatureProjectWorkerImplementation,
} from "@t3tools/plugin-api/feature-project-workers";
import {
  FeatureProjectStorage,
  FeatureProjectStorageWriter,
  FeatureProjectStorageError,
} from "@t3tools/plugin-api/feature-project-storage";
import { FeatureServiceInvocation, FeatureServices } from "@t3tools/plugin-api/feature-services";
import { FeatureState } from "@t3tools/plugin-api/feature-state";
import { FeatureEvidenceError, FeatureProjectEvidence } from "@t3tools/plugin-api/feature-evidence";
import {
  FeatureResourceError,
  featureResourceDirectory,
} from "@t3tools/plugin-api/feature-resources";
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
import * as Hex from "effect/encoding/Hex";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { sameProjectFolders } from "../workspace/WorkspaceFolders.ts";
import { ProjectStorageWorker, type ProjectStorageBinding } from "./FeatureProjectStorageStore.ts";
import * as WorkerResources from "./FeatureWorkerResources.ts";
import * as EvidenceHost from "./FeatureEvidenceHost.ts";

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

interface Registration extends FeaturePluginIdentity {
  readonly workers: ReadonlyArray<FeatureProjectWorkerImplementation>;
  readonly projectStorage: ProjectStorageBinding;
  readonly services: FeatureServices["Service"];
  readonly state: FeatureState["Service"];
  readonly isCurrent: () => boolean;
  readonly awaitReady?: Effect.Effect<void>;
  readonly evidence?: Pick<
    EvidenceHost.FeatureEvidenceHost["Service"],
    "bindProject" | "bindProjectRepositories"
  >;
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

export type QueryWorker = (
  projectId: ProjectId,
  worktreePath: string | null,
  workerId: string,
  resourceId: string,
  input: typeof PluginOperationJson.Type,
  repositoryRoot?: string,
) => Effect.Effect<typeof PluginOperationJson.Type, ProjectWorkersError>;

export class FeatureProjectWorkers extends Context.Service<
  FeatureProjectWorkers,
  {
    readonly register: (
      input: Registration,
    ) => Effect.Effect<QueryWorker, ProjectWorkersError, Scope.Scope>;
    readonly statuses: () => ReadonlyArray<ProjectWorkerStatus>;
  }
>()("t3/plugins/FeatureProjectWorkers") {}

const decodeWorktreeQuery = Schema.decodeUnknownEffect(FeatureProjectWorktreeQuery);
const encodeIdentity = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeCacheIdentity = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.Union([Schema.String, Schema.Int]))),
);
const decodeWorktrees = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      worktreePath: Schema.NullOr(Schema.String),
      branch: Schema.NullOr(Schema.String),
      archived: Schema.Number,
    }),
  ),
);
const CacheRoot = Context.Reference<string | undefined>(
  "t3/plugins/FeatureProjectWorkers/CacheRoot",
  { defaultValue: () => undefined },
);
const isProjectWorkersError = Schema.is(ProjectWorkersError);
const isProjectWorkerError = Schema.is(FeatureProjectWorkerError);
const normalizeError = (cause: unknown) =>
  isProjectWorkersError(cause) ? cause : new ProjectWorkersError({ reason: "storage", cause });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const resources = yield* WorkerResources.FeatureWorkerResources;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* identity.getEnvironmentId;
  const configuredRoot = yield* CacheRoot;
  const configuration = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const cacheRoot =
    configuredRoot ??
    (Option.isSome(configuration)
      ? path.join(configuration.value.stateDir, "plugin-project-cache")
      : undefined);
  if (cacheRoot === undefined) return yield* new ProjectWorkersError({ reason: "unavailable" });
  const registrations = new Map<string, () => ReadonlyArray<ProjectWorkerStatus>>();

  const register = Effect.fn("FeatureProjectWorkers.register")(function* (input: Registration) {
    const owner = yield* Effect.scope;
    const parent = yield* Scope.fork(owner, "sequential");
    let live = true;
    const isLive = () => live && owner.state._tag !== "Closed" && parent.state._tag !== "Closed";
    const initialProjects = yield* Deferred.make<void>();
    type Entry = {
      project: ProjectStore.ProjectRow;
      readonly workerId: string;
      readonly localId: string;
      readonly scope: Scope.Closeable;
      readonly cacheDirectory: string;
      active: boolean;
      generation: string;
      status: ProjectWorkerStatus;
      readonly bound: Deferred.Deferred<void>;
      query?: ReturnType<WorkerResources.PreparedWorkerResources["bind"]>["query"];
    };
    const entries = new Map<string, Entry>();
    const status = () => [...entries.values()].map((entry) => entry.status);
    yield* Effect.acquireRelease(
      Effect.suspend(() => {
        if (!isLive()) return Effect.fail(new ProjectWorkersError({ reason: "unavailable" }));
        if (registrations.has(input.pluginId))
          return Effect.fail(new ProjectWorkersError({ reason: "duplicate" }));
        registrations.set(input.pluginId, status);
        return Effect.void;
      }),
      () =>
        Effect.sync(() => registrations.delete(input.pluginId)).pipe(
          Effect.andThen(Deferred.succeed(initialProjects, undefined)),
        ),
    ).pipe(Scope.provide(parent));
    const projectDirectory = (projectId: ProjectId) =>
      path.join(cacheRoot, featureResourceDirectory(input.pluginId, projectId));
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
      if (
        input.workers.some((worker) => worker.declaration.evidence !== undefined) &&
        input.evidence === undefined
      )
        return yield* new ProjectWorkersError({ reason: "unavailable" });
      for (const worker of input.workers)
        prepared.set(
          worker.declaration.localId,
          yield* resources.prepare(input, worker.declaration),
        );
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
      const inventory = yield* input.evidence?.bindProjectRepositories(project) ?? Effect.undefined;
      const workerId = yield* encodeIdentity([input.pluginId, declaration.localId]);
      const cacheIdentity = yield* encodeCacheIdentity([
        project.workspaceRoot,
        project.createdAt,
        declaration.version,
      ]);
      const revision = Hex.encode(
        yield* digest.digest(Digest.sha256, new TextEncoder().encode(cacheIdentity)),
      );
      const directory = path.join(
        projectDirectory(project.projectId),
        featureResourceDirectory(declaration.localId, "cache"),
        revision,
      );
      yield* fs.makeDirectory(directory, { recursive: true });
      for (const previous of yield* fs.readDirectory(path.dirname(directory))) {
        if (previous !== revision && /^[a-f0-9]{64}$/.test(previous))
          yield* fs.remove(path.join(path.dirname(directory), previous), {
            recursive: true,
            force: true,
          });
      }
      const scope = yield* Scope.fork(workerScope, "sequential");
      const initial = yield* random.uuidV4();
      const entry: Entry = {
        project,
        workerId,
        localId: declaration.localId,
        scope,
        cacheDirectory: directory,
        bound: yield* Deferred.make<void>(),
        active: true,
        generation: initial,
        status: {
          pluginId: input.pluginId,
          workerId: declaration.localId,
          projectId: project.projectId,
          generation: initial,
          attempt: 0,
          status: "running",
        },
      };
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          entry.active = false;
          if (entry.status.status !== "stopped")
            entry.status = { ...entry.status, status: "stopped", reason: "unloaded" };
        }).pipe(Effect.andThen(Deferred.succeed(entry.bound, undefined))),
      );
      entries.set(yield* encodeIdentity([project.projectId, declaration.localId]), entry);
      const execute = Effect.gen(function* () {
        const attempts = declaration.restart?.attempts ?? 2;
        for (let attempt = 0; attempt <= attempts; attempt++) {
          if (!isLive() || !entry.active || !input.isCurrent()) break;
          entry.generation = yield* random.uuidV4();
          const generation = entry.generation;
          let running = true;
          const closed = yield* Deferred.make<void>();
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
            // A deletion can wake evidence readers before the lifecycle stream closes this entry.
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
          }).pipe(
            Effect.tapError((error) =>
              Effect.logDebug("Project worker state check failed", { errorType: error._tag }),
            ),
            Effect.mapError(() => new FeatureProjectStorageError({ reason: "storage" })),
          );
          const context: FeatureProjectWorker["Service"] = {
            get project() {
              return Object.freeze({
                environmentId,
                projectId: entry.project.projectId,
                title: entry.project.title,
                workspaceRoot: entry.project.workspaceRoot,
                archived: entry.project.archivedAt !== null,
                repositories: inventory?.repositories ?? [],
              });
            },
            workerId,
            generation,
            cache: Object.freeze({ directory, revision, retention: "derived" as const }),
            worktrees: Effect.fn("FeatureProjectWorker.worktrees")(
              function* (input) {
                const query = yield* decodeWorktreeQuery(input).pipe(
                  Effect.tapError((error) =>
                    Effect.logDebug("Invalid project worker worktree query", {
                      issue: error.issue._tag,
                    }),
                  ),
                  Effect.mapError(() => new FeatureProjectWorkerError({ reason: "invalid-input" })),
                );
                if (!(yield* current))
                  return yield* new FeatureProjectWorkerError({ reason: "unavailable" });
                const limit = query.limit ?? 32;
                const rows =
                  yield* sql`SELECT thread_id AS "threadId",json_extract(payload_json,'$.worktreePath') AS "worktreePath",json_extract(payload_json,'$.branch') AS branch, archived_at IS NOT NULL AS archived
                FROM orchestration_v2_projection_threads WHERE project_id=${project.projectId} AND deleted_at IS NULL AND thread_id>${query.afterThreadId ?? ""}
                ORDER BY thread_id LIMIT ${limit + 1}`.pipe(
                    Effect.flatMap(decodeWorktrees),
                    NodeSqliteClient.readOnly,
                  );
                const page = rows.slice(0, limit);
                const checkouts =
                  inventory === undefined
                    ? undefined
                    : yield* inventory.checkouts(page.map((row) => row.worktreePath));
                if (!(yield* current))
                  return yield* new FeatureProjectWorkerError({ reason: "unavailable" });
                const items = page.map((row) => ({
                  ...row,
                  archived: row.archived !== 0,
                  repositories: checkouts?.get(row.worktreePath) ?? [],
                }));
                return {
                  items,
                  complete: rows.length <= limit,
                  ...(rows.length <= limit ? {} : { nextThreadId: items.at(-1)!.threadId }),
                };
              },
              Effect.mapError((cause) =>
                isProjectWorkerError(cause)
                  ? cause
                  : new FeatureProjectWorkerError({ reason: "storage" }),
              ),
            ),
          };
          entry.status = { ...entry.status, generation, attempt, status: "running" };
          const result = yield* Effect.exit(
            // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The remote worker's failure ABI is normalized at its host lifetime boundary.
            worker.run.pipe(
              Effect.mapError((cause) => new WorkerCallbackError({ cause })),
              Effect.provideService(FeatureProjectWorker, context),
              Effect.provideService(
                FeatureProjectEvidence,
                declaration.evidence === undefined
                  ? EvidenceHost.unavailableProjectEvidence("undeclared")
                  : input.evidence!.bindProject({
                      projectId: project.projectId,
                      workerId,
                      version: declaration.evidence.version,
                      isCurrent: current.pipe(
                        Effect.tapError((error) =>
                          Effect.logDebug("Project evidence scope unavailable", {
                            reason: error.reason,
                          }),
                        ),
                        Effect.mapError(() => new FeatureEvidenceError({ reason: "internal" })),
                      ),
                      awaitClosed: Deferred.await(closed),
                    }),
              ),
              Effect.provideServiceEffect(
                FeatureProjectWorkerResources,
                Effect.map(Effect.scope, (owner) => {
                  const bound = prepared.get(declaration.localId)!.bind(context, isCurrent, owner);
                  entry.query = Effect.fn("FeatureProjectWorkers.read")(function* (
                    resourceId: string,
                    worktreePath: string | null,
                    value: typeof PluginOperationJson.Type,
                    repositoryRoot?: string,
                  ) {
                    const valid = current.pipe(
                      Effect.tapError((error) =>
                        Effect.logDebug("Project worker admission failed", {
                          reason: error.reason,
                        }),
                      ),
                      Effect.mapError(() => new FeatureResourceError({ code: "unavailable" })),
                    );
                    if (!(yield* valid)) return yield* new FeatureResourceError({ code: "stale" });
                    const result = yield* bound.query(
                      resourceId,
                      worktreePath,
                      value,
                      repositoryRoot,
                    );
                    if (!(yield* valid)) return yield* new FeatureResourceError({ code: "stale" });
                    return result;
                  });
                  return bound;
                }).pipe(Effect.tap(() => Deferred.succeed(entry.bound, undefined))),
              ),
              Effect.provideService(FeatureProjectStorage, input.projectStorage.reader),
              Effect.provideService(FeatureProjectStorageWriter, input.projectStorage.writer),
              Effect.provideServiceEffect(
                ProjectStorageWorker,
                Effect.map(Effect.scope, (owner) => ({
                  workerId,
                  generation,
                  projectId: project.projectId,
                  scope: owner,
                  isCurrent: current,
                })),
              ),
              Effect.provideService(FeatureServiceInvocation, {
                scope: { type: "project", environmentId, projectId: project.projectId },
                principal: { workerId, generation },
                pluginId: input.pluginId,
                consumerPluginId: input.pluginId,
              }),
              Effect.provideService(FeatureServices, input.services),
              Effect.provideService(FeatureState, input.state),
              Effect.ensuring(
                Effect.sync(() => {
                  running = false;
                  delete entry.query;
                }).pipe(Effect.andThen(Deferred.succeed(closed, undefined))),
              ),
              Effect.scoped,
            ),
          );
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
        Effect.forkIn(scope),
      );
    });
    const reconcile = Effect.fn("FeatureProjectWorkers.reconcile")(function* (
      projectId: ProjectId,
    ) {
      const result = yield* projects.get(projectId, { includeDeleted: true });
      const project = Option.getOrUndefined(result);
      for (const worker of input.workers) {
        const key = yield* encodeIdentity([projectId, worker.declaration.localId]);
        const entry = entries.get(key);
        const removed = project === undefined || project.deletedAt !== null;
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
          if (workspaceChanged)
            yield* fs.remove(entry.cacheDirectory, { recursive: true, force: true });
        }
        if (removed || archived) continue;
        const existing = entries.get(key);
        if (existing === undefined) yield* start(project!, worker);
        else existing.project = project!;
      }
      if (project === undefined || project.deletedAt !== null)
        yield* fs.remove(projectDirectory(projectId), { recursive: true, force: true });
    });
    const supervise = Effect.gen(function* () {
      yield* input.awaitReady ?? Effect.void;
      const snapshot = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const watermark = Math.max(
              yield* events.latestApplicationSequence,
              yield* events.prunedThroughSequence,
            );
            return { watermark, projects: yield* projects.list({ includeDeleted: true }) };
          }),
        )
        .pipe(NodeSqliteClient.readOnly);
      for (const project of snapshot.projects) yield* reconcile(project.projectId);
      yield* Deferred.succeed(initialProjects, undefined);
      yield* events
        .streamProjectedApplicationEvents({
          afterSequence: snapshot.watermark,
          filter: (event) => "aggregateKind" in event,
          project: (event) => ({
            sequence: event.sequence,
            projectId: "aggregateKind" in event ? event.aggregateId : undefined,
          }),
        })
        .pipe(
          Stream.runForEach((event) =>
            event.projectId === undefined ? Effect.void : reconcile(event.projectId),
          ),
        );
    });
    yield* supervise.pipe(
      Effect.catch((cause) =>
        Effect.gen(function* () {
          live = false;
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
    const query: QueryWorker = Effect.fn("FeatureProjectWorkers.query")(function* (
      projectId: ProjectId,
      worktreePath: string | null,
      workerId: string,
      resourceId: string,
      value: typeof PluginOperationJson.Type,
      repositoryRoot?: string,
    ) {
      const key = yield* encodeIdentity([projectId, workerId]).pipe(
        Effect.mapError(normalizeError),
      );
      if (!isLive() || !input.isCurrent())
        return yield* new ProjectWorkersError({ reason: "unavailable" });
      if (!entries.has(key)) yield* Deferred.await(initialProjects);
      const entry = entries.get(key);
      if (entry && !entry.query) yield* Deferred.await(entry.bound);
      if (!isLive() || !input.isCurrent() || !entry?.active || !entry.query)
        return yield* new ProjectWorkersError({ reason: "unavailable" });
      return yield* entry
        .query(resourceId, worktreePath, value, repositoryRoot)
        .pipe(
          Effect.mapError((cause) => new ProjectWorkersError({ reason: "unavailable", cause })),
        );
    });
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
