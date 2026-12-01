import {
  CommandId,
  ThreadPolicyRefusal,
  threadPolicyBindingOf,
  type OrchestrationV2AppThread,
  type ThreadId,
} from "@t3tools/contracts";
import type { FeatureDomainImplementation } from "@t3tools/plugin-api/feature-domain";
import type { FeatureThreadContinuationObservation } from "@t3tools/plugin-api/feature-thread-policy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as DomainPlanner from "./DomainPlanner.ts";
import * as DomainRegistry from "./DomainRegistry.ts";
import * as DomainStore from "./DomainStore.ts";
import {
  prepareRelatedWorkOperations,
  type PreparedRelatedWorkOperation,
} from "./ThreadPolicyPlanner.ts";
import { captureRelatedWork } from "./ThreadPolicyRelatedWork.ts";
import type * as ThreadPolicyRegistry from "./ThreadPolicyRegistry.ts";

type PreparedContinuationPlan = DomainPlanner.CompiledDomainPlan & {
  readonly relatedWorkOperations: ReadonlyArray<PreparedRelatedWorkOperation>;
};

export type ContinuationReadSet = Pick<
  DomainStore.DomainWrite,
  "pluginId" | "domainId" | "scope" | "stateVersion" | "expectedRevision" | "coreRevisions"
>;

export type PreparedContinuation =
  | {
      readonly type: "refused";
      readonly isCurrent: () => boolean;
      readonly readSet: ContinuationReadSet;
    }
  | { readonly type: "complete"; readonly plan: PreparedContinuationPlan }
  | {
      readonly type: "continue";
      readonly text: string;
      readonly plan: PreparedContinuationPlan;
    };

export class ThreadPolicyContinuation extends Context.Service<
  ThreadPolicyContinuation,
  {
    readonly readRevisions: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<DomainStore.CoreRevision>, ThreadPolicyRefusal>;
    readonly prepare: (input: {
      readonly pin: ThreadPolicyRegistry.ThreadPolicyPin;
      readonly thread: OrchestrationV2AppThread;
      readonly observation: FeatureThreadContinuationObservation;
      readonly commandId: string;
      readonly coreRevisions: ReadonlyArray<DomainStore.CoreRevision>;
    }) => Effect.Effect<PreparedContinuation, ThreadPolicyRefusal>;
  }
>()("t3/plugins/ThreadPolicyContinuation") {}

const compileStateValidator = (domain: FeatureDomainImplementation) =>
  Schema.decodeUnknownResult(domain.state);
const stateValidators = new WeakMap<
  FeatureDomainImplementation,
  ReturnType<typeof compileStateValidator>
>();
const stateValidatorFor = (domain: FeatureDomainImplementation) => {
  const existing = stateValidators.get(domain);
  if (existing !== undefined) return existing;
  const compiled = compileStateValidator(domain);
  stateValidators.set(domain, compiled);
  return compiled;
};
const isThreadPolicyRefusal = Schema.is(ThreadPolicyRefusal);

const mapDomainReason = (error: DomainStore.DomainError): ThreadPolicyRefusal["reason"] => {
  switch (error.reason) {
    case "conflict":
    case "stale":
      return "stale-decision";
    case "incompatible":
      return "incompatible";
    case "invalid-input":
    case "invalid-scope":
    case "command-conflict":
      return "invalid-decision";
    case "refused":
      return "refused";
    default:
      return "unavailable";
  }
};

export const layer = Layer.effect(
  ThreadPolicyContinuation,
  Effect.gen(function* () {
    const registry = yield* DomainRegistry.DomainRegistry;
    const store = yield* DomainStore.DomainStore;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
    const environmentId = yield* environment.getEnvironmentId;

    return ThreadPolicyContinuation.of({
      readRevisions: Effect.fn("ThreadPolicyContinuation.readRevisions")((threadId) =>
        store
          .coreRevisions([threadId])
          .pipe(
            Effect.mapError(
              (error) => new ThreadPolicyRefusal({ threadId, reason: mapDomainReason(error) }),
            ),
          ),
      ),
      prepare: Effect.fn("ThreadPolicyContinuation.prepare")(function* (input) {
        const { pin, thread, observation } = input;
        const refusal = (reason: ThreadPolicyRefusal["reason"]) =>
          new ThreadPolicyRefusal({ threadId: thread.id, reason });
        const domainFailure = (error: DomainStore.DomainError) => refusal(mapDomainReason(error));
        const continuation = pin.continuation;
        if (continuation === undefined || !pin.isCurrent()) return yield* refusal("unavailable");
        const { lineage } = observation;
        if (
          observation.threadId !== thread.id ||
          thread.deletedAt !== null ||
          thread.archivedAt !== null ||
          input.coreRevisions.length === 0 ||
          !input.coreRevisions.some((entry) => entry.threadId === thread.id)
        )
          return yield* refusal("invalid-decision");
        if (
          DomainPlanner.canonicalJson(threadPolicyBindingOf(thread)) !==
            DomainPlanner.canonicalJson(pin.binding) ||
          lineage.binding.revision !== pin.binding.revision ||
          lineage.binding.configVersion !== pin.binding.configVersion ||
          DomainPlanner.canonicalJson(lineage.binding.kind) !==
            DomainPlanner.canonicalJson(pin.binding.kind) ||
          lineage.handler.localId !== continuation.declaration.localId ||
          lineage.handler.contractVersion !== continuation.declaration.contractVersion ||
          lineage.handler.domainId !== continuation.declaration.domainId
        )
          return yield* refusal("stale-binding");

        const registration = registry.get(
          pin.binding.kind.pluginId,
          continuation.declaration.domainId,
        );
        if (registration === undefined) return yield* refusal("unavailable");
        if (registration.releaseId !== pin.releaseId || registration.generation !== pin.generation)
          return yield* refusal("incompatible");
        const isCurrent = () => pin.isCurrent() && registration.isCurrent();
        const scope = { environmentId, projectId: thread.projectId, threadId: thread.id };
        yield* store
          .install(registration.pluginId, registration.domain.declaration)
          .pipe(Effect.mapError(domainFailure));
        const snapshot = yield* store
          .snapshot(
            { pluginId: registration.pluginId, domainId: continuation.declaration.domainId, scope },
            registration.domain,
          )
          .pipe(Effect.mapError(domainFailure));
        const state = yield* Effect.try({
          try: () => stateValidatorFor(registration.domain)(snapshot.state),
          catch: () => refusal("incompatible"),
        });
        if (Result.isFailure(state)) return yield* refusal("incompatible");

        const revisions = new Map(input.coreRevisions.map((entry) => [entry.threadId, entry]));
        const includeTargets = Effect.fn("ThreadPolicyContinuation.includeTargets")(function* (
          targets: ReadonlyArray<ThreadId>,
        ) {
          const ids = [...new Set(targets)];
          if (new Set([...revisions.keys(), ...ids]).size > 32)
            return yield* refusal("invalid-decision");
          const additional = yield* store
            .coreRevisions(ids.filter((id) => !revisions.has(id)))
            .pipe(Effect.mapError(domainFailure));
          for (const entry of additional) revisions.set(entry.threadId, entry);
          for (const id of ids) {
            if (id === thread.id) return yield* refusal("invalid-decision");
            const target = yield* projections
              .findThread(id)
              .pipe(Effect.mapError(() => refusal("unavailable")));
            if (
              target === null ||
              target.deletedAt !== null ||
              target.projectId !== scope.projectId
            )
              return yield* refusal("invalid-decision");
          }
        });
        yield* includeTargets(snapshot.relations.map((relation) => relation.targetThreadId));
        const captured = pin.supportsRelatedWork
          ? yield* captureRelatedWork({
              thread,
              binding: pin.binding,
              domainId: continuation.declaration.domainId,
              coreRevisions: [...revisions.values()],
              supportsRelatedWorkInterrupts: pin.supportsRelatedWorkInterrupts,
              supportsInitialRelatedWork: pin.supportsInitialRelatedWork,
            }).pipe(
              Effect.provideService(DomainStore.DomainStore, store),
              Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
            )
          : undefined;
        for (const entry of captured?.coreRevisions ?? []) revisions.set(entry.threadId, entry);
        if (!isCurrent()) return yield* refusal("unavailable");
        const commandId = input.commandId;
        const decision = yield* continuation
          .decide({
            phase: "after-run-settled",
            observation,
            snapshot,
            ...(captured === undefined ? {} : { relatedWork: captured.relatedWork }),
            revisions: [...revisions.values()],
            logicalTime: observation.occurredAt,
            allocatedIds: DomainPlanner.allocateIds(commandId),
          })
          .pipe(
            Effect.mapError((error) =>
              refusal(error.reason === "unavailable" ? "unavailable" : "invalid-decision"),
            ),
          );
        if (!isCurrent()) return yield* refusal("unavailable");
        if (decision.type === "refused")
          return {
            type: "refused",
            isCurrent,
            readSet: {
              pluginId: registration.pluginId,
              domainId: continuation.declaration.domainId,
              scope,
              stateVersion: registration.domain.declaration.stateVersion,
              expectedRevision: snapshot.revision,
              coreRevisions: [...revisions.values()],
            },
          };
        yield* includeTargets(
          decision.plan.intents.flatMap((intent) =>
            intent.type === "relation.put" ? [intent.targetThreadId] : [],
          ),
        );
        const plan = yield* Effect.try({
          try: () =>
            DomainPlanner.compile({
              registration,
              snapshot,
              thread,
              coreRevisions: [...revisions.values()],
              commandId,
              commandName: `thread-continuation/${continuation.declaration.localId}`,
              commandVersion: continuation.declaration.contractVersion,
              fingerprint: DomainPlanner.canonicalJson({
                observation,
                binding: pin.binding,
                scope,
              }),
              logicalTime: observation.occurredAt,
              plan: decision.plan,
              allowRelatedWorkControls: pin.supportsRelatedWork,
            }),
          catch: () => refusal("invalid-decision"),
        });
        const relatedWorkOperations = yield* Effect.try({
          try: () =>
            prepareRelatedWorkOperations({
              binding: pin.binding,
              domainId: continuation.declaration.domainId,
              threadId: thread.id,
              commandId: CommandId.make(commandId),
              intents: plan.write.plan.intents,
              relatedWork: captured?.relatedWork ?? [],
              supportsRelatedWork: pin.supportsRelatedWork,
              supportsRelatedWorkInterrupts: pin.supportsRelatedWorkInterrupts,
              supportsInitialRelatedWork: pin.supportsInitialRelatedWork,
            }),
          catch: (error) => (isThreadPolicyRefusal(error) ? error : refusal("invalid-decision")),
        });
        if (!isCurrent()) return yield* refusal("unavailable");
        const compiled = { ...plan, isCurrent, relatedWorkOperations };
        return decision.type === "continue"
          ? { type: "continue", text: decision.message.text, plan: compiled }
          : { type: "complete", plan: compiled };
      }),
    });
  }),
);
