import {
  IsoDateTime,
  ProjectId,
  ThreadId,
  ThreadKindIdentity,
  ThreadPolicyBinding,
  ThreadPolicyRefusal,
  threadPolicyBindingOf,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import { FeatureThreadRoutingRequest } from "@t3tools/plugin-api/feature-thread-policy";
import {
  FeatureDomainIdentifier,
  FeatureDomainPlan,
  type FeatureDomainImplementation,
} from "@t3tools/plugin-api/feature-domain";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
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

const ApprovalTarget = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  createdAt: IsoDateTime,
  archivedAt: Schema.NullOr(IsoDateTime),
});

/** Host-owned proposal evidence. Saved core revisions describe the original callback only. */
export const CapturedRoutingApproval = Schema.Struct({
  binding: ThreadPolicyBinding,
  handler: Schema.Struct({
    localId: ThreadKindIdentity.fields.localId,
    contractVersion: Schema.Literal("1"),
    domainId: FeatureDomainIdentifier,
  }),
  request: FeatureThreadRoutingRequest,
  plan: FeatureDomainPlan,
  targets: Schema.Array(ApprovalTarget).check(Schema.isMaxLength(31)),
}).check(
  Schema.makeFilter(
    (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 2_097_152,
    { message: "Captured thread routing approval exceeds the size limit." },
  ),
);
export type CapturedRoutingApproval = typeof CapturedRoutingApproval.Type;

export type PreparedRouting = DomainPlanner.CompiledDomainPlan & {
  readonly relatedWorkOperations: ReadonlyArray<PreparedRelatedWorkOperation>;
  readonly approval?: {
    readonly summary: string;
    readonly capture: CapturedRoutingApproval;
  };
};

interface RoutingPreparation {
  readonly pin: ThreadPolicyRegistry.ThreadPolicyPin;
  readonly thread: OrchestrationV2AppThread;
  readonly command: FeatureThreadRoutingRequest["command"];
  readonly source?: FeatureThreadRoutingRequest["source"];
  readonly parent: FeatureThreadRoutingRequest["parent"];
  readonly logicalTime: string;
  readonly coreRevisions: ReadonlyArray<DomainStore.CoreRevision>;
  /** The caller authorizes approval; this service only revalidates and recompiles its saved plan. */
  readonly approved?: CapturedRoutingApproval;
}

export class ThreadPolicyRouting extends Context.Service<
  ThreadPolicyRouting,
  {
    readonly readRevisions: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<DomainStore.CoreRevision>, ThreadPolicyRefusal>;
    readonly prepare: (
      input: RoutingPreparation,
    ) => Effect.Effect<PreparedRouting, ThreadPolicyRefusal>;
  }
>()("t3/plugins/ThreadPolicyRouting") {}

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
export const stateValidatorFor = (domain: FeatureDomainImplementation) => {
  const existing = stateValidators.get(domain);
  if (existing !== undefined) return existing;
  const compiled = Schema.decodeUnknownResult(domain.state);
  stateValidators.set(domain, compiled);
  return compiled;
};
const isThreadPolicyRefusal = Schema.is(ThreadPolicyRefusal);
const approvalCodec = Schema.fromJsonString(CapturedRoutingApproval);
const encodeApproval = Schema.encodeSync(approvalCodec);
const decodeApproval = Schema.decodeSync(approvalCodec);
const decodeUnknownApproval = Schema.decodeUnknownSync(CapturedRoutingApproval, {
  onExcessProperty: "error",
});
const sameJson = (left: unknown, right: unknown) =>
  DomainPlanner.canonicalJson(left) === DomainPlanner.canonicalJson(right);

const make = Effect.gen(function* () {
  const registry = yield* DomainRegistry.DomainRegistry;
  const store = yield* DomainStore.DomainStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* environment.getEnvironmentId;

  const readRevisions = Effect.fn("ThreadPolicyRouting.readRevisions")((threadId: ThreadId) =>
    store
      .coreRevisions([threadId])
      .pipe(
        Effect.mapError(
          (error) => new ThreadPolicyRefusal({ threadId, reason: mapDomainReason(error) }),
        ),
      ),
  );

  const prepare = Effect.fn("ThreadPolicyRouting.prepare")(function* (input: RoutingPreparation) {
    const { pin, thread, parent } = input;
    const refusal = (reason: ThreadPolicyRefusal["reason"]) =>
      new ThreadPolicyRefusal({ threadId: thread.id, reason });
    const domainFailure = (error: DomainStore.DomainError) => refusal(mapDomainReason(error));
    const routing = pin.routing;
    if (routing === undefined || !pin.isCurrent()) return yield* refusal("unavailable");
    const approved =
      input.approved === undefined
        ? undefined
        : yield* Effect.try({
            try: () =>
              DomainPlanner.freezeDecodedInput(
                decodeApproval(encodeApproval(decodeUnknownApproval(input.approved))),
              ),
            catch: () => refusal("invalid-decision"),
          });
    const handler = {
      localId: routing.declaration.localId,
      contractVersion: routing.declaration.contractVersion,
      domainId: routing.declaration.domainId,
    };
    if (approved !== undefined) {
      if (pin.supportsApprovals !== true || !sameJson(approved.handler, handler))
        return yield* refusal("incompatible");
      if (!sameJson(approved.binding, pin.binding)) return yield* refusal("stale-binding");
      if (
        !sameJson(approved.request.command, input.command) ||
        (approved.request.source !== undefined &&
          !sameJson(approved.request.source, input.source)) ||
        !sameJson(approved.request.parent, parent)
      )
        return yield* refusal("stale-decision");
    }
    if (
      thread.projectId === null ||
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      parent.threadId !== thread.id
    ) {
      return yield* refusal(approved === undefined ? "invalid-decision" : "stale-decision");
    }
    if (!input.coreRevisions.some((entry) => entry.threadId === thread.id))
      return yield* refusal("invalid-decision");
    if (
      DomainPlanner.canonicalJson(threadPolicyBindingOf(thread)) !==
      DomainPlanner.canonicalJson(pin.binding)
    ) {
      return yield* refusal("stale-binding");
    }
    const registration = registry.get(pin.binding.kind.pluginId, routing.declaration.domainId);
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
        { pluginId: registration.pluginId, domainId: routing.declaration.domainId, scope },
        registration.domain,
      )
      .pipe(Effect.mapError(domainFailure));
    const state = yield* Effect.try({
      try: () => stateValidatorFor(registration.domain)(snapshot.state),
      catch: () => refusal("incompatible"),
    });
    if (Result.isFailure(state)) return yield* refusal("incompatible");
    if (approved !== undefined) {
      if (approved.request.snapshot.stateVersion !== snapshot.stateVersion)
        return yield* refusal("incompatible");
      if (!sameJson(approved.request.snapshot, snapshot)) return yield* refusal("stale-decision");
    }

    // Revisions precede the corresponding reads; a later write cannot make an old plan look fresh.
    const revisions = new Map(input.coreRevisions.map((entry) => [entry.threadId, entry]));
    const targetStates = new Map<ThreadId, typeof ApprovalTarget.Type>();
    const includeTargets = Effect.fn("ThreadPolicyRouting.includeTargets")(function* (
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
          return yield* refusal(approved === undefined ? "invalid-decision" : "stale-decision");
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
          domainId: routing.declaration.domainId,
          coreRevisions: [...revisions.values()],
          supportsRelatedWorkInterrupts: pin.supportsRelatedWorkInterrupts,
          supportsInitialRelatedWork: pin.supportsInitialRelatedWork,
        }).pipe(
          Effect.mapError((error) =>
            approved !== undefined && error.reason === "invalid-decision"
              ? refusal("stale-decision")
              : error,
          ),
          Effect.provideService(DomainStore.DomainStore, store),
          Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
        )
      : undefined;
    for (const entry of captured?.coreRevisions ?? []) revisions.set(entry.threadId, entry);
    if (!isCurrent()) return yield* refusal("unavailable");
    const allocatedIds = DomainPlanner.allocateIds(
      DomainPlanner.stableId(
        registration.pluginId,
        routing.declaration.domainId,
        input.command.commandId,
        "thread-routing",
      ),
    );
    if (
      approved !== undefined &&
      (!sameJson(approved.request.relatedWork, captured?.relatedWork) ||
        !sameJson(approved.request.allocatedIds, allocatedIds))
    )
      return yield* refusal("stale-decision");
    // Broad revisions include streaming events. Only this fresh vector fences the next commit;
    // the durable approval is checked against the semantic snapshots above instead.
    const source = approved === undefined ? input.source : approved.request.source;
    const request: FeatureThreadRoutingRequest = {
      phase: "after-message-plan",
      ...(source === undefined ? {} : { source }),
      command: input.command,
      parent,
      snapshot,
      ...(captured === undefined ? {} : { relatedWork: captured.relatedWork }),
      revisions: [...revisions.values()],
      logicalTime: approved?.request.logicalTime ?? input.logicalTime,
      allocatedIds: approved?.request.allocatedIds ?? allocatedIds,
    };
    const decision =
      approved === undefined
        ? yield* routing
            .decide(request)
            .pipe(
              Effect.mapError((error) =>
                refusal(error.reason === "unavailable" ? "unavailable" : "invalid-decision"),
              ),
            )
        : { type: "augment" as const, plan: approved.plan };
    if (decision.type === "needs-approval" && pin.supportsApprovals !== true)
      return yield* refusal("incompatible");
    if (decision.type === "refused") return yield* refusal("refused");
    yield* includeTargets(
      decision.plan.intents.flatMap((intent) =>
        intent.type === "relation.put" ? [intent.targetThreadId] : [],
      ),
    );
    const targetSnapshot = [...targetStates.values()].sort((left, right) =>
      left.threadId < right.threadId ? -1 : left.threadId > right.threadId ? 1 : 0,
    );
    if (approved !== undefined && !sameJson(approved.targets, targetSnapshot))
      return yield* refusal("stale-decision");
    const approval =
      decision.type !== "needs-approval"
        ? undefined
        : yield* Effect.try({
            try: () => ({
              summary: decision.summary,
              capture: DomainPlanner.freezeDecodedInput(
                decodeApproval(
                  encodeApproval({
                    binding: pin.binding,
                    handler,
                    request,
                    plan: decision.plan,
                    targets: targetSnapshot,
                  }),
                ),
              ),
            }),
            catch: () => refusal("invalid-decision"),
          });
    const plan = yield* Effect.try({
      try: () =>
        DomainPlanner.compile({
          registration,
          snapshot,
          thread,
          coreRevisions: [...revisions.values()],
          commandId: input.command.commandId,
          commandName: `thread-routing/${routing.declaration.localId}`,
          commandVersion: routing.declaration.contractVersion,
          fingerprint: DomainPlanner.canonicalJson({
            phase: "after-message-plan",
            binding: pin.binding,
            command: input.command,
            ...(source === undefined ? {} : { source }),
            parent,
            scope,
          }),
          logicalTime: request.logicalTime,
          plan: decision.plan,
          allowRelatedWork: true,
          allowRelatedWorkControls: pin.supportsRelatedWork,
        }),
      catch: () => refusal(approved === undefined ? "invalid-decision" : "incompatible"),
    });
    const relatedWorkOperations = yield* Effect.try({
      try: () =>
        prepareRelatedWorkOperations({
          binding: pin.binding,
          domainId: routing.declaration.domainId,
          threadId: thread.id,
          commandId: input.command.commandId,
          intents: plan.write.plan.intents,
          relatedWork: captured?.relatedWork ?? [],
          supportsRelatedWork: pin.supportsRelatedWork,
          supportsRelatedWorkInterrupts: pin.supportsRelatedWorkInterrupts,
          supportsInitialRelatedWork: pin.supportsInitialRelatedWork,
        }),
      catch: (error) => (isThreadPolicyRefusal(error) ? error : refusal("invalid-decision")),
    });
    if (!isCurrent()) return yield* refusal("unavailable");
    return {
      ...plan,
      isCurrent,
      relatedWorkOperations,
      ...(approval === undefined ? {} : { approval }),
    };
  });

  return ThreadPolicyRouting.of({ readRevisions, prepare });
});

export const layer = Layer.effect(ThreadPolicyRouting, make);
