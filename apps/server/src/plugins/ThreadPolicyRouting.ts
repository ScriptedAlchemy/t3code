import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import {
  ThreadKindIdentity,
  ThreadPolicyBinding,
  ThreadPolicyRefusal,
  threadPolicyOf,
  sameThreadPolicy,
} from "@t3tools/contracts/threadPolicy";
import {
  FeatureThreadRoutingRequest,
  isThreadRoutingReplacementPlan,
} from "@t3tools/plugin-api/feature-thread-policy";
import { FeatureDomainIdentifier, FeatureDomainPlan } from "@t3tools/plugin-api/feature-domain";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as DomainPlanner from "./DomainPlanner.ts";
import * as DomainStore from "./DomainStore.ts";
import * as ThreadPolicyPreparation from "./ThreadPolicyPreparation.ts";
import {
  prepareRelatedWorkOperations,
  referencedRelatedWork,
  type PreparedRelatedWorkOperation,
} from "./ThreadPolicyPlanner.ts";
import type * as ThreadPolicyRegistry from "./ThreadPolicyRegistry.ts";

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
  replacement: Schema.optionalKey(Schema.Literal(true)),
  targets: Schema.Array(ThreadPolicyPreparation.ApprovalTarget).check(Schema.isMaxLength(31)),
}).check(
  Schema.makeFilter(
    (capture) => !capture.replacement || isThreadRoutingReplacementPlan(capture.plan),
  ),
  Schema.makeFilter(
    (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 2_097_152,
    { message: "Captured thread routing approval exceeds the size limit." },
  ),
);
export type CapturedRoutingApproval = typeof CapturedRoutingApproval.Type;

export type PreparedRouting = DomainPlanner.CompiledDomainPlan & {
  readonly replacement?: true;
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
  const prepareDomain = yield* ThreadPolicyPreparation.make;
  const store = yield* DomainStore.DomainStore;

  const readRevisions = Effect.fn("ThreadPolicyRouting.readRevisions")((threadId: ThreadId) =>
    store.coreRevisions([threadId]).pipe(
      Effect.mapError(
        (error) =>
          new ThreadPolicyRefusal({
            threadId,
            reason: ThreadPolicyPreparation.mapDomainReason(error),
          }),
      ),
    ),
  );

  const prepare = Effect.fn("ThreadPolicyRouting.prepare")(function* (input: RoutingPreparation) {
    const { pin, thread, parent } = input;
    const refusal = (reason: ThreadPolicyRefusal["reason"]) =>
      new ThreadPolicyRefusal({ threadId: thread.id, reason });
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
      if (
        pin.supportsApprovals !== true ||
        (approved.replacement && !pin.supportsReplacementRouting) ||
        !sameJson(approved.handler, handler)
      )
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
    if (!sameThreadPolicy(threadPolicyOf(thread), pin.binding)) {
      return yield* refusal("stale-binding");
    }
    const {
      registration,
      scope,
      snapshot,
      isCurrent,
      getCoreRevisions,
      getApprovalTargets,
      includePlanTargets,
      relatedWork,
    } = yield* prepareDomain({
      pin,
      thread,
      domainId: routing.declaration.domainId,
      coreRevisions: input.coreRevisions,
      ...(approved === undefined ? {} : { approvedSnapshot: approved.request.snapshot }),
    });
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
      (!sameJson(
        referencedRelatedWork(approved.plan.intents, approved.request.relatedWork),
        referencedRelatedWork(approved.plan.intents, relatedWork),
      ) ||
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
      ...(relatedWork === undefined ? {} : { relatedWork }),
      revisions: getCoreRevisions(),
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
        : approved.replacement
          ? { type: "replace" as const, plan: approved.plan }
          : { type: "augment" as const, plan: approved.plan };
    if (decision.type === "needs-approval" && pin.supportsApprovals !== true)
      return yield* refusal("incompatible");
    if (decision.type === "refused") return yield* refusal("refused");
    const replacement =
      decision.type === "replace" ||
      (decision.type === "needs-approval" && decision.replacement === true);
    if (replacement && !pin.supportsReplacementRouting) return yield* refusal("incompatible");
    if (replacement && !isThreadRoutingReplacementPlan(decision.plan))
      return yield* refusal("invalid-decision");
    yield* includePlanTargets(decision.plan);
    const targetSnapshot = getApprovalTargets();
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
                    ...(replacement ? { replacement: true as const } : {}),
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
          coreRevisions: getCoreRevisions(),
          commandId: input.command.commandId,
          commandName: `thread-routing/${routing.declaration.localId}`,
          commandVersion: routing.declaration.contractVersion,
          fingerprint: DomainPlanner.canonicalJson({
            phase: "after-message-plan",
            binding: pin.binding,
            ...(replacement ? { replacement: true } : {}),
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
          relatedWork: relatedWork ?? [],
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
      ...(replacement ? { replacement: true as const } : {}),
      ...(approval === undefined ? {} : { approval }),
    };
  });

  return ThreadPolicyRouting.of({ readRevisions, prepare });
});

export const layer = Layer.effect(ThreadPolicyRouting, make);
