import type {
  PluginOperationError,
  PluginOperationJson,
  PluginOperationScope,
} from "@t3tools/contracts/plugins";
import { FeatureProjectWorkerError } from "@t3tools/plugin-api/feature-project-workers";
import { FeatureResourceError } from "@t3tools/plugin-api/feature-resources";
import {
  FeatureServiceError,
  type FeatureServiceInvocation,
} from "@t3tools/plugin-api/feature-services";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { sameProjectFolders } from "../workspace/WorkspaceFolders.ts";
import type * as CheckoutIdentity from "./FeatureCheckoutIdentity.ts";
import type * as ProjectRepositories from "./FeatureProjectRepositories.ts";
import * as CheckoutGit from "./FeatureCheckoutGit.ts";
import type { ProjectWorkersError, QueryProjectWorker } from "./FeatureProjectWorkers.ts";

type Json = typeof PluginOperationJson.Type;

interface WorkerDiagnostics {
  readonly onWorkerReply?: (tooLarge: boolean) => void;
}

export interface ThreadWorkerQueryInput extends WorkerDiagnostics {
  readonly query: QueryProjectWorker;
  readonly scope: PluginOperationScope;
  readonly projectFolder?: boolean;
  readonly workspaceRoot: string;
  readonly worktreePath: string | null;
  /** Fails unless the project and thread rows still name the checkout this invocation admitted. */
  readonly verifyScope: Effect.Effect<void, PluginOperationError | FeatureServiceError>;
  readonly checkouts: CheckoutIdentity.FeatureCheckoutIdentity["Service"];
  readonly repositories: ProjectRepositories.FeatureProjectRepositories["Service"];
}

// Report only the size diagnostic, after the same checkout checks as a successful
// reply. A plugin can translate the public error before it reaches the host.
const isResourceError = Schema.is(FeatureResourceError);
const deliver = (input: WorkerDiagnostics, result: Result.Result<Json, ProjectWorkersError>) => {
  const cause = Result.isFailure(result) ? result.failure.cause : undefined;
  input.onWorkerReply?.(isResourceError(cause) && cause.code === "output-limit");
  return Effect.fromResult(result);
};

const unavailable = () => new FeatureProjectWorkerError({ reason: "unavailable" });

/** The thread a domain command names, as its command fence records it. */
export interface ThreadRepositoryQueryScope {
  readonly scope: PluginOperationScope;
  readonly workspaceRoot: string;
  readonly worktreePath: string | null;
  readonly verifyScope: ThreadWorkerQueryInput["verifyScope"];
}

/** Reads one repository registered for that thread, with the checks of a thread read. */
export type BindThreadRepositoryQuery = (
  input: ThreadRepositoryQueryScope,
) => (
  workerId: string,
  resourceId: string,
  value: Json,
  repositoryId: string,
) => Effect.Effect<Json, FeatureProjectWorkerError>;

/** A folder of the caller's own that failed its check. Only the first read of it may say so. */
const isUnproven = (error: { readonly reason: string }) => error.reason === "unproven-checkout";

/**
 * Binds a query to the thread's checkout, or to one repository registered for this thread.
 * Authority is checked before the query and again after the reply, so a checkout replaced
 * while the worker ran never yields its result.
 */
export const makeThreadWorkerQuery = (input: ThreadWorkerQueryInput) =>
  Effect.fn("FeatureInvocation.queryProjectWorker")(
    function* (workerId: string, resourceId: string, value: Json, repositoryId?: string) {
      const { query, scope, checkouts, repositories } = input;
      const admitted = input.verifyScope.pipe(Effect.mapError(unavailable));
      const refused = admitted.pipe(
        Effect.andThen(Effect.fail(new FeatureProjectWorkerError({ reason: "unproven-checkout" }))),
      );
      if (repositoryId === undefined) {
        yield* admitted;
        const grant = input.projectFolder
          ? yield* repositories
              .workspaceAccess(scope.projectId, input.worktreePath)
              .pipe(Effect.catchIf(isUnproven, () => refused))
          : undefined;
        if (grant !== undefined && grant.checkout === undefined) {
          // A plain project folder has no Git checkout to capture. Its grant proves the folder instead.
          const verify = grant.verify.pipe(Effect.andThen(admitted));
          const result = yield* Effect.result(
            query(
              scope.projectId,
              input.worktreePath,
              workerId,
              resourceId,
              value,
              undefined,
              verify,
            ).pipe(
              Effect.provideService(CheckoutGit.InvocationScope, {
                verify,
                association: { threadId: scope.threadId },
              }),
            ),
          );
          yield* verify;
          return yield* deliver(input, result);
        }
        const checkout = yield* checkouts
          .capture(input.worktreePath ?? input.workspaceRoot)
          .pipe(
            Effect.catchIf(isUnproven, () =>
              repositories
                .ownsThreadCheckout(
                  { projectId: scope.projectId, workspaceRoot: input.workspaceRoot },
                  input.worktreePath,
                )
                .pipe(Effect.flatMap((owned) => (owned ? refused : Effect.fail(unavailable())))),
            ),
          );
        const verify = checkouts
          .verify(checkout)
          .pipe(Effect.andThen(grant?.verify ?? Effect.void), Effect.andThen(admitted));
        const result = yield* Effect.result(
          query(
            scope.projectId,
            input.worktreePath,
            workerId,
            resourceId,
            value,
            undefined,
            verify,
          ).pipe(
            Effect.provideService(CheckoutGit.InvocationScope, {
              verify,
              association: { threadId: scope.threadId },
              checkout,
            }),
          ),
        );
        yield* verify;
        return yield* deliver(input, result);
      }
      // Without a well-formed id the host would list every repository, which selects none.
      if (typeof repositoryId !== "string") return yield* unavailable();
      const select = admitted.pipe(
        Effect.andThen(
          repositories.threadRepositories({
            scope,
            repositoryId,
            threadCheckoutOnly: false,
            projectFolder: input.projectFolder === true,
          }),
        ),
      );
      const [repository] = yield* select.pipe(Effect.catchIf(isUnproven, () => refused));
      if (repository === undefined) return yield* unavailable();
      const verify = Effect.gen(function* () {
        const [after] = yield* select;
        yield* admitted;
        if (after?.root !== repository.root) return yield* unavailable();
      });
      const result = yield* Effect.result(
        query(
          scope.projectId,
          input.worktreePath,
          workerId,
          resourceId,
          value,
          repository.root,
          verify,
          repository.sourceRoot,
        ).pipe(
          Effect.provideService(CheckoutGit.InvocationScope, {
            verify,
            association: { threadId: scope.threadId, repositoryId: repository.projectRepositoryId },
          }),
        ),
      );
      yield* verify;
      return yield* deliver(input, result);
    },
    Effect.mapError((error) =>
      error._tag === "FeatureProjectWorkerError" ? error : unavailable(),
    ),
  );

export interface ProjectWorkerQueryInput extends WorkerDiagnostics {
  readonly query: QueryProjectWorker;
  /** The project row this invocation admitted. */
  readonly project: ProjectStore.ProjectRow;
  /**
   * Returns the current project row, or fails unless it is still the admitted, unarchived project
   * at the same root and the activation is still current.
   */
  readonly verifyProject: Effect.Effect<ProjectStore.ProjectRow, FeatureServiceError>;
  readonly checkouts: CheckoutIdentity.FeatureCheckoutIdentity["Service"];
  readonly repositories: ProjectRepositories.FeatureProjectRepositories["Service"];
  /** Set for a release that declares `projectFolder`. */
  readonly withholdOthers?: boolean;
}

type ProjectWorkerQueries = Required<
  Pick<
    FeatureServiceInvocation["Service"],
    "queryProjectRoot" | "readProjectRepositories" | "queryProjectRepository"
  >
>;

const serviceUnavailable = () => new FeatureServiceError({ reason: "unavailable" });
const isServiceError = Schema.is(FeatureServiceError);

/**
 * Project-scoped worker reads for an operation without a thread. Authority comes from the project
 * row and its registered repositories, never from a thread. Each read is checked before the query
 * and again after the reply, so a root or repository replaced while the worker ran yields nothing.
 */
export const makeProjectWorkerQueries = (input: ProjectWorkerQueryInput): ProjectWorkerQueries => {
  const { query, project, verifyProject, checkouts, repositories } = input;
  const readRepositories = Effect.fn("FeatureServiceInvocation.readRepositories")(function* (
    repositoryId?: string,
  ) {
    const before = yield* verifyProject;
    const listed = yield* repositories.projectRepositories(
      before,
      repositoryId,
      input.withholdOthers,
    );
    const after = yield* verifyProject;
    if (!sameProjectFolders(before.trackedFolders, after.trackedFolders)) {
      return yield* serviceUnavailable();
    }
    return listed;
  });
  const refused = verifyProject.pipe(
    Effect.andThen(Effect.fail(new FeatureServiceError({ reason: "unproven-checkout" }))),
  );
  const sealed = Effect.mapError((error: { readonly _tag: string }) =>
    isServiceError(error) ? error : serviceUnavailable(),
  );
  const queryProjectRoot = Effect.fn("FeatureServiceInvocation.queryProjectRoot")(function* (
    workerId: string,
    resourceId: string,
    value: Json,
  ) {
    yield* verifyProject;
    const grant = input.withholdOthers
      ? yield* repositories
          .workspaceAccess(project.projectId, null)
          .pipe(Effect.catchIf(isUnproven, () => refused))
      : undefined;
    const checkout = yield* checkouts
      .capture(project.workspaceRoot)
      .pipe(Effect.catchIf(isUnproven, () => refused));
    const verify = checkouts
      .verify(checkout)
      .pipe(
        Effect.andThen(grant?.verify ?? Effect.void),
        Effect.andThen(Effect.asVoid(verifyProject)),
      );
    const result = yield* Effect.result(
      query(project.projectId, null, workerId, resourceId, value, undefined, verify).pipe(
        Effect.provideService(CheckoutGit.InvocationScope, { verify, association: {}, checkout }),
      ),
    );
    yield* verify;
    return yield* deliver(input, result);
  }, sealed);
  const readProjectRepositories = readRepositories().pipe(
    Effect.map((listed) =>
      Object.freeze(
        Object.assign(
          listed.map(({ id, name, checkoutUnavailable }) =>
            // A name that looks like a path would disclose the checkout location.
            Object.freeze({
              id,
              name: /[/\\]/.test(name) ? "Repository" : name,
              ...(checkoutUnavailable && { checkoutUnavailable }),
            }),
          ),
          listed.incomplete ? { incomplete: true } : {},
        ),
      ),
    ),
    Effect.mapError(serviceUnavailable),
  );
  const queryProjectRepository = Effect.fn("FeatureServiceInvocation.queryProjectRepository")(
    function* (workerId: string, resourceId: string, value: Json, repositoryId: string) {
      // Without a well-formed id the host would list every repository, which selects none.
      if (typeof repositoryId !== "string") return yield* serviceUnavailable();
      const [repository] = yield* readRepositories(repositoryId).pipe(
        Effect.catchIf(isUnproven, () => refused),
      );
      if (repository === undefined) return yield* serviceUnavailable();
      const verify = Effect.gen(function* () {
        const [after] = yield* readRepositories(repositoryId);
        if (after?.root !== repository.root) return yield* serviceUnavailable();
      });
      const result = yield* Effect.result(
        query(project.projectId, null, workerId, resourceId, value, repository.root, verify).pipe(
          Effect.provideService(CheckoutGit.InvocationScope, {
            verify,
            association: { repositoryId },
          }),
        ),
      );
      yield* verify;
      return yield* deliver(input, result);
    },
    sealed,
  );
  return { queryProjectRoot, readProjectRepositories, queryProjectRepository };
};

/**
 * The host lists the folder itself: a worker reads by path, so it would see what T3 withholds.
 */
export const makeProjectFolderRead = (
  input: Pick<ProjectWorkerQueryInput, "verifyProject" | "repositories">,
): Required<Pick<FeatureServiceInvocation["Service"], "readProjectFolder">> => ({
  readProjectFolder: Effect.gen(function* () {
    const observedAt = DateTime.formatIso(yield* DateTime.now);
    const before = yield* input.verifyProject;
    const { files, repositories, truncated, partial } =
      yield* input.repositories.projectFolder(before);
    const after = yield* input.verifyProject;
    if (!sameProjectFolders(before.trackedFolders, after.trackedFolders)) {
      return yield* serviceUnavailable();
    }
    return Object.freeze({
      files: Object.freeze(files.map((file) => Object.freeze(file))),
      repositories: Object.freeze(repositories.map((entry) => Object.freeze(entry))),
      truncated,
      partial,
      observedAt,
    });
  }).pipe(Effect.mapError(serviceUnavailable)),
});

type ProjectWorktreeQueries = Required<
  Pick<FeatureServiceInvocation["Service"], "readProjectWorktrees" | "queryProjectWorktree">
>;

/**
 * Reads of Git worktrees linked to the project's repositories, with the same checks around each
 * read as `makeProjectWorkerQueries`. A folder untracked during a read withdraws its worktrees.
 */
export const makeProjectWorktreeQueries = (
  input: Omit<ProjectWorkerQueryInput, "checkouts">,
): ProjectWorktreeQueries => {
  const { query, project, verifyProject, repositories } = input;
  const readWorktrees = Effect.fn("FeatureServiceInvocation.readWorktrees")(function* (
    worktreeId?: string,
  ) {
    const before = yield* verifyProject;
    const inventory = yield* repositories.projectWorktrees(before, worktreeId);
    const after = yield* verifyProject;
    if (!sameProjectFolders(before.trackedFolders, after.trackedFolders)) {
      return yield* serviceUnavailable();
    }
    return inventory;
  });
  const readProjectWorktrees = Effect.gen(function* () {
    const observedAt = DateTime.formatIso(yield* DateTime.now);
    const { worktrees, truncated, partial } = yield* readWorktrees();
    return Object.freeze({
      worktrees: Object.freeze(
        worktrees.map(({ id, repositoryId, name, branch, head, branchUnknown }) =>
          Object.freeze({
            id,
            repositoryId,
            name,
            branch,
            head,
            ...(branchUnknown && { branchUnknown }),
          }),
        ),
      ),
      truncated,
      partial,
      observedAt,
    });
  }).pipe(Effect.mapError(serviceUnavailable));
  const queryProjectWorktree = Effect.fn("FeatureServiceInvocation.queryProjectWorktree")(
    function* (workerId: string, resourceId: string, value: Json, worktreeId: string) {
      // Without a well-formed id the host would list every worktree, which selects none.
      if (typeof worktreeId !== "string") return yield* serviceUnavailable();
      const [worktree] = (yield* readWorktrees(worktreeId)).worktrees;
      if (worktree === undefined) return yield* serviceUnavailable();
      const verify = Effect.gen(function* () {
        const [after] = (yield* readWorktrees(worktreeId)).worktrees;
        if (after?.root !== worktree.root) return yield* serviceUnavailable();
      });
      const result = yield* Effect.result(
        query(
          project.projectId,
          null,
          workerId,
          resourceId,
          value,
          worktree.root,
          verify,
          worktree.sourceRoot,
        ).pipe(
          Effect.provideService(CheckoutGit.InvocationScope, {
            verify,
            association: { repositoryId: worktree.repositoryId, worktreeId },
          }),
        ),
      );
      yield* verify;
      const reply = yield* deliver(input, result);
      // A thread cannot resolve an opaque worktree id to a path to verify a worker's checkout claim.
      if (
        reply &&
        typeof reply === "object" &&
        "checkoutPath" in reply &&
        reply.checkoutPath !== worktree.root
      )
        return yield* serviceUnavailable();
      return reply;
    },
    Effect.mapError(serviceUnavailable),
  );
  return { readProjectWorktrees, queryProjectWorktree };
};
