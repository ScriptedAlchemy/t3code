import type {
  PluginOperationError,
  PluginOperationJson,
  PluginOperationScope,
} from "@t3tools/contracts";
import { FeatureProjectWorkerError } from "@t3tools/plugin-api/feature-project-workers";
import * as Effect from "effect/Effect";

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
