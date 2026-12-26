import { IsoDateTime, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ThreadPolicyRefusal } from "@t3tools/contracts/threadPolicy";
import type {
  FeatureDomainImplementation,
  FeatureDomainPlan,
  FeatureDomainSnapshot,
} from "@t3tools/plugin-api/feature-domain";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { canonicalJson } from "./DomainPlanner.ts";
import * as DomainRegistry from "./DomainRegistry.ts";
import * as DomainStore from "./DomainStore.ts";
import { captureRelatedWork } from "./ThreadPolicyRelatedWork.ts";
import type * as ThreadPolicyRegistry from "./ThreadPolicyRegistry.ts";

export const ApprovalTarget = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  createdAt: IsoDateTime,
  archivedAt: Schema.NullOr(IsoDateTime),
});

export const mapDomainReason = (error: DomainStore.DomainError): ThreadPolicyRefusal["reason"] => {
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

const stateValidators = new WeakMap<
  FeatureDomainImplementation,
  ReturnType<typeof Schema.decodeUnknownResult>
>();
const stateValidatorFor = (domain: FeatureDomainImplementation) => {
  const existing = stateValidators.get(domain);
  if (existing !== undefined) return existing;
  const compiled = Schema.decodeUnknownResult(domain.state);
  stateValidators.set(domain, compiled);
  return compiled;
};

export const make = Effect.gen(function* () {
  const registry = yield* DomainRegistry.DomainRegistry;
  const store = yield* DomainStore.DomainStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* environment.getEnvironmentId;

  return Effect.fn("ThreadPolicyPreparation.prepare")(function* (input: {
    readonly pin: ThreadPolicyRegistry.ThreadPolicyPin;
    readonly thread: OrchestrationV2AppThread;
    readonly domainId: string;
    readonly coreRevisions: ReadonlyArray<DomainStore.CoreRevision>;
    readonly approvedSnapshot?: FeatureDomainSnapshot;
  }) {
    const { pin, thread, domainId, coreRevisions, approvedSnapshot } = input;
    const refusal = (reason: ThreadPolicyRefusal["reason"]) =>
      new ThreadPolicyRefusal({ threadId: thread.id, reason });
    const domainFailure = (error: DomainStore.DomainError) => refusal(mapDomainReason(error));
    const registration = registry.get(pin.binding.kind.pluginId, domainId);
    if (registration === undefined) return yield* refusal("unavailable");
    if (registration.releaseId !== pin.releaseId || registration.generation !== pin.generation)
      return yield* refusal("incompatible");
    const isCurrent = () => pin.isCurrent() && registration.isCurrent();
    const scope = { environmentId, projectId: thread.projectId, threadId: thread.id };
    yield* store
      .install(registration.pluginId, registration.domain.declaration)
      .pipe(Effect.mapError(domainFailure));
    yield* store
      .prepare({ pluginId: registration.pluginId, domainId, scope }, registration.domain, isCurrent)
      .pipe(Effect.mapError(domainFailure));
    const snapshot = yield* store
      .snapshot({ pluginId: registration.pluginId, domainId, scope }, registration.domain)
      .pipe(Effect.mapError(domainFailure));
    const state = yield* Effect.try({
      try: () => stateValidatorFor(registration.domain)(snapshot.state),
      catch: () => refusal("incompatible"),
    });
    if (Result.isFailure(state)) return yield* refusal("incompatible");
    if (approvedSnapshot !== undefined) {
      if (approvedSnapshot.stateVersion !== snapshot.stateVersion)
        return yield* refusal("incompatible");
      if (canonicalJson(approvedSnapshot) !== canonicalJson(snapshot))
        return yield* refusal("stale-decision");
    }

    // Revisions precede the corresponding reads; a later write cannot make an old plan look fresh.
    const revisions = new Map(coreRevisions.map((entry) => [entry.threadId, entry]));
    const targetStates = new Map<ThreadId, typeof ApprovalTarget.Type>();
    const includeTargets = Effect.fn("ThreadPolicyPreparation.includeTargets")(function* (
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
        if (target === null || target.deletedAt !== null || target.projectId !== scope.projectId)
          return yield* refusal(
            approvedSnapshot === undefined ? "invalid-decision" : "stale-decision",
          );
        targetStates.set(id, {
          threadId: id,
          projectId: target.projectId,
          createdAt: DateTime.formatIso(target.createdAt),
          archivedAt: target.archivedAt === null ? null : DateTime.formatIso(target.archivedAt),
        });
      }
    });
    yield* includeTargets(snapshot.relations.map((relation) => relation.targetThreadId));
    const captured = pin.supportsRelatedWork
      ? yield* captureRelatedWork({
          thread,
          binding: pin.binding,
          domainId,
          coreRevisions: [...revisions.values()],
          supportsRelatedWorkInterrupts: pin.supportsRelatedWorkInterrupts,
          supportsInitialRelatedWork: pin.supportsInitialRelatedWork,
        }).pipe(
          Effect.mapError((error) =>
            approvedSnapshot !== undefined && error.reason === "invalid-decision"
              ? refusal("stale-decision")
              : error,
          ),
          Effect.provideService(DomainStore.DomainStore, store),
          Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
        )
      : undefined;
    for (const entry of captured?.coreRevisions ?? []) revisions.set(entry.threadId, entry);
    return {
      relatedWork: captured?.relatedWork,
      registration,
      scope,
      snapshot,
      isCurrent,
      getCoreRevisions: () => [...revisions.values()],
      getApprovalTargets: () =>
        [...targetStates.values()].sort((left, right) =>
          left.threadId < right.threadId ? -1 : left.threadId > right.threadId ? 1 : 0,
        ),
      includePlanTargets: (plan: FeatureDomainPlan) =>
        includeTargets(
          plan.intents.flatMap((intent) =>
            intent.type === "relation.put" ? [intent.targetThreadId] : [],
          ),
        ),
    };
  });
});
