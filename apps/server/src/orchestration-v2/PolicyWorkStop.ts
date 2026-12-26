import {
  MessageId,
  NodeId,
  NonNegativeInt,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ThreadPolicyRunWork } from "@t3tools/contracts/threadPolicy";
import * as Schema from "effect/Schema";

/** Host-owned authority captured in the same transaction that accepts a parent's Stop. */
export const PolicyWorkStopTarget = Schema.Struct({
  parentThreadId: ThreadId,
  childThreadId: ThreadId,
  runId: RunId,
  messageId: MessageId,
  policyWork: ThreadPolicyRunWork,
  attemptId: Schema.NullOr(RunAttemptId),
  providerTurnId: Schema.NullOr(ProviderTurnId),
});
export type PolicyWorkStopTarget = typeof PolicyWorkStopTarget.Type;

export const DelegatedStopScope = Schema.Struct({
  /** Ordinary task identities throughout the captured subtree, never rediscovered on replay. */
  taskIds: Schema.Array(NodeId),
  /** A later child run also fences ordinary thread-wide Stop, even if an old task is still visible. */
  threads: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      lastRunOrdinal: NonNegativeInt,
      runs: Schema.Array(Schema.Struct({ runId: RunId, attemptId: Schema.NullOr(RunAttemptId) })),
      /** Stop itself wrote this child's records, so cleanup only ends its runs' background work. */
      settled: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  /** Ordinary delegations below a policy run also need per-run cleanup. */
  policyDescendantTaskIds: Schema.optionalKey(Schema.Array(NodeId)),
  pendingChildSources: Schema.optionalKey(Schema.Array(RunId)),
  policyWork: Schema.Array(PolicyWorkStopTarget),
});
export type DelegatedStopScope = typeof DelegatedStopScope.Type;

export const samePolicyWorkStopTarget = Schema.toEquivalence(PolicyWorkStopTarget);
export const samePolicyRunWork = Schema.toEquivalence(ThreadPolicyRunWork);
