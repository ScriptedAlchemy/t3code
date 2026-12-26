import { EventId, CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type ThreadPolicyApprovalMessage,
} from "@t3tools/contracts/orchestrationV2";
import {
  ThreadPolicyRefusal,
  type ThreadPolicyApproval,
  type ThreadPolicyScope,
} from "@t3tools/contracts/threadPolicy";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { canonicalJson, stableId } from "../plugins/DomainPlanner.ts";
import { StoredApproval } from "../plugins/ThreadPolicyApprovalStore.ts";
import { CapturedRoutingApproval } from "../plugins/ThreadPolicyRouting.ts";
import { CapturedContinuationApproval } from "../plugins/ThreadPolicyContinuation.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

export const RequestPrincipal = Context.Reference<string>(
  "t3/orchestration-v2/PolicyApproval/RequestPrincipal",
  { defaultValue: () => "host" },
);

export const SourceFingerprint = Context.Reference<string | undefined>(
  "t3/orchestration-v2/PolicyApproval/SourceFingerprint",
  { defaultValue: () => undefined },
);

export const ProposalsAllowed = Context.Reference<boolean>(
  "t3/orchestration-v2/PolicyApproval/ProposalsAllowed",
  { defaultValue: () => true },
);

export function sourceFingerprint(command: OrchestrationV2Command): string {
  return stableId("thread-policy-approval-source", canonicalJson(command));
}

const ApprovalWitness = Schema.String.check(Schema.isMaxLength(1_048_576));
const RoutingApprovalPayload = Schema.Struct({
  command: OrchestrationV2Command,
  routing: CapturedRoutingApproval,
  witness: ApprovalWitness,
  sourceFingerprint: Schema.optionalKey(
    Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
  ),
});
const ContinuationApprovalPayload = Schema.Struct({
  source: Schema.Literal("continuation"),
  commandId: CommandId,
  continuation: CapturedContinuationApproval,
  witness: ApprovalWitness,
});
export const ApprovalPayload = Schema.Union([RoutingApprovalPayload, ContinuationApprovalPayload]);
export type ApprovalPayload = typeof ApprovalPayload.Type;

const payloadCodec = Schema.fromJsonString(ApprovalPayload);
const encodePayload = Schema.encodeSync(payloadCodec);
const decodePayload = Schema.decodeSync(payloadCodec);
const decodeJson = Schema.decodeSync(Schema.fromJsonString(Schema.Json));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));
const decodeStored = Schema.decodeSync(StoredApproval);

export function supportsSource(
  command: OrchestrationV2ServerCommand,
): command is Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> {
  return (
    command.type === "message.dispatch" &&
    (command.dispatchMode.type === "start_immediately" ||
      command.dispatchMode.type === "queue_after_active") &&
    command.restartContinuationOfRunId === undefined &&
    command.usageLimitContinuationOfRunId === undefined &&
    command.manualContinuationOfRunId === undefined &&
    command.steerFollowUpOfRunId === undefined &&
    command.steerFollowUpAfterRunOrdinal === undefined &&
    command.usageLimitRecoveryRequestId === undefined &&
    command.delegatedCompletion === undefined &&
    command.notification === undefined &&
    command.guestMessageId === undefined &&
    command.idleCompaction === undefined &&
    (command.deliveryIntent === undefined || command.deliveryIntent === "auto")
  );
}

export const readWitness = Effect.fn("PolicyApproval.readWitness")(function* (threadId: ThreadId) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const thread = yield* projections.getThread(threadId);
  const records = yield* projections.getThreadRecords(threadId, ["runs", "runtimeRequests"], {
    runStatuses: ["preparing", "queued", "starting", "running", "waiting"],
    includeLatestExecutedRun: true,
    runLimit: 257,
    runtimeRequestStatuses: ["pending"],
  });
  if (
    records.runs.length > 256 ||
    records.runtimeRequests.length > 256 ||
    thread.deletedAt !== null ||
    thread.archivedAt !== null ||
    thread.lineage.relationshipToParent === "subagent"
  )
    return yield* new ThreadPolicyRefusal({ threadId, reason: "stale-decision" });
  // Dropping a queued run does no work, so one that later work already passed is left out.
  // If it runs after all, it becomes the latest executed run and changes the witness.
  const latest = latestExecutedRun(records.runs);
  const runs = records.runs.filter(
    (run) => run.status !== "queued" || latest === null || run.ordinal > latest.ordinal,
  );
  // Streaming and presentation writes advance core revisions. Only state that can
  // change admission belongs in the durable witness; fresh revisions fence commit.
  return canonicalJson({
    thread: {
      id: thread.id,
      createdAt: DateTime.formatIso(thread.createdAt),
      projectId: thread.projectId,
      binding: yield* projections.getThreadPolicyBinding(thread),
      providerInstanceId: thread.providerInstanceId,
      modelSelection: thread.modelSelection,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      branch: thread.branch,
      worktreePath: thread.worktreePath,
      activeProviderThreadId: thread.activeProviderThreadId,
      historyOrigin: thread.historyOrigin,
      linkOrigin: thread.linkOrigin,
      delegatedFrom: thread.delegatedFrom,
      workflowRun: thread.workflowRun,
      lineage: thread.lineage,
      forkedFrom: thread.forkedFrom,
      toolOverrides: thread.toolOverrides,
      limitRecovery: thread.limitRecovery,
      rollbackRequestId: thread.rollbackRequestId,
    },
    runs: runs.map((run) => ({
      id: run.id,
      ordinal: run.ordinal,
      status: run.status,
      providerInstanceId: run.providerInstanceId,
      modelSelection: run.modelSelection,
      providerThreadId: run.providerThreadId,
      rootNodeId: run.rootNodeId,
      activeAttemptId: run.activeAttemptId,
      userMessageId: run.userMessageId,
      queueHeld: run.queueHeld,
      queuePosition: run.queuePosition,
      explicitQueue: run.explicitQueue,
      steerWhenReadyRunId: run.steerWhenReadyRunId,
      checkpointId: run.checkpointId,
      contextHandoffId: run.contextHandoffId,
      policyWork: run.policyWork,
      delegatedTaskId: run.delegatedTaskId,
    })),
    requests: records.runtimeRequests,
  });
});

export function readPayload(record: StoredApproval): ApprovalPayload {
  const payload = decodePayload(encodeJson(record.payload));
  if ("continuation" in payload) {
    if (
      payload.commandId !== record.sourceCommandId ||
      payload.continuation.request.observation.threadId !== record.scope.threadId ||
      canonicalJson(payload.continuation.binding) !== canonicalJson(record.binding)
    )
      throw new ThreadPolicyRefusal({
        threadId: record.scope.threadId,
        reason: "invalid-decision",
      });
    return payload;
  }
  if (
    !supportsSource(payload.command) ||
    payload.command.commandId !== record.sourceCommandId ||
    payload.command.threadId !== record.scope.threadId ||
    payload.routing.request.command.commandId !== record.sourceCommandId ||
    canonicalJson(payload.routing.binding) !== canonicalJson(record.binding)
  )
    throw new ThreadPolicyRefusal({ threadId: record.scope.threadId, reason: "invalid-decision" });
  return payload;
}

export function matchesSource(
  record: StoredApproval,
  input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly principal: string;
    readonly sourceFingerprint?: string;
    readonly scope?: ThreadPolicyScope;
  },
): boolean {
  if (
    !supportsSource(input.command) ||
    record.sourceCommandId !== input.command.commandId ||
    record.scope.threadId !== input.command.threadId ||
    record.requestingPrincipal !== input.principal ||
    (input.scope !== undefined && canonicalJson(record.scope) !== canonicalJson(input.scope))
  )
    return false;
  const payload = readPayload(record);
  if (!("routing" in payload)) return false;
  return payload.sourceFingerprint === undefined
    ? canonicalJson(payload.command) === canonicalJson(input.command)
    : payload.sourceFingerprint === input.sourceFingerprint;
}

/** The message approving would send, or null when it sends none. */
export function heldMessage(payload: ApprovalPayload): ThreadPolicyApprovalMessage | null {
  if ("continuation" in payload) {
    const { decision } = payload.continuation;
    return decision.type === "continue"
      ? { createdBy: "agent", text: decision.message.text, attachments: [] }
      : null;
  }
  if (!supportsSource(payload.command)) return null;
  const { createdBy, text, context, attachments } = payload.command;
  return {
    createdBy: createdBy === "agent" ? "agent" : "user",
    text,
    ...(context === undefined ? {} : { context }),
    attachments,
  };
}

export function capturedPlan(payload: ApprovalPayload) {
  return "routing" in payload
    ? { plan: payload.routing.plan, logicalTime: payload.routing.request.logicalTime }
    : {
        plan: payload.continuation.decision.plan,
        logicalTime: payload.continuation.request.logicalTime,
      };
}

export function continuationIdentity(
  record: StoredApproval,
  capture: CapturedContinuationApproval,
) {
  return {
    observationId: capture.request.observation.observationId,
    commandId: record.sourceCommandId,
    proposalId: record.id,
  };
}

function createPendingProposal(
  input: {
    readonly scope: ThreadPolicyScope;
    readonly summary: string;
    readonly now: DateTime.Utc;
  },
  payload: ApprovalPayload,
  requestingPrincipal: string,
): StoredApproval {
  const { sourceCommandId, binding } =
    "routing" in payload
      ? { sourceCommandId: payload.command.commandId, binding: payload.routing.binding }
      : { sourceCommandId: payload.commandId, binding: payload.continuation.binding };
  const requestedAt = DateTime.formatIso(input.now);
  const immutable = {
    scope: input.scope,
    sourceCommandId,
    binding,
    summary: input.summary,
    requestedAt,
    expiresAt: DateTime.formatIso(DateTime.add(input.now, { hours: 24 })),
    payload: decodeJson(encodePayload(payload)),
    requestingPrincipal,
  };
  return decodeStored({
    ...immutable,
    id: stableId("thread-policy-approval", canonicalJson(input.scope), sourceCommandId),
    digest: stableId("thread-policy-approval-digest", canonicalJson(immutable)),
    status: "pending",
  });
}

export function createContinuationProposal(input: {
  readonly scope: ThreadPolicyScope;
  readonly commandId: CommandId;
  readonly continuation: CapturedContinuationApproval;
  readonly witness: string;
  readonly summary: string;
  readonly now: DateTime.Utc;
}): StoredApproval {
  return createPendingProposal(
    input,
    {
      source: "continuation",
      commandId: input.commandId,
      continuation: input.continuation,
      witness: input.witness,
    },
    "host/thread-policy-continuation",
  );
}

export function createProposal(input: {
  readonly scope: ThreadPolicyScope;
  readonly command: OrchestrationV2Command;
  readonly routing: CapturedRoutingApproval;
  readonly witness: string;
  readonly summary: string;
  readonly principal: string;
  readonly sourceFingerprint?: string;
  readonly now: DateTime.Utc;
}): StoredApproval {
  return createPendingProposal(
    input,
    {
      command: input.command,
      routing: input.routing,
      witness: input.witness,
      ...(input.sourceFingerprint === undefined
        ? {}
        : { sourceFingerprint: input.sourceFingerprint }),
    },
    input.principal,
  );
}

export const expiryCommand = (scope: ThreadPolicyScope, now: DateTime.Utc) => ({
  commandId: CommandId.make(
    // A moved thread can have approvals from both projects due at once.
    stableId(
      "thread-policy-approval-expiry",
      scope.projectId,
      scope.threadId,
      DateTime.formatIso(now),
    ),
  ),
  threadId: scope.threadId,
  commandType: "thread.policy.approvals.expire" as const,
  acceptedAt: now,
  approvalExpiryScope: scope,
  events: [],
  effects: [],
});

export function notice(
  approval: ThreadPolicyApproval,
  commandId: CommandId,
  now: DateTime.Utc,
): OrchestrationV2DomainEvent {
  return {
    type: "turn-item.updated",
    id: EventId.make(
      stableId("thread-policy-approval-event", approval.id, approval.status, commandId),
    ),
    threadId: approval.scope.threadId,
    occurredAt: now,
    payload: {
      type: "system_notice",
      id: ProjectionStore.policyApprovalNoticeId(approval.id),
      threadId: approval.scope.threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: "Approval requested",
      startedAt: DateTime.makeUnsafe(approval.requestedAt),
      completedAt: now,
      updatedAt: now,
      message: approval.summary,
      policyApproval: approval,
      level: "info",
    },
  };
}
