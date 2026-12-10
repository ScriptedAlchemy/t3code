import {
  CommandId,
  ThreadPolicyRefusal,
  threadPolicyBindingOf,
  type OrchestrationV2AppThread,
  type ThreadId,
} from "@t3tools/contracts";
import type { FeatureThreadContinuationObservation } from "@t3tools/plugin-api/feature-thread-policy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as DomainPlanner from "./DomainPlanner.ts";
import * as DomainStore from "./DomainStore.ts";
import * as ThreadPolicyPreparation from "./ThreadPolicyPreparation.ts";
import {
  prepareRelatedWorkOperations,
  type PreparedRelatedWorkOperation,
} from "./ThreadPolicyPlanner.ts";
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

const isThreadPolicyRefusal = Schema.is(ThreadPolicyRefusal);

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
          // The lineage is fixed at capture, so a mismatch never clears: this observation is
          // undecidable by the current handler and must end rather than be parked forever.
          return yield* refusal("invalid-decision");

        const {
          registration,
          scope,
          snapshot,
          isCurrent,
          getCoreRevisions,
          includePlanTargets,
          relatedWork,
        } = yield* prepareDomain({
          pin,
          thread,
          domainId: continuation.declaration.domainId,
          coreRevisions: input.coreRevisions,
        });
        if (!isCurrent()) return yield* refusal("unavailable");
        const decision = yield* continuation
          .decide({
            phase: "after-run-settled",
            observation,
            snapshot,
            ...(relatedWork === undefined ? {} : { relatedWork }),
            revisions: getCoreRevisions(),
            logicalTime: observation.occurredAt,
            allocatedIds: DomainPlanner.allocateIds(input.commandId),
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
              coreRevisions: getCoreRevisions(),
            },
          };
        yield* includePlanTargets(decision.plan);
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
        const compiled = { ...plan, isCurrent, relatedWorkOperations };
        return decision.type === "continue"
          ? { type: "continue", text: decision.message.text, plan: compiled }
          : { type: "complete", plan: compiled };
      }),
    });
  }),
);
