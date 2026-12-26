import {
  CheckpointId,
  CommandId,
  EnvironmentId,
  EventId,
  IsoDateTime,
  MessageId,
  NodeId,
  NonNegativeInt,
  ProjectId,
  RunAttemptId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
} from "@t3tools/contracts/messageProvenance";
import { ProviderOptionSelection } from "@t3tools/contracts/model";
import {
  OrchestrationV2RunStatus,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ThreadKindDeclaration,
  ThreadPolicyActiveExecution,
  ThreadPolicyBinding,
  ThreadPolicyContinuationLineage,
  ThreadPolicyWorkTarget,
} from "@t3tools/contracts/threadPolicy";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import {
  FeatureDomainIdentifier,
  FeatureDomainPlan,
  FeatureDomainSnapshot,
} from "./featureDomain.ts";

export const FeatureThreadKindDeclaration = ThreadKindDeclaration;
export type FeatureThreadKindDeclaration = typeof FeatureThreadKindDeclaration.Type;

export const FEATURE_THREAD_RELATED_WORK_LIMIT = 31;
export const FEATURE_THREAD_RELATED_EXECUTION_LIMIT = 256;

export const FeatureThreadRelatedWork = Schema.Struct({
  target: ThreadPolicyWorkTarget,
  status: OrchestrationV2Subagent.fields.status,
  executions: Schema.Array(
    Schema.Struct({
      key: FeatureDomainIdentifier,
      runId: RunId,
      messageId: MessageId,
      status: OrchestrationV2RunStatus,
      active: Schema.optionalKey(ThreadPolicyActiveExecution),
      origin: Schema.optionalKey(Schema.Literal("create")),
    }),
  ).check(Schema.isMaxLength(FEATURE_THREAD_RELATED_EXECUTION_LIMIT)),
});
export type FeatureThreadRelatedWork = typeof FeatureThreadRelatedWork.Type;

export const FeatureThreadRelatedWorkSnapshot = Schema.Array(FeatureThreadRelatedWork).check(
  Schema.isMaxLength(FEATURE_THREAD_RELATED_WORK_LIMIT),
  Schema.makeFilter(
    (entries) =>
      entries.reduce((count, entry) => count + entry.executions.length, 0) <=
      FEATURE_THREAD_RELATED_EXECUTION_LIMIT,
    { message: "Related policy work exceeds the execution limit." },
  ),
);
export type FeatureThreadRelatedWorkSnapshot = typeof FeatureThreadRelatedWorkSnapshot.Type;

export const FeatureThreadRoutingRequest = Schema.Struct({
  phase: Schema.Literal("after-message-plan"),
  // Optional on saved proposals; format 15 requires authorship for every new callback.
  source: Schema.optionalKey(
    Schema.Struct({
      createdBy: OrchestrationV2Actor,
      creationSource: OrchestrationV2CreationSource,
    }),
  ),
  command: Schema.Struct({
    commandId: CommandId,
    messageId: MessageId,
    text: Schema.String.check(Schema.isMaxLength(256_000)),
  }),
  parent: Schema.Struct({
    threadId: ThreadId,
    runId: RunId,
    nodeId: Schema.NullOr(NodeId),
    status: OrchestrationV2RunStatus,
  }),
  snapshot: FeatureDomainSnapshot,
  relatedWork: Schema.optionalKey(FeatureThreadRelatedWorkSnapshot),
  revisions: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
  ).check(Schema.isMaxLength(32)),
  logicalTime: IsoDateTime,
  allocatedIds: Schema.Array(
    Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
  ).check(Schema.isMaxLength(96)),
});
export type FeatureThreadRoutingRequest = typeof FeatureThreadRoutingRequest.Type;

/** The host's ordinary message plan already exists; this hook adds atomic domain work. */
export const FeatureThreadRoutingInput = Schema.Struct({
  ...FeatureThreadRoutingRequest.fields,
  binding: ThreadPolicyBinding,
}).check(
  Schema.makeFilter(
    (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 1_048_576,
    { message: "Thread routing input exceeds the size limit." },
  ),
);
export type FeatureThreadRoutingInput = typeof FeatureThreadRoutingInput.Type;

/** A replacement routes the message into one owned child execution and cannot control another child. */
export function isThreadRoutingReplacementPlan(plan: FeatureDomainPlan): boolean {
  const children = plan.intents.filter((intent) => intent.type.startsWith("related-work."));
  return (
    children.length === 1 &&
    children[0]?.type === "related-work.create" &&
    children[0].initialExecutionKey !== undefined
  );
}

/**
 * Format 21 can replace the ordinary run with one owned child. Older routing adds work to the ordinary run.
 * Format 13 adds a host-owned approval proposal for ordinary existing-thread messages.
 * The host supplies expiry and approval authority.
 */
export const FeatureThreadRoutingDecision = Schema.Union([
  Schema.Struct({ type: Schema.Literal("augment"), plan: FeatureDomainPlan }),
  Schema.Struct({
    type: Schema.Literal("replace"),
    plan: FeatureDomainPlan.check(Schema.makeFilter(isThreadRoutingReplacementPlan)),
  }),
  Schema.Struct({
    type: Schema.Literal("needs-approval"),
    summary: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(1000)),
    plan: FeatureDomainPlan,
    replacement: Schema.optionalKey(Schema.Literal(true)),
  }).check(
    Schema.makeFilter(
      (proposal) => !proposal.replacement || isThreadRoutingReplacementPlan(proposal.plan),
    ),
  ),
  Schema.Struct({
    type: Schema.Literal("refused"),
    reason: Schema.Literals(["unsupported", "invalid-request"]),
  }),
]);
export type FeatureThreadRoutingDecision = typeof FeatureThreadRoutingDecision.Type;

/** Evidence from the terminal transition; later checkpoint readiness is checked by the host. */
export const FeatureThreadContinuationObservation = Schema.Struct({
  phase: Schema.Literal("run-terminal"),
  observationId: Schema.String.check(
    Schema.isNonEmpty(),
    Schema.isTrimmed(),
    Schema.isMaxLength(128),
  ),
  sourceEventId: EventId,
  sourceSequence: NonNegativeInt,
  threadId: ThreadId,
  runId: RunId,
  attemptId: Schema.NullOr(RunAttemptId),
  checkpointId: Schema.NullOr(CheckpointId),
  occurredAt: IsoDateTime,
  status: Schema.Literals(["completed", "failed"]),
  resultText: Schema.String.check(Schema.isMaxLength(65_536)),
  resultTruncated: Schema.Boolean,
  lineage: ThreadPolicyContinuationLineage,
});
export type FeatureThreadContinuationObservation = typeof FeatureThreadContinuationObservation.Type;

export const FeatureThreadContinuationRequest = Schema.Struct({
  phase: Schema.Literal("after-run-settled"),
  observation: FeatureThreadContinuationObservation,
  snapshot: FeatureDomainSnapshot,
  relatedWork: Schema.optionalKey(FeatureThreadRelatedWorkSnapshot),
  revisions: FeatureThreadRoutingRequest.fields.revisions,
  logicalTime: IsoDateTime,
  allocatedIds: FeatureThreadRoutingRequest.fields.allocatedIds,
});
export type FeatureThreadContinuationRequest = typeof FeatureThreadContinuationRequest.Type;

export const FeatureThreadContinuationInput = Schema.Struct({
  ...FeatureThreadContinuationRequest.fields,
  binding: ThreadPolicyBinding,
}).check(
  Schema.makeFilter(
    (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 1_048_576,
    { message: "Thread continuation input exceeds the size limit." },
  ),
);
export type FeatureThreadContinuationInput = typeof FeatureThreadContinuationInput.Type;

/** A follow-up uses the host's message planner without invoking inbound routing again. */
export const FeatureThreadContinuationReadyDecision = Schema.Union([
  Schema.Struct({ type: Schema.Literal("complete"), plan: FeatureDomainPlan }),
  Schema.Struct({
    type: Schema.Literal("continue"),
    plan: FeatureDomainPlan,
    message: Schema.Struct({
      text: Schema.String.check(
        Schema.isNonEmpty(),
        Schema.isTrimmed(),
        Schema.isMaxLength(65_536),
      ),
    }),
  }),
]);
export type FeatureThreadContinuationReadyDecision =
  typeof FeatureThreadContinuationReadyDecision.Type;

/** Format 14 can defer a complete or continue decision to host-owned approval. */
export const FeatureThreadContinuationDecision = Schema.Union([
  FeatureThreadContinuationReadyDecision,
  Schema.Struct({
    type: Schema.Literal("needs-approval"),
    summary: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(1000)),
    decision: FeatureThreadContinuationReadyDecision,
  }),
  Schema.Struct({
    type: Schema.Literal("refused"),
    reason: Schema.Literals(["unsupported", "invalid-request"]),
  }),
]);
export type FeatureThreadContinuationDecision = typeof FeatureThreadContinuationDecision.Type;

/**
 * What a bound thread asks to start. It carries no task text, title or credentials.
 * `local` runs here, `outgoing` asks a linked environment, and `incoming` arrives from one.
 */
export const FeatureThreadDelegationRequest = Schema.Struct({
  phase: Schema.Literal("before-delegation"),
  route: Schema.Literals(["local", "outgoing", "incoming"]),
  caller: Schema.Struct({
    environmentId: EnvironmentId,
    threadId: ThreadId,
    projectId: Schema.optionalKey(ProjectId),
  }),
  project: Schema.Struct({ environmentId: EnvironmentId, projectId: ProjectId }),
  requested: Schema.Struct({
    providerInstanceId: Schema.optionalKey(ProviderInstanceId),
    driverKind: Schema.optionalKey(ProviderDriverKind),
    model: Schema.optionalKey(TrimmedNonEmptyString),
    options: Schema.optionalKey(Schema.Array(ProviderOptionSelection)),
  }),
  /** Inherited choices included: what the child would actually run with. */
  resolved: Schema.Struct({
    providerInstanceId: ProviderInstanceId,
    model: TrimmedNonEmptyString,
    options: Schema.Array(ProviderOptionSelection),
  }),
});
export type FeatureThreadDelegationRequest = typeof FeatureThreadDelegationRequest.Type;

export const FeatureThreadDelegationInput = Schema.Struct({
  ...FeatureThreadDelegationRequest.fields,
  binding: ThreadPolicyBinding,
});
export type FeatureThreadDelegationInput = typeof FeatureThreadDelegationInput.Type;

/** Deny-only: an allow never overrides a check the host already failed. */
export const FeatureThreadDelegationDecision = Schema.Union([
  Schema.Struct({ type: Schema.Literal("allow") }),
  Schema.Struct({
    type: Schema.Literal("deny"),
    reason: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(1000)),
  }),
]);
export type FeatureThreadDelegationDecision = typeof FeatureThreadDelegationDecision.Type;

export interface FeatureThreadKindImplementation {
  readonly declaration: FeatureThreadKindDeclaration;
  readonly config: Schema.Codec<unknown, unknown>;
  /** Runs before commit on frozen snapshots. I/O and recursive dispatch are not supported. */
  readonly routing?: (input: FeatureThreadRoutingInput) => FeatureThreadRoutingDecision;
  readonly continuation?: (
    input: FeatureThreadContinuationInput,
  ) => FeatureThreadContinuationDecision;
  /** Runs before the host creates a delegated child or prepares its checkout. Synchronous, no I/O. */
  readonly delegation?: (input: FeatureThreadDelegationInput) => FeatureThreadDelegationDecision;
}

const Implementation = Schema.Struct({
  declaration: FeatureThreadKindDeclaration,
  config: Schema.declare((value): value is Schema.Codec<unknown, unknown> =>
    Schema.isSchema(value),
  ),
  routing: Schema.optionalKey(
    Schema.declare((value): value is NonNullable<FeatureThreadKindImplementation["routing"]> =>
      Predicate.isFunction(value),
    ),
  ),
  continuation: Schema.optionalKey(
    Schema.declare((value): value is NonNullable<FeatureThreadKindImplementation["continuation"]> =>
      Predicate.isFunction(value),
    ),
  ),
  delegation: Schema.optionalKey(
    Schema.declare((value): value is NonNullable<FeatureThreadKindImplementation["delegation"]> =>
      Predicate.isFunction(value),
    ),
  ),
});
const decodeImplementation = Schema.decodeUnknownSync(Implementation, {
  onExcessProperty: "error",
});
const sameDeclaration = Schema.toEquivalence(FeatureThreadKindDeclaration);

export function validateFeatureThreadKindImplementation(
  value: unknown,
  declaration: FeatureThreadKindDeclaration,
): FeatureThreadKindImplementation {
  const implementation = decodeImplementation(value);
  if (!sameDeclaration(implementation.declaration, declaration))
    throw new Error("A feature exported a different thread kind declaration.");
  if ((declaration.routing.type === "plugin") !== (implementation.routing !== undefined))
    throw new Error("A feature must implement exactly its declared routing hook.");
  if ((declaration.continuation.type === "plugin") !== (implementation.continuation !== undefined))
    throw new Error("A feature must implement exactly its declared continuation hook.");
  if ((declaration.delegation !== undefined) !== (implementation.delegation !== undefined))
    throw new Error("A feature must implement exactly its declared delegation hook.");
  return implementation;
}
