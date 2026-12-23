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

const ThreadKindLocalId = Identifier.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9._-]*$/));

export const ThreadKindIdentity = Schema.Struct({
  pluginId: Identifier,
  localId: ThreadKindLocalId,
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
  localId: ThreadKindLocalId,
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
  localId: ThreadKindLocalId,
  contractVersion: Identifier,
  configVersion: PositiveInt,
  routing: Schema.Union([BuiltinChatPolicy, PluginRoutingPolicy]),
  continuation: Schema.Union([BuiltinChatPolicy, PluginContinuationPolicy]),
  /** Opt-in check before a bound thread's `delegate_task` starts a child. It can only deny. */
  delegation: Schema.optionalKey(Schema.Struct({ type: Schema.Literal("plugin") })),
});
export type ThreadKindDeclaration = typeof ThreadKindDeclaration.Type;

const WorkKey = Identifier.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/));

export const ThreadPolicyWorkOwner = Schema.Struct({
  pluginId: ThreadKindIdentity.fields.pluginId,
  domainId: PluginRoutingPolicy.fields.domainId,
  kindLocalId: ThreadKindIdentity.fields.localId,
  kindContractVersion: ThreadKindIdentity.fields.contractVersion,
  bindingRevision: PositiveInt,
  key: WorkKey,
});
export type ThreadPolicyWorkOwner = typeof ThreadPolicyWorkOwner.Type;

export const ThreadPolicyWorkTarget = Schema.Struct({
  parentRunId: RunId,
  taskId: NodeId,
  childThreadId: ThreadId,
  key: WorkKey,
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
  key: WorkKey,
  commandId: CommandId,
  queuedOrdinal: NonNegativeInt,
  origin: Schema.optionalKey(Schema.Literal("create")),
});
export type ThreadPolicyRunWork = typeof ThreadPolicyRunWork.Type;

export const ThreadPolicyConfiguration = Schema.Json.check(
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

/** `null` selects built-in chat; `"distribution"` opts into the selection manifest's default. */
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

/**
 * What a thread carries: its configuration stays in the policy history so full thread payloads
 * and events never ship a plugin's configuration.
 */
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

export const isBuiltinChatPolicy = (policy: { readonly kind: ThreadKindIdentity }): boolean =>
  policy.kind.pluginId === BUILTIN_CHAT_POLICY_BINDING.kind.pluginId;

export const threadPolicySummaryOf = (policy: {
  readonly kind: ThreadKindIdentity;
  readonly configVersion: number;
  readonly revision: number;
}): ThreadPolicySummary => ({
  kind: policy.kind,
  configVersion: policy.configVersion,
  revision: policy.revision,
});

/** Threads written before policies existed use built-in chat. */
export const threadPolicyOf = (thread: {
  readonly policy?: ThreadPolicySummary | undefined;
}): ThreadPolicySummary => thread.policy ?? threadPolicySummaryOf(BUILTIN_CHAT_POLICY_BINDING);

/** A thread's revision changes with every selection, so it identifies the whole binding. */
export const sameThreadPolicy = (
  left: { readonly kind: ThreadKindIdentity; readonly revision: number },
  right: { readonly kind: ThreadKindIdentity; readonly revision: number },
): boolean =>
  left.revision === right.revision &&
  left.kind.pluginId === right.kind.pluginId &&
  left.kind.localId === right.kind.localId &&
  left.kind.contractVersion === right.kind.contractVersion;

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
    /** Replaces the general advice for `reason` when the host knows the actual fault. */
    detail: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    if (this.detail !== undefined) return this.detail;
    switch (this.reason) {
      case "unavailable":
        return "The selected thread policy is unavailable. Restore its plugin before sending another message. Thread history and Stop remain available.";
      case "incompatible":
        return "The selected thread policy requires a compatible plugin version. Thread history and Stop remain available.";
      case "invalid-config":
        return "The selected thread policy configuration is invalid. Correct it before sending another message. Thread history and Stop remain available.";
      case "invalid-decision":
        return "The selected thread policy returned an invalid decision. Update or correct its plugin before sending another message. Thread history and Stop remain available.";
      case "refused":
        return "The selected thread policy refused this message. Review its configuration or use a compatible thread kind. Thread history and Stop remain available.";
      case "stale-decision":
        return "The state the thread policy decided on changed. Retry the message.";
      case "stale-binding":
        return "The thread policy changed before this command committed. Refresh the thread and retry with its current selection.";
      case "busy":
        return "The thread policy cannot change while this thread has unfinished work. Finish or cancel queued and active work, and resolve pending approvals before trying again.";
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
  binding: ThreadPolicySummary,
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

export const ThreadPolicyApprovalMessageInput = Schema.Struct({
  scope: ThreadPolicyScope,
  proposalId: Identifier,
});
export type ThreadPolicyApprovalMessageInput = typeof ThreadPolicyApprovalMessageInput.Type;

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
