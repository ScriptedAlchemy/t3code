import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import {
  ThreadKindIdentity,
  ThreadPolicyBinding,
  ThreadPolicyRefusal,
  threadPolicyOf,
  sameThreadPolicy,
} from "@t3tools/contracts/threadPolicy";
import { FeatureDomainIdentifier } from "@t3tools/plugin-api/feature-domain";
import {
  FeatureThreadContinuationReadyDecision,
  FeatureThreadContinuationRequest,
  type FeatureThreadContinuationObservation,
} from "@t3tools/plugin-api/feature-thread-policy";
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

/** The original observation and decision survive the worker lease; approval remains host-owned. */
export const CapturedContinuationApproval = Schema.Struct({
  binding: ThreadPolicyBinding,
  handler: Schema.Struct({
    localId: ThreadKindIdentity.fields.localId,
    contractVersion: Schema.Literal("1"),
    domainId: FeatureDomainIdentifier,
  }),
  request: FeatureThreadContinuationRequest,
  decision: FeatureThreadContinuationReadyDecision,
  targets: Schema.Array(ThreadPolicyPreparation.ApprovalTarget).check(Schema.isMaxLength(31)),
}).check(
  Schema.makeFilter(
    (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 2_097_152,
    { message: "Captured thread continuation approval exceeds the size limit." },
  ),
);
export type CapturedContinuationApproval = typeof CapturedContinuationApproval.Type;

type PreparedContinuationPlan = DomainPlanner.CompiledDomainPlan & {
  readonly relatedWorkOperations: ReadonlyArray<PreparedRelatedWorkOperation>;
  readonly approval?: {
    readonly summary: string;
    readonly capture: CapturedContinuationApproval;
  };
};

export type ContinuationReadSet = Pick<
  DomainStore.DomainWrite,
  "pluginId" | "domainId" | "stateVersion" | "expectedRevision" | "coreRevisions"
> &
  Pick<DomainStore.DomainIdentity, "scope">;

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
      readonly approved?: CapturedContinuationApproval;
    }) => Effect.Effect<PreparedContinuation, ThreadPolicyRefusal>;
  }
>()("t3/plugins/ThreadPolicyContinuation") {}

const isThreadPolicyRefusal = Schema.is(ThreadPolicyRefusal);
const approvalCodec = Schema.fromJsonString(CapturedContinuationApproval);
const encodeApproval = Schema.encodeSync(approvalCodec);
const decodeApproval = Schema.decodeSync(approvalCodec);
const decodeUnknownApproval = Schema.decodeUnknownSync(CapturedContinuationApproval, {
  onExcessProperty: "error",
});
const sameJson = (left: unknown, right: unknown) =>
  DomainPlanner.canonicalJson(left) === DomainPlanner.canonicalJson(right);

export const layer = Layer.effect(
  ThreadPolicyContinuation,
  Effect.gen(function* () {
    const prepareDomain = yield* ThreadPolicyPreparation.make;
    const store = yield* DomainStore.DomainStore;

    return ThreadPolicyContinuation.of({
      readRevisions: Effect.fn("ThreadPolicyContinuation.readRevisions")((threadId) =>
        store.coreRevisions([threadId]).pipe(
          Effect.mapError(
            (error) =>
              new ThreadPolicyRefusal({
                threadId,
                reason: ThreadPolicyPreparation.mapDomainReason(error),
              }),
          ),
        ),
      ),
      prepare: Effect.fn("ThreadPolicyContinuation.prepare")(function* (input) {
        const { pin, thread, observation } = input;
        const refusal = (reason: ThreadPolicyRefusal["reason"]) =>
          new ThreadPolicyRefusal({ threadId: thread.id, reason });
        const continuation = pin.continuation;
        if (continuation === undefined || !pin.isCurrent()) return yield* refusal("unavailable");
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
          localId: continuation.declaration.localId,
          contractVersion: continuation.declaration.contractVersion,
          domainId: continuation.declaration.domainId,
        };
        if (approved !== undefined) {
          if (pin.supportsContinuationApprovals !== true || !sameJson(approved.handler, handler))
            return yield* refusal("incompatible");
          if (!sameJson(approved.binding, pin.binding)) return yield* refusal("stale-binding");
          if (
            !sameJson(approved.request.observation, observation) ||
            approved.request.logicalTime !== observation.occurredAt
          )
            return yield* refusal("stale-decision");
        }
        const { lineage } = observation;
        if (
          observation.threadId !== thread.id ||
          thread.deletedAt !== null ||
          thread.archivedAt !== null
        )
          return yield* refusal(approved === undefined ? "invalid-decision" : "stale-decision");
        if (!input.coreRevisions.some((entry) => entry.threadId === thread.id))
          return yield* refusal("invalid-decision");
        if (
          !sameThreadPolicy(threadPolicyOf(thread), pin.binding) ||
          lineage.binding.revision !== pin.binding.revision ||
          lineage.binding.configVersion !== pin.binding.configVersion ||
          DomainPlanner.canonicalJson(lineage.binding.kind) !==
            DomainPlanner.canonicalJson(pin.binding.kind) ||
          lineage.handler.localId !== continuation.declaration.localId ||
          lineage.handler.contractVersion !== continuation.declaration.contractVersion ||
          lineage.handler.domainId !== continuation.declaration.domainId
        )
          // The lineage is fixed at capture, so a mismatch never clears: this observation is
          // undecidable by the current handler and must end rather than be parked forever.
          return yield* refusal("invalid-decision");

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
          domainId: continuation.declaration.domainId,
          coreRevisions: input.coreRevisions,
          ...(approved === undefined ? {} : { approvedSnapshot: approved.request.snapshot }),
        });
        if (!isCurrent()) return yield* refusal("unavailable");
        const allocatedIds = DomainPlanner.allocateIds(input.commandId);
        if (
          approved !== undefined &&
          (!sameJson(
            referencedRelatedWork(approved.decision.plan.intents, approved.request.relatedWork),
            referencedRelatedWork(approved.decision.plan.intents, relatedWork),
          ) ||
            !sameJson(approved.request.allocatedIds, allocatedIds))
        )
          return yield* refusal("stale-decision");
        // Saved broad revisions include unrelated presentation events. Only this fresh vector
        // fences commit; delayed approval validates the captured semantic snapshots instead.
        const request: FeatureThreadContinuationRequest = {
          phase: "after-run-settled",
          observation,
          snapshot,
          ...(relatedWork === undefined ? {} : { relatedWork }),
          revisions: getCoreRevisions(),
          logicalTime: approved?.request.logicalTime ?? observation.occurredAt,
          allocatedIds: approved?.request.allocatedIds ?? allocatedIds,
        };
        const decision =
          approved === undefined
            ? yield* continuation
                .decide(request)
                .pipe(
                  Effect.mapError((error) =>
                    refusal(error.reason === "unavailable" ? "unavailable" : "invalid-decision"),
                  ),
                )
            : approved.decision;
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
              coreRevisions: getCoreRevisions(),
            },
          };
        if (decision.type === "needs-approval" && pin.supportsContinuationApprovals !== true)
          return yield* refusal("incompatible");
        const ready = decision.type === "needs-approval" ? decision.decision : decision;
        if (
          ready.type === "continue" &&
          lineage.depth >=
            Math.min(lineage.maxContinuations, continuation.declaration.maxContinuations)
        )
          return yield* refusal(approved === undefined ? "invalid-decision" : "stale-decision");
        yield* includePlanTargets(ready.plan);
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
                        decision: ready,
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
              commandId: input.commandId,
              commandName: `thread-continuation/${continuation.declaration.localId}`,
              commandVersion: continuation.declaration.contractVersion,
              fingerprint: DomainPlanner.canonicalJson({
                observation,
                binding: pin.binding,
                scope,
              }),
              logicalTime: request.logicalTime,
              plan: ready.plan,
              allowRelatedWorkControls: pin.supportsRelatedWork,
            }),
          catch: () => refusal(approved === undefined ? "invalid-decision" : "incompatible"),
        });
        const relatedWorkOperations = yield* Effect.try({
          try: () =>
            prepareRelatedWorkOperations({
              binding: pin.binding,
              domainId: continuation.declaration.domainId,
              threadId: thread.id,
              commandId: CommandId.make(input.commandId),
              intents: plan.write.plan.intents,
              relatedWork: relatedWork ?? [],
              supportsRelatedWork: pin.supportsRelatedWork,
              supportsRelatedWorkInterrupts: pin.supportsRelatedWorkInterrupts,
              supportsInitialRelatedWork: pin.supportsInitialRelatedWork,
            }),
          catch: (error) => (isThreadPolicyRefusal(error) ? error : refusal("invalid-decision")),
        });
        if (!isCurrent()) return yield* refusal("unavailable");
        const compiled = {
          ...plan,
          isCurrent,
          relatedWorkOperations,
          ...(approval === undefined ? {} : { approval }),
        };
        return ready.type === "continue"
          ? { type: "continue", text: ready.message.text, plan: compiled }
          : { type: "complete", plan: compiled };
      }),
    });
  }),
);
