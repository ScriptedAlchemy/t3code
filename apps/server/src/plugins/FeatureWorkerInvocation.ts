import type {
  PluginOperationError,
  PluginOperationJson,
  PluginOperationScope,
} from "@t3tools/contracts";
import { FeatureProjectWorkerError } from "@t3tools/plugin-api/feature-project-workers";
import {
  FeatureServiceError,
  type FeatureServiceInvocation,
} from "@t3tools/plugin-api/feature-services";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { sameProjectFolders } from "../workspace/WorkspaceFolders.ts";
import type * as CheckoutIdentity from "./FeatureCheckoutIdentity.ts";
import type * as ProjectRepositories from "./FeatureProjectRepositories.ts";
import type { QueryProjectWorker } from "./FeatureProjectWorkers.ts";

type Json = typeof PluginOperationJson.Type;

export interface ThreadWorkerQueryInput {
  readonly query: QueryProjectWorker;
  readonly scope: PluginOperationScope;
  readonly workspaceRoot: string;
  readonly worktreePath: string | null;
  /** Fails unless the project and thread rows still name the checkout this invocation admitted. */
  readonly verifyScope: Effect.Effect<void, PluginOperationError>;
  readonly checkouts: CheckoutIdentity.FeatureCheckoutIdentity["Service"];
  readonly repositories: ProjectRepositories.FeatureProjectRepositories["Service"];
}

const unavailable = () => new FeatureProjectWorkerError({ reason: "unavailable" });

/**
 * Binds a query to the thread's checkout, or to one repository registered for this thread.
 * Authority is checked before the query and again after the reply, so a checkout replaced
 * while the worker ran never yields its result.
 */
export const makeThreadWorkerQuery = (input: ThreadWorkerQueryInput) =>
  Effect.fn("FeatureInvocation.queryProjectWorker")(function* (
    workerId: string,
    resourceId: string,
    value: Json,
    repositoryId?: string,
  ) {
    const { query, scope, checkouts, repositories } = input;
    const admitted = input.verifyScope.pipe(Effect.mapError(unavailable));
    if (repositoryId === undefined) {
      yield* admitted;
      const checkout = yield* checkouts.capture(input.worktreePath ?? input.workspaceRoot);
      const result = yield* query(scope.projectId, input.worktreePath, workerId, resourceId, value);
      yield* admitted;
      yield* checkouts.verify(checkout);
      return result;
    }
    // Without a well-formed id the host would list every repository, which selects none.
    if (typeof repositoryId !== "string") return yield* unavailable();
    const select = admitted.pipe(
      Effect.andThen(
        repositories.threadRepositories({ scope, repositoryId, threadCheckoutOnly: false }),
      ),
    );
    const [repository] = yield* select;
    if (repository === undefined) return yield* unavailable();
    const result = yield* query(
      scope.projectId,
      input.worktreePath,
      workerId,
      resourceId,
      value,
      repository.root,
    );
    const [after] = yield* select;
    if (after?.root !== repository.root) return yield* unavailable();
    return result;
  }, Effect.mapError(unavailable));

export interface ProjectWorkerQueryInput {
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
}

type ProjectWorkerQueries = Required<
  Pick<
    FeatureServiceInvocation["Service"],
    "queryProjectRoot" | "readProjectRepositories" | "queryProjectRepository"
  >
>;

const serviceUnavailable = () => new FeatureServiceError({ reason: "unavailable" });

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
    const listed = yield* repositories.projectRepositories(before, repositoryId);
    yield* verifyProject;
    return listed;
  });
  const queryProjectRoot = Effect.fn("FeatureServiceInvocation.queryProjectRoot")(function* (
    workerId: string,
    resourceId: string,
    value: Json,
  ) {
    yield* verifyProject;
    const checkout = yield* checkouts.capture(project.workspaceRoot);
    const result = yield* query(project.projectId, null, workerId, resourceId, value);
    yield* verifyProject;
    yield* checkouts.verify(checkout);
    return result;
  }, Effect.mapError(serviceUnavailable));
  const readProjectRepositories = readRepositories().pipe(
    Effect.map((listed) =>
      Object.freeze(
        listed.map(({ id, name }) =>
          // A name that looks like a path would disclose the checkout location.
          Object.freeze({ id, name: /[/\\]/.test(name) ? "Repository" : name }),
        ),
      ),
    ),
    Effect.mapError(serviceUnavailable),
  );
  const queryProjectRepository = Effect.fn("FeatureServiceInvocation.queryProjectRepository")(
    function* (workerId: string, resourceId: string, value: Json, repositoryId: string) {
      // Without a well-formed id the host would list every repository, which selects none.
      if (typeof repositoryId !== "string") return yield* serviceUnavailable();
      const [repository] = yield* readRepositories(repositoryId);
      if (repository === undefined) return yield* serviceUnavailable();
      const result = yield* query(
        project.projectId,
        null,
        workerId,
        resourceId,
        value,
        repository.root,
      );
      const [after] = yield* readRepositories(repositoryId);
      if (after?.root !== repository.root) return yield* serviceUnavailable();
      return result;
    },
    Effect.mapError(serviceUnavailable),
  );
  return { queryProjectRoot, readProjectRepositories, queryProjectRepository };
};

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
        worktrees.map(({ id, repositoryId, name, branch, head }) =>
          Object.freeze({ id, repositoryId, name, branch, head }),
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
      const result = yield* query(
        project.projectId,
        null,
        workerId,
        resourceId,
        value,
        worktree.root,
      );
      const [after] = (yield* readWorktrees(worktreeId)).worktrees;
      if (after?.root !== worktree.root) return yield* serviceUnavailable();
      return result;
    },
    Effect.mapError(serviceUnavailable),
  );
  return { readProjectWorktrees, queryProjectWorktree };
};
