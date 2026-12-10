import * as Schema from "effect/Schema";

import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  NodeId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "./baseSchemas.ts";

const Identifier = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isTrimmed(),
  Schema.isMaxLength(128),
);

export const ThreadKindIdentity = Schema.Struct({
  pluginId: Identifier,
  localId: Identifier.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9._-]*$/)),
  contractVersion: Identifier,
});
export type ThreadKindIdentity = typeof ThreadKindIdentity.Type;

const BuiltinChatPolicy = Schema.Struct({
  type: Schema.Literal("builtin"),
  localId: Schema.Literal("chat"),
  contractVersion: Schema.Literal("1"),
});

const PluginRoutingPolicy = Schema.Struct({
  type: Schema.Literal("plugin"),
  localId: ThreadKindIdentity.fields.localId,
  contractVersion: Schema.Literal("1"),
  domainId: Identifier.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/)),
});

const THREAD_POLICY_MAX_CONTINUATIONS = 32;

export const ThreadPolicyContinuationHandler = Schema.Struct({
  localId: PluginRoutingPolicy.fields.localId,
  contractVersion: PluginRoutingPolicy.fields.contractVersion,
  domainId: PluginRoutingPolicy.fields.domainId,
});
export type ThreadPolicyContinuationHandler = typeof ThreadPolicyContinuationHandler.Type;

const ContinuationLimit = PositiveInt.check(
  Schema.isLessThanOrEqualTo(THREAD_POLICY_MAX_CONTINUATIONS),
);
const PluginContinuationPolicy = Schema.Struct({
  type: Schema.Literal("plugin"),
  ...ThreadPolicyContinuationHandler.fields,
  maxContinuations: ContinuationLimit,
});

export const ThreadKindDeclaration = Schema.Struct({
  localId: ThreadKindIdentity.fields.localId,
  contractVersion: ThreadKindIdentity.fields.contractVersion,
  configVersion: PositiveInt,
  routing: Schema.Union([BuiltinChatPolicy, PluginRoutingPolicy]),
  continuation: Schema.Union([BuiltinChatPolicy, PluginContinuationPolicy]),
});
export type ThreadKindDeclaration = typeof ThreadKindDeclaration.Type;

export const ThreadPolicyWorkOwner = Schema.Struct({
  pluginId: ThreadKindIdentity.fields.pluginId,
  domainId: PluginRoutingPolicy.fields.domainId,
  kindLocalId: ThreadKindIdentity.fields.localId,
  kindContractVersion: ThreadKindIdentity.fields.contractVersion,
  bindingRevision: PositiveInt,
  key: Identifier.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/)),
});
export type ThreadPolicyWorkOwner = typeof ThreadPolicyWorkOwner.Type;

export const ThreadPolicyWorkTarget = Schema.Struct({
  parentRunId: RunId,
  taskId: NodeId,
  childThreadId: ThreadId,
  key: ThreadPolicyWorkOwner.fields.key,
});
export type ThreadPolicyWorkTarget = typeof ThreadPolicyWorkTarget.Type;

export const ThreadPolicyActiveExecution = Schema.Struct({
  attemptId: RunAttemptId,
  providerThreadId: ProviderThreadId,
  providerTurnId: ProviderTurnId,
});
export type ThreadPolicyActiveExecution = typeof ThreadPolicyActiveExecution.Type;

/** A durable host control request; its notice ID identifies the exact owned execution operation. */
export const ThreadPolicyInterruptMarker = Schema.Struct({
  sourceCommandId: CommandId,
  runId: RunId,
  ...ThreadPolicyActiveExecution.fields,
});
export type ThreadPolicyInterruptMarker = typeof ThreadPolicyInterruptMarker.Type;

/** The host stamps an admitted run; plugins cannot claim ownership of arbitrary child work. */
export const ThreadPolicyRunWork = Schema.Struct({
  parentThreadId: ThreadId,
  parentRunId: RunId,
  taskId: NodeId,
  owner: ThreadPolicyWorkOwner,
  key: ThreadPolicyWorkOwner.fields.key,
  commandId: CommandId,
  queuedOrdinal: NonNegativeInt,
  origin: Schema.optionalKey(Schema.Literal("create")),
});
export type ThreadPolicyRunWork = typeof ThreadPolicyRunWork.Type;

const ThreadPolicyConfiguration = Schema.Json.check(
  Schema.makeFilter(
    (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 65_536,
    { message: "Thread policy configuration exceeds the size limit." },
  ),
);

export const ThreadPolicySelection = Schema.Struct({
  kind: ThreadKindIdentity,
  configVersion: PositiveInt,
  config: ThreadPolicyConfiguration,
});
export type ThreadPolicySelection = typeof ThreadPolicySelection.Type;

export const ThreadPolicyDefaultSelection = Schema.Union([
  ThreadPolicySelection,
  Schema.Literal("distribution"),
  Schema.Null,
]);
export type ThreadPolicyDefaultSelection = typeof ThreadPolicyDefaultSelection.Type;

export const ThreadPolicyBinding = Schema.Struct({
  ...ThreadPolicySelection.fields,
  revision: PositiveInt,
});
export type ThreadPolicyBinding = typeof ThreadPolicyBinding.Type;

export const ThreadPolicySummary = Schema.Struct({
  kind: ThreadKindIdentity,
  configVersion: PositiveInt,
  revision: PositiveInt,
});
export type ThreadPolicySummary = typeof ThreadPolicySummary.Type;

/** Captured by the host; a continuation cannot replace its owner or reset its chain budget. */
export const ThreadPolicyContinuationLineage = Schema.Struct({
  binding: ThreadPolicySummary,
  handler: ThreadPolicyContinuationHandler,
  originRunId: RunId,
  depth: NonNegativeInt.check(Schema.isLessThanOrEqualTo(THREAD_POLICY_MAX_CONTINUATIONS)),
  maxContinuations: ContinuationLimit,
}).check(
  Schema.makeFilter((value) => value.depth <= value.maxContinuations, {
    message: "Thread continuation depth exceeds its captured limit.",
  }),
);
export type ThreadPolicyContinuationLineage = typeof ThreadPolicyContinuationLineage.Type;

export const BUILTIN_CHAT_POLICY_BINDING: ThreadPolicyBinding = Object.freeze({
  kind: Object.freeze({ pluginId: "t3.chat", localId: "chat", contractVersion: "1" }),
  configVersion: 1,
  config: Object.freeze({}),
  revision: 1,
});

export const threadPolicyBindingOf = (thread: {
  readonly policyBinding?: ThreadPolicyBinding | undefined;
}): ThreadPolicyBinding => thread.policyBinding ?? BUILTIN_CHAT_POLICY_BINDING;

export const threadPolicySummaryOf = (thread: {
  readonly policyBinding?: ThreadPolicyBinding | undefined;
}): ThreadPolicySummary => {
  const { kind, configVersion, revision } = threadPolicyBindingOf(thread);
  return { kind, configVersion, revision };
};

export const ThreadPolicyHistoryEntry = Schema.Struct({
  binding: ThreadPolicyBinding,
  selectedAt: IsoDateTime,
});
export type ThreadPolicyHistoryEntry = typeof ThreadPolicyHistoryEntry.Type;

export const THREAD_POLICY_HISTORY_MAX_BYTES = 262_144;

export const ThreadPolicyHistoryPage = Schema.Struct({
  entries: Schema.Array(ThreadPolicyHistoryEntry).check(Schema.isMaxLength(100)),
  nextBeforeRevision: Schema.NullOr(PositiveInt),
}).check(
  Schema.makeFilter(
    (value) =>
      new TextEncoder().encode(JSON.stringify(value)).byteLength <= THREAD_POLICY_HISTORY_MAX_BYTES,
    { message: "Thread policy history exceeds the page size limit." },
  ),
);
export type ThreadPolicyHistoryPage = typeof ThreadPolicyHistoryPage.Type;

export const ThreadPolicyHistoryInput = Schema.Struct({
  threadId: ThreadId,
  beforeRevision: Schema.optional(PositiveInt),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(100))),
});
export type ThreadPolicyHistoryInput = typeof ThreadPolicyHistoryInput.Type;

export const ThreadPolicyAvailability = Schema.Union([
  Schema.Struct({ available: Schema.Literal(true) }),
  Schema.Struct({
    available: Schema.Literal(false),
    reason: Schema.Literals(["unavailable", "incompatible", "invalid-config"]),
  }),
]);

export const ThreadPolicyState = Schema.Struct({
  binding: ThreadPolicyBinding,
  availability: ThreadPolicyAvailability,
  history: ThreadPolicyHistoryPage,
});
export type ThreadPolicyState = typeof ThreadPolicyState.Type;

export class ThreadPolicyRefusal extends Schema.TaggedError<ThreadPolicyRefusal>()(
  "ThreadPolicyRefusal",
  {
    threadId: ThreadId,
    reason: Schema.Literals([
      "unavailable",
      "incompatible",
      "invalid-config",
      "invalid-decision",
      "refused",
      "stale-binding",
      "stale-decision",
      "busy",
    ]),
    expectedRevision: Schema.optional(PositiveInt),
    actualRevision: Schema.optional(PositiveInt),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "unavailable":
        return "The selected thread policy is unavailable.";
      case "incompatible":
        return "The selected thread policy is incompatible.";
      case "invalid-config":
        return "The selected thread policy configuration is invalid.";
      case "invalid-decision":
        return "The selected thread policy returned an invalid decision.";
      case "refused":
        return "The selected thread policy refused the message.";
      case "stale-binding":
        return "The selected thread policy changed before the command committed.";
      case "stale-decision":
        return "The state used by the thread policy changed. Retry the message.";
      case "busy":
        return "The thread policy cannot change while the thread has unfinished work.";
    }
  }
}

export const ThreadPolicyScope = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  threadId: ThreadId,
});
export type ThreadPolicyScope = typeof ThreadPolicyScope.Type;

export const ThreadPolicyApprovalStatus = Schema.Literals([
  "pending",
  "approved",
  "declined",
  "expired",
  "cancelled",
  "stale",
]);
export type ThreadPolicyApprovalStatus = typeof ThreadPolicyApprovalStatus.Type;

export const ThreadPolicyApproval = Schema.Struct({
  id: Identifier,
  scope: ThreadPolicyScope,
  sourceCommandId: CommandId,
  digest: Identifier,
  binding: ThreadPolicyBinding,
  summary: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(1000)),
  requestedAt: IsoDateTime,
  expiresAt: IsoDateTime,
  status: ThreadPolicyApprovalStatus,
  resolvedAt: Schema.optionalKey(IsoDateTime),
  resultSequence: Schema.optionalKey(NonNegativeInt),
});
export type ThreadPolicyApproval = typeof ThreadPolicyApproval.Type;

export const ThreadPolicyApprovalListInput = Schema.Struct({
  scope: ThreadPolicyScope,
  limit: Schema.optionalKey(PositiveInt.check(Schema.isLessThanOrEqualTo(100))),
});
export type ThreadPolicyApprovalListInput = typeof ThreadPolicyApprovalListInput.Type;

export const ThreadPolicyApprovalRespondRequest = Schema.Struct({
  scope: ThreadPolicyScope,
  proposalId: Identifier,
  commandId: CommandId,
  digest: Identifier,
  decision: Schema.Literals(["approve", "decline"]),
});
export type ThreadPolicyApprovalRespondRequest = typeof ThreadPolicyApprovalRespondRequest.Type;

export const ThreadPolicyApprovalRespondResult = Schema.Struct({
  commandId: CommandId,
  sequence: NonNegativeInt,
  approval: ThreadPolicyApproval,
});
export type ThreadPolicyApprovalRespondResult = typeof ThreadPolicyApprovalRespondResult.Type;

export const ThreadPolicyApprovalRecoveryResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("missing"), commandId: CommandId }),
  Schema.Struct({
    status: Schema.Literal("committed"),
    ...ThreadPolicyApprovalRespondResult.fields,
  }),
]);
export type ThreadPolicyApprovalRecoveryResult = typeof ThreadPolicyApprovalRecoveryResult.Type;

export const ThreadPolicyReadInput = Schema.Struct({
  scope: ThreadPolicyScope,
  beforeRevision: Schema.optional(PositiveInt),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(100))),
});
export type ThreadPolicyReadInput = typeof ThreadPolicyReadInput.Type;

export const ThreadPolicyRebindRequest = Schema.Struct({
  scope: ThreadPolicyScope,
  commandId: CommandId,
  expectedBindingRevision: PositiveInt,
  selection: ThreadPolicySelection,
});
export type ThreadPolicyRebindRequest = typeof ThreadPolicyRebindRequest.Type;

const ThreadPolicyCommitted = Schema.Struct({
  status: Schema.Literal("committed"),
  commandId: CommandId,
  binding: ThreadPolicyBinding,
  sequence: NonNegativeInt,
});

export const ThreadPolicyRebindResult = Schema.Struct({
  ...ThreadPolicyCommitted.fields,
  replayed: Schema.Boolean,
});
export type ThreadPolicyRebindResult = typeof ThreadPolicyRebindResult.Type;

export const ThreadPolicyRecoveryResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("missing"), commandId: CommandId }),
  ThreadPolicyCommitted,
  Schema.Struct({
    status: Schema.Literal("rejected"),
    commandId: CommandId,
    refusal: Schema.optional(ThreadPolicyRefusal),
  }),
]);
export type ThreadPolicyRecoveryResult = typeof ThreadPolicyRecoveryResult.Type;

export class ThreadPolicyOperationError extends Schema.TaggedError<ThreadPolicyOperationError>()(
  "ThreadPolicyOperationError",
  {
    code: Schema.Literals([
      "invalid-scope",
      "forbidden",
      "invalid-input",
      "command-conflict",
      "refused",
      "unavailable",
      "internal",
    ]),
    refusal: Schema.optional(ThreadPolicyRefusal),
  },
) {
  override get message(): string {
    switch (this.code) {
      case "invalid-scope":
        return "The thread no longer belongs to this environment and project.";
      case "forbidden":
        return "This connection cannot perform the thread policy operation.";
      case "invalid-input":
        return "The thread policy request is invalid.";
      case "command-conflict":
        return "This command ID belongs to a different request.";
      case "refused":
        return this.refusal?.message ?? "The thread policy request was refused.";
      case "unavailable":
        return "The thread policy operation is unavailable.";
      case "internal":
        return "The thread policy operation could not be completed.";
    }
  }
}
