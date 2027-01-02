import {
  FeatureTaskContext,
  featureTaskMaxTimeoutMs,
  type FeatureTaskClaim,
} from "@t3tools/plugin-api/feature-domain";
import { FeatureEvidence, FeatureEvidenceError } from "@t3tools/plugin-api/feature-evidence";
import { FeatureGeneration, FeatureGenerationError } from "@t3tools/plugin-api/feature-generation";
import {
  FeatureProjectStorage,
  FeatureProjectStorageError,
  FeatureProjectStorageWriter,
} from "@t3tools/plugin-api/feature-project-storage";
import { FeatureResources, FeatureResourceError } from "@t3tools/plugin-api/feature-resources";
import {
  FeatureServices,
  FeatureServiceInvocation,
  FeatureServiceError,
} from "@t3tools/plugin-api/feature-services";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type * as DomainCommit from "../plugins/DomainCommit.ts";
import {
  ProjectStorageTask,
  trackCommits,
  unavailableProjectStorage,
} from "../plugins/FeatureProjectStorageStore.ts";
import type { FinalizationContributions } from "../plugins/FinalizationContributions.ts";
import type { GenerationTaskBinding } from "../plugins/GenerationPort.ts";
import * as TaskRegistry from "../plugins/TaskRegistry.ts";
import * as EffectOutbox from "./EffectOutbox.ts";

export class OrchestrationEffectExecutionError extends Schema.TaggedError<OrchestrationEffectExecutionError>()(
  "OrchestrationEffectExecutionError",
  {
    effectId: Schema.String,
    effectType: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isOrchestrationEffectExecutionError = Schema.is(OrchestrationEffectExecutionError);
const unavailableEvidence = (): FeatureEvidence["Service"] => {
  const fail = () => Effect.fail(new FeatureEvidenceError({ reason: "undeclared" }));
  return FeatureEvidence.of({
    readWorkspace: Effect.suspend(fail),
    readCheckoutIdentity: fail,
    query: fail,
    readRecord: fail,
    readRecords: fail,
    readChanges: fail,
    readLinkedPullRequest: fail,
  });
};

export class PluginTaskExecution extends Context.Service<
  PluginTaskExecution,
  {
    readonly available: () => ReadonlyArray<EffectOutbox.PluginTaskEligibility>;
    readonly awaitAvailable: Effect.Effect<void>;
    readonly isCurrent: (effect: EffectOutbox.OrchestrationEffectV2) => boolean;
    readonly execute: (
      effect: EffectOutbox.OrchestrationEffectV2,
      workerId: string,
    ) => Effect.Effect<"settled", OrchestrationEffectExecutionError>;
  }
>()("t3/orchestration-v2/PluginTaskExecution") {}

export const layerWithoutPluginTasks = Layer.succeed(PluginTaskExecution, {
  available: () => [],
  awaitAvailable: Effect.never,
  isCurrent: () => false,
  execute: Effect.fn("PluginTaskExecution.execute")((effect) =>
    Effect.fail(
      new OrchestrationEffectExecutionError({
        effectId: effect.id,
        effectType: effect.request.type,
        cause: "Plugin task execution is unavailable.",
      }),
    ),
  ),
});

export type TaskCommits = Pick<
  DomainCommit.DomainCommit["Service"],
  "prepareTask" | "completeTask" | "watchTaskSources"
>;
export interface TaskGeneration {
  readonly forTask: (
    binding: GenerationTaskBinding,
  ) => Effect.Effect<FeatureGeneration["Service"], never, Scope.Scope>;
}

export interface TaskExecutionOptions {
  readonly generation?: TaskGeneration;
  readonly admitFinalization?: FinalizationContributions["Service"]["admit"];
}

function matchesTaskInputs(
  original: DomainCommit.TaskPreparation,
  current: DomainCommit.TaskPreparation,
  allowThreadRefresh: boolean,
) {
  if (
    current.snapshot.revision !== original.snapshot.revision ||
    current.snapshot.stateVersion !== original.snapshot.stateVersion
  )
    return false;
  if (!allowThreadRefresh) {
    return (
      Equal.equals(current.commandScopeFence, original.commandScopeFence) &&
      Equal.equals(current.coreRevisions, original.coreRevisions)
    );
  }
  // Only the task's own thread may move on; a related thread is evidence the task cannot reread.
  const related = ({ coreRevisions, snapshot }: DomainCommit.TaskPreparation) =>
    coreRevisions.filter(({ threadId }) => threadId !== snapshot.scope.threadId);
  const { threadRevision } = current.commandScopeFence;
  return (
    Equal.equals(related(current), related(original)) &&
    Equal.equals(current.commandScopeFence, { ...original.commandScopeFence, threadRevision })
  );
}

export const layerPluginTaskExecution = (commits: TaskCommits, options?: TaskExecutionOptions) =>
  Layer.effect(
    PluginTaskExecution,
    Effect.gen(function* () {
      const registry = yield* TaskRegistry.TaskRegistry;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const find = (effect: EffectOutbox.OrchestrationEffectV2) =>
        effect.request.type !== "plugin.task" || effect.pluginTaskGeneration === undefined
          ? undefined
          : registry.get(effect.request, effect.pluginTaskGeneration);

      return PluginTaskExecution.of({
        available: registry.available,
        awaitAvailable: registry.awaitAvailable,
        isCurrent: (effect) => find(effect) !== undefined,
        execute: Effect.fn("EffectWorker.executePluginTask")(
          function* (effect, workerId) {
            if (effect.request.type !== "plugin.task") {
              return yield* new OrchestrationEffectExecutionError({
                effectId: effect.id,
                effectType: effect.request.type,
              });
            }
            const request = effect.request;
            const fence = EffectOutbox.claimFence(effect, workerId);
            const registered = find(effect);
            if (registered === undefined) {
              yield* outbox.deferFenced(fence);
              return "settled" as const;
            }
            const claim: FeatureTaskClaim = Object.freeze({
              taskId: effect.id,
              commandId: effect.commandId,
              workerId,
              claimId: effect.claimId,
              attempt: effect.attemptCount,
              pluginId: request.pluginId,
              domainId: request.domainId,
              generation: registered.generation,
              scope: Object.freeze({ ...request.scope }),
              ...(request.task.sources === undefined
                ? {}
                : {
                    sources: Object.freeze(
                      request.task.sources.map((source) => Object.freeze({ ...source })),
                    ),
                  }),
            });
            const admission = Effect.suspend(
              () =>
                options?.admitFinalization?.({
                  pluginId: request.pluginId,
                  releaseId: request.releaseId,
                  taskKey: request.task.key,
                }) ?? Effect.succeed("not-finalization" as const),
            ).pipe(
              Effect.map(
                (status) =>
                  status === "not-finalization" ||
                  (status === "current" && registered.domain.releaseId === request.releaseId),
              ),
            );
            let generationRefused = false;
            let answerDelivered = false;
            const endRefused = Effect.gen(function* () {
              const failed = yield* outbox.fail({
                ...fence,
                error: "Plugin model use was refused.",
              });
              if (!failed) return;
              yield* Effect.logWarning("Plugin task ended: its model call was refused", {
                effectId: effect.id,
              });
            });
            const execution = Effect.gen(function* () {
              let closed = false;
              const storageCommits = trackCommits();
              const active = Effect.suspend(() =>
                closed || !registered.isCurrent()
                  ? Effect.succeed(false)
                  : outbox.isClaimCurrent(fence).pipe(
                      Effect.orElseSucceed(() => false),
                      Effect.map((live) => live && !closed && registered.isCurrent()),
                    ),
              );
              if (!(yield* admission)) {
                yield* outbox.cancelFenced(fence);
                return "settled" as const;
              }
              const generationPort =
                request.policy.resourceClass === "generation" ? options?.generation : undefined;
              let sourcesChanged = generationPort
                ? yield* commits.watchTaskSources(claim)
                : undefined;
              const preparation = yield* commits
                .prepareTask(
                  claim,
                  request.workerCheckout === undefined
                    ? undefined
                    : { checkout: request.workerCheckout, active },
                )
                .pipe(
                  Effect.asSome,
                  Effect.catchTags({
                    DomainError: (error) =>
                      error.operation === "task-sources" && error.reason === "stale"
                        ? outbox.cancelFenced(fence).pipe(Effect.as(Option.none()))
                        : error.reason === "unavailable" || error.reason === "stale"
                          ? outbox.deferFenced(fence).pipe(Effect.as(Option.none()))
                          : Effect.fail(error),
                  }),
                );
              if (Option.isNone(preparation)) return "settled" as const;
              if (!registered.isCurrent()) {
                yield* outbox.deferFenced(fence);
                return "settled" as const;
              }
              // A migration during preparation may already be reflected in the snapshot.
              // Subscribe again before checking so a later write cannot slip past the check.
              if (sourcesChanged && Deferred.isDoneUnsafe(sourcesChanged)) {
                const next = yield* commits.watchTaskSources(claim);
                const current = yield* commits.prepareTask(claim).pipe(
                  Effect.map(
                    ({ snapshot }) =>
                      snapshot.revision === preparation.value.snapshot.revision &&
                      snapshot.stateVersion === preparation.value.snapshot.stateVersion,
                  ),
                  Effect.orElseSucceed(() => false),
                );
                if (current) sourcesChanged = next;
              }
              const payload = yield* registered.decodePayload(request.task.payload);
              if (!(yield* admission)) {
                yield* outbox.cancelFenced(fence);
                return "settled" as const;
              }
              const original = preparation.value;
              const generation =
                generationPort === undefined
                  ? FeatureGeneration.of({
                      withDispatchAdmission: Effect.fn("FeatureGeneration.withDispatchAdmission")(
                        (_check, operation) => operation,
                      ),
                      provider: {
                        models: Effect.fail(
                          new FeatureGenerationError({ code: "unavailable", retryable: true }),
                        ),
                        generate: Effect.fn("FeatureGeneration.provider.generate")(() =>
                          Effect.fail(
                            new FeatureGenerationError({ code: "unavailable", retryable: true }),
                          ),
                        ),
                      },
                      capabilities: Effect.fn("FeatureGeneration.capabilities")(() =>
                        Effect.fail(
                          new FeatureGenerationError({ code: "unavailable", retryable: true }),
                        ),
                      ),
                      generate: Effect.fn("FeatureGeneration.generate")(() =>
                        Effect.fail(
                          new FeatureGenerationError({ code: "unavailable", retryable: true }),
                        ),
                      ),
                    })
                  : yield* generationPort.forTask({
                      ...(registered.domain.workspaceAccess && {
                        workspaceAccess: registered.domain.workspaceAccess,
                      }),
                      claim,
                      task: request.policy,
                      ...(sourcesChanged && { sourcesChanged }),
                      isCurrent: () => !closed && registered.isCurrent(),
                      admitted: active.pipe(
                        Effect.flatMap((live) => (live ? admission : Effect.succeed(false))),
                        Effect.orElseSucceed(() => false),
                      ),
                      // Re-preparing also verifies the original claim's declared source domains.
                      // A thread refresh for settlement cannot authorize a new paid request.
                      sourcesCurrent: (phase) =>
                        commits.prepareTask(claim).pipe(
                          Effect.map((current) =>
                            matchesTaskInputs(original, current, phase === "delivery"),
                          ),
                          Effect.orElseSucceed(() => false),
                        ),
                      onDelivered: () => {
                        answerDelivered = true;
                      },
                      onRefused: () => {
                        generationRefused = true;
                      },
                    });
              let settlement = original;
              let used = false;
              const beginThreadRevalidation = Effect.gen(function* () {
                if (used || closed || !registered.isCurrent()) return false;
                used = true;
                const current = yield* commits.prepareTask(claim);
                if (
                  closed ||
                  !registered.isCurrent() ||
                  !matchesTaskInputs(original, current, true)
                )
                  return false;
                settlement = {
                  ...original,
                  commandScopeFence: current.commandScopeFence,
                  coreRevisions: current.coreRevisions,
                };
                return true;
              }).pipe(Effect.orElseSucceed(() => false));
              // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- The remote task's unknown failure is wrapped at this executor boundary.
              const outcome = yield* Effect.suspend(() => registered.handler.run(payload)).pipe(
                Effect.provideService(
                  FeatureServices,
                  registered.services ?? {
                    resolve: () => Effect.fail(new FeatureServiceError({ reason: "undeclared" })),
                  },
                ),
                Effect.provideService(FeatureServiceInvocation, {
                  scope: Object.freeze({ type: "thread", ...claim.scope }),
                  principal: Object.freeze({ taskId: claim.taskId, commandId: claim.commandId }),
                  pluginId: claim.pluginId,
                  consumerPluginId: claim.pluginId,
                }),
                Effect.provideService(FeatureGeneration, generation),
                Effect.provideService(
                  FeatureEvidence,
                  registered.evidence?.(claim.scope, active) ?? unavailableEvidence(),
                ),
                Effect.provideService(
                  FeatureProjectStorage,
                  registered.projectStorage?.reader ?? unavailableProjectStorage.reader,
                ),
                Effect.provideService(
                  FeatureProjectStorageWriter,
                  registered.projectStorage?.writer ?? unavailableProjectStorage.writer,
                ),
                Effect.provideService(ProjectStorageTask, {
                  taskId: claim.taskId,
                  commandId: claim.commandId,
                  projectId: claim.scope.projectId,
                  isCurrent: Effect.suspend(() =>
                    !closed && registered.isCurrent()
                      ? outbox.isClaimCurrent(fence).pipe(
                          Effect.tapError((error) =>
                            Effect.logDebug("EffectWorker project storage", {
                              errorType: error instanceof Error ? error.name : typeof error,
                            }),
                          ),
                          Effect.mapError(
                            () => new FeatureProjectStorageError({ reason: "storage" }),
                          ),
                          Effect.map((live) => live && !closed && registered.isCurrent()),
                        )
                      : Effect.succeed(false),
                  ),
                  claimCommit: () =>
                    !closed && registered.isCurrent() ? storageCommits.claim() : undefined,
                }),
                Effect.provideService(FeatureResources, {
                  run: Effect.fn("FeatureResources.runForTask")(function* (resourceId, input) {
                    const resources = registered.domain.resources;
                    if (resources === undefined) {
                      return yield* new FeatureResourceError({ code: "unavailable" });
                    }
                    const current = Effect.suspend(() =>
                      closed || !registered.isCurrent()
                        ? Effect.succeed(false)
                        : outbox.isClaimCurrent(fence),
                    ).pipe(
                      Effect.tapError((error) =>
                        Effect.logDebug("EffectWorker internal", {
                          errorType: error instanceof Error ? error.name : typeof error,
                        }),
                      ),
                      Effect.mapError(() => new FeatureResourceError({ code: "internal" })),
                    );
                    if (!(yield* current) || closed || !registered.isCurrent()) {
                      return yield* new FeatureResourceError({ code: "stale" });
                    }
                    const result = yield* resources.run(resourceId, input, active);
                    if (!(yield* current) || closed || !registered.isCurrent()) {
                      return yield* new FeatureResourceError({ code: "stale" });
                    }
                    return result;
                  }),
                }),
                Effect.mapError(
                  (cause) =>
                    new OrchestrationEffectExecutionError({
                      effectId: effect.id,
                      effectType: effect.request.type,
                      cause,
                    }),
                ),
                Effect.provideService(
                  FeatureTaskContext,
                  Object.freeze({
                    claim,
                    snapshot: preparation.value.snapshot,
                    logicalTime: preparation.value.logicalTime,
                    allocatedIds: Object.freeze([...preparation.value.allocatedIds]),
                    beginThreadRevalidation,
                    ...(original.queryProjectWorker && {
                      queryProjectWorker: original.queryProjectWorker,
                    }),
                  }),
                ),
                Effect.ensuring(
                  Effect.sync(() => {
                    closed = true;
                  }).pipe(
                    // No new COMMIT can be claimed now. Turning the plugin off waits for this one.
                    Effect.andThen(
                      storageCommits.settledOrStuck(
                        registered.domain.scope,
                        Effect.logWarning("Plugin task ended before its commit settled", {
                          pluginId: claim.pluginId,
                          taskId: claim.taskId,
                        }),
                      ),
                    ),
                  ),
                ),
                Effect.asSome,
                // A plugin may translate an interrupted generation into its own failure.
                // Only a withdrawn declared source cancels the claim. Own writes still conflict.
                Effect.catchIf(
                  () =>
                    !!claim.sources?.length &&
                    sourcesChanged !== undefined &&
                    Deferred.isDoneUnsafe(sourcesChanged),
                  (error) =>
                    Effect.gen(function* () {
                      const withdrawn = yield* commits.prepareTask(claim).pipe(
                        Effect.match({
                          onFailure: (cause) =>
                            cause.operation === "task-sources" && cause.reason === "stale",
                          onSuccess: () => false,
                        }),
                      );
                      if (!withdrawn) return yield* error;
                      yield* outbox.cancelFenced(fence);
                      return Option.none();
                    }),
                ),
                // Plugins map the refusal to their own errors, so the failure itself cannot show it.
                Effect.catchCauseIf(
                  (cause) => generationRefused && !Cause.hasInterrupts(cause),
                  () => Effect.as(endRefused, Option.none()),
                ),
              );
              if (Option.isNone(outcome)) return "settled" as const;
              const plan = outcome.value;
              if (settlement !== original && (plan.intents.length > 0 || plan.jobs.length > 0)) {
                return yield* new OrchestrationEffectExecutionError({
                  effectId: effect.id,
                  effectType: effect.request.type,
                  cause:
                    "A task that refreshed its thread evidence cannot request host actions or jobs.",
                });
              }
              const completed = yield* commits
                .completeTask({
                  claim,
                  plan,
                  ...settlement,
                  // An explicit revalidation pins the evidence the plugin chose to reread.
                  allowThreadAdvance: answerDelivered && !used,
                })
                .pipe(
                  Effect.catchIf(
                    (error) => error.operation === "task-sources" && error.reason === "stale",
                    () => outbox.cancelFenced(fence).pipe(Effect.as(true)),
                  ),
                );
              if (!completed && (yield* outbox.isClaimCurrent(fence))) {
                return yield* new OrchestrationEffectExecutionError({
                  effectId: effect.id,
                  effectType: effect.request.type,
                  cause: "The task admission changed before its outcome could commit.",
                });
              }
              return "settled" as const;
            }).pipe(
              Effect.scoped,
              // The declared time, held to the limit every release is checked against.
              Effect.timeout(
                Math.min(request.policy.timeoutMs, featureTaskMaxTimeoutMs(request.policy)),
              ),
              Effect.catchTags({
                TimeoutError: (error) =>
                  generationRefused
                    ? Effect.as(endRefused, "settled" as const)
                    : Effect.fail(error),
              }),
            );
            return yield* Effect.acquireUseRelease(
              Effect.forkIn(execution, registered.domain.scope),
              Fiber.join,
              Fiber.interrupt,
            );
          },
          (effect, task) =>
            effect.pipe(
              Effect.mapError((cause) =>
                isOrchestrationEffectExecutionError(cause)
                  ? cause
                  : new OrchestrationEffectExecutionError({
                      effectId: task.id,
                      effectType: task.request.type,
                      cause,
                    }),
              ),
            ),
        ),
      });
    }),
  );
