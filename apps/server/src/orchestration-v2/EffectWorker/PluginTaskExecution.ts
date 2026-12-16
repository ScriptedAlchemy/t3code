import { FeatureTaskContext, type FeatureTaskClaim } from "@t3tools/plugin-api/feature-domain";
import { FeatureEvidence } from "@t3tools/plugin-api/feature-evidence";
import { FeatureGeneration, FeatureGenerationError } from "@t3tools/plugin-api/feature-generation";
import {
  FeatureProjectStorage,
  FeatureProjectStorageError,
  FeatureProjectStorageWriter,
} from "@t3tools/plugin-api/feature-project-storage";
import { FeatureResources, FeatureResourceError } from "@t3tools/plugin-api/feature-resources";
import {
  FeatureServiceError,
  FeatureServiceInvocation,
  FeatureServices,
} from "@t3tools/plugin-api/feature-services";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DomainCommit from "../../plugins/DomainCommit.ts";
import { unavailableEvidence } from "../../plugins/FeatureEvidenceHost.ts";
import {
  ProjectStorageTask,
  unavailableProjectStorage,
} from "../../plugins/FeatureProjectStorageStore.ts";
import * as GenerationPort from "../../plugins/GenerationPort.ts";
import * as TaskRegistry from "../../plugins/TaskRegistry.ts";
import * as EffectOutbox from "../EffectOutbox.ts";
import {
  OrchestrationEffectExecutionError,
  isOrchestrationEffectExecutionError,
} from "./EffectExecutionError.ts";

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
>()("t3/orchestration-v2/EffectWorker/PluginTaskExecution") {}

export const layerWithoutTasks = Layer.succeed(PluginTaskExecution, {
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

export const layer = Layer.effect(
  PluginTaskExecution,
  Effect.gen(function* () {
    const registry = yield* TaskRegistry.TaskRegistry;
    const commits = yield* DomainCommit.DomainCommit;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const generationPort = Option.getOrUndefined(
      yield* Effect.serviceOption(GenerationPort.GenerationPort),
    );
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
          const fence = { effectId: effect.id, workerId, attemptCount: effect.attemptCount };
          const registered = find(effect);
          if (registered === undefined) {
            yield* outbox.deferFenced(fence);
            return "settled" as const;
          }
          const claim: FeatureTaskClaim = Object.freeze({
            taskId: effect.id,
            commandId: effect.commandId,
            workerId,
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
          const execution = Effect.gen(function* () {
            let closed = false;
            const active = Effect.suspend(() =>
              closed || !registered.isCurrent()
                ? Effect.succeed(false)
                : outbox.isClaimCurrent(fence).pipe(
                    Effect.orElseSucceed(() => false),
                    Effect.map((live) => live && !closed && registered.isCurrent()),
                  ),
            );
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
            const payload = yield* registered.decodePayload(request.task.payload);
            const generation =
              generationPort === undefined
                ? FeatureGeneration.of({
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
                : yield* generationPort.forTask({ claim, isCurrent: registered.isCurrent });
            const original = preparation.value;
            let settlement = original;
            let used = false;
            const beginThreadRevalidation = Effect.gen(function* () {
              if (
                used ||
                closed ||
                !registered.isCurrent() ||
                original.snapshot.relations.length > 0
              )
                return false;
              used = true;
              const current = yield* commits.prepareTask(claim);
              const { threadRevision } = current.commandScopeFence;
              if (
                closed ||
                !registered.isCurrent() ||
                current.snapshot.revision !== original.snapshot.revision ||
                current.snapshot.stateVersion !== original.snapshot.stateVersion ||
                current.coreRevisions.length !== 1 ||
                current.coreRevisions[0]?.revision !== threadRevision ||
                !Equal.equals(current.commandScopeFence, {
                  ...original.commandScopeFence,
                  threadRevision,
                })
              )
                return false;
              settlement = {
                ...original,
                commandScopeFence: current.commandScopeFence,
                coreRevisions: current.coreRevisions,
              };
              return true;
            }).pipe(Effect.orElseSucceed(() => false));
            // @effect-diagnostics-next-line anyUnknownInErrorContext:off -- The remote task's unknown failure is wrapped at this executor boundary.
            const plan = yield* Effect.suspend(() => registered.handler.run(payload)).pipe(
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
                registered.evidence?.(claim.scope, active) ?? unavailableEvidence("undeclared"),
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
                  registered.isCurrent()
                    ? outbox
                        .isClaimCurrent(fence)
                        .pipe(
                          Effect.mapError(
                            () => new FeatureProjectStorageError({ reason: "storage" }),
                          ),
                        )
                    : Effect.succeed(false),
                ),
              }),
              Effect.provideService(FeatureResources, {
                run: Effect.fn("FeatureResources.runForTask")(function* (resourceId, input) {
                  const resources = registered.domain.resources;
                  if (resources === undefined) {
                    return yield* new FeatureResourceError({ code: "unavailable" });
                  }
                  const current = outbox
                    .isClaimCurrent(fence)
                    .pipe(Effect.mapError(() => new FeatureResourceError({ code: "internal" })));
                  if (!registered.isCurrent() || !(yield* current)) {
                    return yield* new FeatureResourceError({ code: "stale" });
                  }
                  const result = yield* resources.run(resourceId, input);
                  if (!registered.isCurrent() || !(yield* current)) {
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
                }),
              ),
            );
            if (settlement !== original && (plan.intents.length > 0 || plan.jobs.length > 0)) {
              return yield* new OrchestrationEffectExecutionError({
                effectId: effect.id,
                effectType: effect.request.type,
                cause:
                  "A task that refreshed its thread evidence cannot request host actions or jobs.",
              });
            }
            const completed = yield* commits.completeTask({ claim, plan, ...settlement }).pipe(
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
          }).pipe(Effect.scoped, Effect.timeout(request.policy.timeoutMs));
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

export const layerWithFeatures = Layer.unwrap(
  Effect.map(GenerationPort.GenerationPort, (port) =>
    layer.pipe(Layer.provide(Layer.succeed(GenerationPort.GenerationPort, port))),
  ),
);
