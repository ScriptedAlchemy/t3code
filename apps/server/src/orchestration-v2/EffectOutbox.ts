import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  MessageId,
  NodeId,
  NonNegativeInt,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestrationV2ProviderThread,
  OrchestrationV2ThreadReference,
} from "@t3tools/contracts/orchestrationV2";
import { PluginOperationScope } from "@t3tools/contracts/plugins";
import {
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
  ProviderInteractionMode,
  RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import { ThreadPolicyRunWork } from "@t3tools/contracts/threadPolicy";
import {
  FEATURE_TASK_MAX_TIMEOUT_MS,
  FeatureDomainDeclaration,
  FeatureDomainIdentifier,
  type FeatureTaskClaim,
  FeatureTaskDeclaration,
  FeatureTaskRequest,
} from "@t3tools/plugin-api/feature-domain";
import * as Context from "effect/Context";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { forkParked } from "../serverActivation.ts";
import { DelegatedStopScope } from "./PolicyWorkStop.ts";
import { isBeforeProviderStart } from "./ProviderStartEvidence.ts";
import { recoverableSteerEffect } from "./steerDeliveryDecisions.ts";

export const PluginTaskRequest = Schema.Struct({
  type: Schema.Literal("plugin.task"),
  pluginId: FeatureDomainIdentifier,
  releaseId: FeatureDomainIdentifier,
  domainId: FeatureDomainIdentifier,
  stateVersion: FeatureDomainDeclaration.fields.stateVersion,
  scope: PluginOperationScope,
  // Issued by the host only when a validated command directly schedules the task.
  workerCheckout: Schema.optionalKey(FeatureDomainIdentifier),
  task: FeatureTaskRequest,
  policy: FeatureTaskDeclaration,
});
export type PluginTaskRequest = typeof PluginTaskRequest.Type;

export type PluginTaskResourceLimits = Readonly<
  Partial<Record<NonNullable<FeatureTaskDeclaration["resourceClass"]>, number>>
>;
const defaultTaskResourceLimits = { general: 4, cpu: 1, network: 4, generation: 2 } as const;

export interface PluginTaskEligibility {
  readonly pluginId: string;
  readonly domainId: string;
  readonly stateVersion: number;
  readonly minimumStateVersion?: number;
  readonly generation: string;
  readonly policy: FeatureTaskDeclaration;
}

export function matchesPluginTask(
  request: PluginTaskRequest,
  eligible: PluginTaskEligibility,
): boolean {
  return (
    request.pluginId === eligible.pluginId &&
    request.domainId === eligible.domainId &&
    request.stateVersion === eligible.stateVersion &&
    request.task.localId === eligible.policy.localId &&
    request.task.version === eligible.policy.version &&
    request.policy.localId === eligible.policy.localId &&
    request.policy.version === eligible.policy.version &&
    request.policy.lane === eligible.policy.lane &&
    request.policy.resourceClass === eligible.policy.resourceClass &&
    (request.policy.coalescing ?? "none") === (eligible.policy.coalescing ?? "none") &&
    (request.policy.cancellation ?? "thread") === (eligible.policy.cancellation ?? "thread") &&
    request.policy.sources === eligible.policy.sources &&
    request.policy.recovery === eligible.policy.recovery &&
    request.policy.maxAttempts === eligible.policy.maxAttempts &&
    request.policy.timeoutMs === eligible.policy.timeoutMs &&
    request.policy.retryDelayMs === eligible.policy.retryDelayMs
  );
}

export interface EffectClaimFence {
  readonly effectId: string;
  readonly commandId: string;
  readonly workerId: string;
  readonly claimId: string;
  readonly attemptCount: number;
}

export const claimFence = (effect: OrchestrationEffectV2, workerId: string): EffectClaimFence => ({
  effectId: effect.id,
  commandId: effect.commandId,
  workerId,
  claimId: effect.claimId,
  attemptCount: effect.attemptCount,
});

export const taskClaimFence = (claim: FeatureTaskClaim): EffectClaimFence => ({
  effectId: claim.taskId,
  commandId: claim.commandId,
  workerId: claim.workerId,
  claimId: claim.claimId,
  attemptCount: claim.attempt,
});

type EffectSettlement =
  | EffectClaimFence
  | {
      readonly effectId: string;
      readonly workerId: string;
      readonly commandId?: never;
      readonly attemptCount?: never;
    };

export const PolicyOwnedInterruptTarget = Schema.Struct({
  requestId: TurnItemId,
  sourceCommandId: CommandId,
  runId: RunId,
  messageId: MessageId,
  policyWork: ThreadPolicyRunWork,
  attemptId: RunAttemptId,
  providerThreadId: ProviderThreadId,
  providerTurnId: ProviderTurnId,
  providerSessionId: ProviderSessionId,
  nativeThreadId: Schema.String,
  nativeTurnId: Schema.String,
  runtimeGeneration: Schema.String,
});
export type PolicyOwnedInterruptTarget = typeof PolicyOwnedInterruptTarget.Type;

export const OrchestrationEffectRequestV2 = Schema.Union([
  PluginTaskRequest,
  Schema.Struct({
    type: Schema.Literal("provider-runtime.continue"),
    sourceRunId: RunId,
    /** Queued runs only a restart paused, including those from earlier restarts of the same turn. */
    unheldQueuedRunIds: Schema.optional(Schema.Array(RunId)),
    processLossCount: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    /** Set when the provider process exited under a live server; absent means a server restart. */
    cause: Schema.optional(Schema.Literal("provider_exit")),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.detach"),
    providerSessionId: ProviderSessionId,
    detail: Schema.optional(Schema.String),
    revokeMcpCredential: Schema.optional(Schema.Boolean),
    handoffProviderThread: Schema.optional(Schema.toCodecJson(OrchestrationV2ProviderThread)),
    handoffRunId: Schema.optional(RunId),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.apply-model-selection"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    modelSelection: ModelSelection,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-session.apply-thread-title"),
    title: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.start"),
    runId: RunId,
    admissionWait: Schema.optionalKey(
      Schema.Struct({
        reason: Schema.Literal("thread-policy"),
        attemptId: RunAttemptId,
        policyWork: ThreadPolicyRunWork,
      }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.interrupt"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    subagent: Schema.optional(Schema.Struct({ id: NodeId, nativeTaskId: Schema.String })),
    keepDelegatedTasks: Schema.optional(Schema.Literal(true)),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.interrupt-exact"),
    target: PolicyOwnedInterruptTarget,
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.steer"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    messageId: MessageId,
    modelSelection: Schema.optional(ModelSelection),
    steerFollowUpAfterRunOrdinal: Schema.optional(NonNegativeInt),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-turn.restart"),
    providerSessionId: ProviderSessionId,
    providerThreadId: ProviderThreadId,
    providerTurnId: ProviderTurnId,
    interruptedAttemptId: RunAttemptId,
    runId: RunId,
    sessionTransition: Schema.optional(
      Schema.Union([
        Schema.Struct({
          type: Schema.Literal("replace"),
          replacementProviderSessionId: ProviderSessionId,
          handoffProviderThread: Schema.optional(Schema.toCodecJson(OrchestrationV2ProviderThread)),
        }),
        Schema.Struct({ type: Schema.Literal("detach") }),
      ]),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("runtime-request.respond"),
    providerSessionId: ProviderSessionId,
    requestId: RuntimeRequestId,
    decision: Schema.optional(ProviderApprovalDecision),
    feedback: Schema.optional(Schema.String),
    answers: Schema.optional(ProviderUserInputAnswers),
  }),
  Schema.Struct({
    type: Schema.Literal("provider-thread.rollback"),
    restoreFiles: Schema.optional(Schema.Boolean),
    providerThreadId: ProviderThreadId,
    checkpointId: CheckpointId,
    scopeId: CheckpointScopeId,
  }),
  Schema.Struct({
    type: Schema.Literal("checkpoint.capture"),
    runId: RunId,
    scopeId: CheckpointScopeId,
  }),
  // Its own `threadId` is made up, so a version that cannot read this job blocks no thread on it.
  Schema.Struct({
    type: Schema.Literal("unattended-prompt.report"),
    threadId: ThreadId,
    runId: RunId,
  }),
  // Its own `threadId` is made up too, for the same reason.
  Schema.Struct({
    type: Schema.Literal("plugin.wake"),
    threadId: ThreadId,
    projectId: ProjectId,
    pluginId: FeatureDomainIdentifier,
    summary: Schema.String,
    text: Schema.String,
    requestedAt: Schema.String,
    requestedByPerson: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({
    type: Schema.Literal("scheduled-tasks.cleanup"),
  }),
  Schema.Struct({
    type: Schema.Literal("terminal.cleanup"),
  }),
  Schema.Struct({
    type: Schema.Literal("preview.cleanup"),
  }),
  Schema.Struct({
    type: Schema.Literal("attachment.cleanup"),
    attachmentIds: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("thread-content.purge"),
  }),
  Schema.Struct({
    type: Schema.Literal("plugin-data.purge"),
    projectId: ProjectId,
  }),
  Schema.Struct({
    type: Schema.Literal("thread-title.generate"),
    kind: Schema.Union([
      Schema.Struct({ type: Schema.Literal("initial"), messageId: MessageId }),
      Schema.Struct({ type: Schema.Literal("regenerate") }),
    ]),
  }),
  Schema.Struct({
    type: Schema.Literal("delegated-tasks.stop"),
    reason: Schema.optional(Schema.String),
    stoppedBy: Schema.optional(OrchestrationV2ThreadReference),
    scope: Schema.optionalKey(DelegatedStopScope),
    modeLimit: Schema.optionalKey(
      Schema.Struct({ runtimeMode: RuntimeMode, interactionMode: ProviderInteractionMode }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("project-knowledge.scrub-deliveries"),
    projectId: ProjectId,
    removalId: Schema.String,
    afterId: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("project-knowledge.extract"),
    runId: RunId,
    runOutcome: Schema.Literals(["completed", "failed", "interrupted"]),
  }),
  // Written by servers that generated conversation summaries. Queued rows must still decode and settle.
  Schema.Struct({
    type: Schema.Literal("conversation-summary.generate"),
    runId: RunId,
    pass: Schema.optional(NonNegativeInt),
    retry: Schema.optional(NonNegativeInt),
    retryAt: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("model-evaluation.generate"),
    runId: RunId,
    runOutcome: Schema.Literals(["completed", "failed", "interrupted", "cancelled"]),
  }),
]);
export type OrchestrationEffectRequestV2 = typeof OrchestrationEffectRequestV2.Type;

export const REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS = [
  "provider-runtime.continue",
  "provider-session.detach",
  "provider-thread.rollback",
  "checkpoint.capture",
  "unattended-prompt.report",
  "plugin.wake",
  "scheduled-tasks.cleanup",
  "terminal.cleanup",
  "preview.cleanup",
  "attachment.cleanup",
  "thread-content.purge",
  "plugin-data.purge",
  "thread-title.generate",
  "delegated-tasks.stop",
  "project-knowledge.extract",
  "project-knowledge.scrub-deliveries",
  "conversation-summary.generate",
  "model-evaluation.generate",
] as const satisfies ReadonlyArray<OrchestrationEffectRequestV2["type"]>;

/**
 * Model calls that run beside the thread's serial lane, each on its own per-thread lane, so a
 * slow generation never holds back the thread's next turn.
 */
const SIDE_LANE_EFFECT_TYPES = [
  "thread-title.generate",
  "project-knowledge.extract",
  "project-knowledge.scrub-deliveries",
  "conversation-summary.generate",
  "model-evaluation.generate",
] as const satisfies ReadonlyArray<OrchestrationEffectRequestV2["type"]>;

export const PROCESS_BOUND_EFFECT_TYPES = [
  "provider-session.apply-model-selection",
  "provider-session.apply-thread-title",
  "provider-turn.start",
  "provider-turn.interrupt",
  "provider-turn.interrupt-exact",
  "provider-turn.steer",
  "provider-turn.restart",
  "runtime-request.respond",
] as const satisfies ReadonlyArray<OrchestrationEffectRequestV2["type"]>;

export const EFFECT_LANES = ["control", "turns", "titles", "maintenance", "housekeeping"] as const;
export type EffectLane = (typeof EFFECT_LANES)[number];

// Each lane has its own worker pool, so a wedged provider turn cannot starve a Stop or a cleanup.
const EFFECT_LANE_BY_TYPE: Record<OrchestrationEffectRequestV2["type"], EffectLane> = {
  "provider-turn.interrupt": "control",
  "provider-turn.interrupt-exact": "control",
  "runtime-request.respond": "control",
  "provider-session.detach": "control",
  "provider-session.apply-model-selection": "control",
  "provider-session.apply-thread-title": "control",
  "delegated-tasks.stop": "control",
  "provider-thread.rollback": "control",
  "provider-turn.start": "turns",
  "provider-turn.restart": "turns",
  "provider-turn.steer": "turns",
  "provider-runtime.continue": "turns",
  // One slow evaluation fills the maintenance lane, and a wake should start within seconds.
  "plugin.wake": "turns",
  "unattended-prompt.report": "maintenance",
  "thread-title.generate": "titles",
  "project-knowledge.extract": "maintenance",
  "project-knowledge.scrub-deliveries": "maintenance",
  "conversation-summary.generate": "maintenance",
  "model-evaluation.generate": "maintenance",
  "plugin.task": "housekeeping",
  "checkpoint.capture": "housekeeping",
  "scheduled-tasks.cleanup": "housekeeping",
  "terminal.cleanup": "housekeeping",
  "preview.cleanup": "housekeeping",
  "attachment.cleanup": "housekeeping",
  "thread-content.purge": "housekeeping",
  "plugin-data.purge": "housekeeping",
};

const EFFECT_TYPES_BY_LANE: Record<
  EffectLane,
  ReadonlyArray<OrchestrationEffectRequestV2["type"]>
> = (() => {
  const grouped: Record<EffectLane, Array<OrchestrationEffectRequestV2["type"]>> = {
    control: [],
    turns: [],
    titles: [],
    maintenance: [],
    housekeeping: [],
  };
  for (const [effectType, lane] of Object.entries(EFFECT_LANE_BY_TYPE) as Array<
    [OrchestrationEffectRequestV2["type"], EffectLane]
  >) {
    grouped[lane].push(effectType);
  }
  return grouped;
})();

export const lanesForEffects = (
  effects: ReadonlyArray<{
    readonly request: { readonly type: OrchestrationEffectRequestV2["type"] };
  }>,
): ReadonlyArray<EffectLane> => {
  const seen = new Set<EffectLane>();
  for (const effect of effects) {
    seen.add(EFFECT_LANE_BY_TYPE[effect.request.type]);
  }
  return Array.from(seen);
};

export const OrchestrationEffectStatusV2 = Schema.Literals([
  "pending",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);
export type OrchestrationEffectStatusV2 = typeof OrchestrationEffectStatusV2.Type;

/** Receipts deduplicate retries, and restart re-enqueues need far less than a week. Retain failed rows to keep deleted-thread worktrees. */
export const SETTLED_EFFECT_RETENTION = Duration.days(7);
const PRUNE_BATCH_SIZE = 500;

export interface OrchestrationEffectV2 {
  readonly id: string;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly request: OrchestrationEffectRequestV2;
  readonly status: OrchestrationEffectStatusV2;
  readonly attemptCount: number;
  readonly availableAt: string;
  readonly leaseOwner: string | null;
  readonly claimId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly lastError: string | null;
  /** The admitted handler generation at claim time is never persisted across restarts. */
  readonly pluginTaskGeneration?: string;
}

export const requiresEffectCoalescing = (effects: ReadonlyArray<PendingOrchestrationEffectV2>) =>
  effects.some(
    ({ request }) =>
      request.type === "plugin.task" &&
      request.policy.coalescing === "latest" &&
      request.task.coalescingKey !== undefined,
  );

export interface PendingOrchestrationEffectV2 {
  readonly id: string;
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly request: OrchestrationEffectRequestV2;
  readonly availableAt?: DateTime.Utc;
}

export class EffectOutboxError extends Schema.TaggedError<EffectOutboxError>()(
  "EffectOutboxError",
  {
    operation: Schema.String,
    effectId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Orchestration effect outbox ${this.operation} failed${this.effectId === undefined ? "" : ` for ${this.effectId}`}.`;
  }
}

const isEffectOutboxError = Schema.is(EffectOutboxError);

export interface ClaimOptions {
  readonly maxRunningTitleGenerations?: number;
  readonly maxRunningMaintenance?: number;
  readonly maxRunningResources?: PluginTaskResourceLimits;
  readonly pluginTasks?: ReadonlyArray<PluginTaskEligibility>;
  readonly lane?: EffectLane;
  readonly delegateFilter?: "foreground" | readonly [string, string | null][] | undefined;
}

export interface EffectOutboxV2Shape {
  readonly awaitAvailable: (lane: EffectLane) => Effect.Effect<void>;
  /** Wakes up to `count` idle workers in each given lane (every lane by default). */
  readonly notifyAvailable: (
    lanes?: ReadonlyArray<EffectLane>,
    count?: number,
  ) => Effect.Effect<void>;
  /** Persist rows only. Notify workers after the surrounding transaction commits. */
  readonly enqueue: (
    effects: ReadonlyArray<PendingOrchestrationEffectV2>,
  ) => Effect.Effect<void, EffectOutboxError>;
  /** The statements of `enqueue`, for a caller that sends them with its own. */
  readonly prepareEnqueue: (
    effects: ReadonlyArray<PendingOrchestrationEffectV2>,
  ) => Effect.Effect<ReadonlyArray<Statement.Statement<unknown>>, EffectOutboxError>;
  readonly get: (
    effectId: string,
  ) => Effect.Effect<Option.Option<OrchestrationEffectV2>, EffectOutboxError>;
  readonly hasUnsettledCheckpointCapture: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, EffectOutboxError>;
  readonly hasPendingRestartContinuation: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, EffectOutboxError>;
  /** With a message id, only the steers that deliver that message. */
  readonly listUnsettledSteerEffectIds: (
    threadId: ThreadId,
    messageId?: MessageId,
  ) => Effect.Effect<ReadonlyArray<string>, EffectOutboxError>;
  /** Whether an interrupt for this thread has still to reach its provider. */
  readonly hasUnsettledInterrupt: (threadId: ThreadId) => Effect.Effect<boolean, EffectOutboxError>;
  readonly listByCommandId: (
    commandId: CommandId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationEffectV2>, EffectOutboxError>;
  /** Each message's first steer effect: it records which runs were queued before the message. */
  readonly firstSteers: (
    threadId: ThreadId,
    messageIds: ReadonlyArray<MessageId>,
  ) => Effect.Effect<ReadonlyMap<MessageId, OrchestrationEffectV2>, EffectOutboxError>;
  readonly cancelUnsettled: (
    input: { readonly threadId: ThreadId; readonly reason: string } & (
      | {
          readonly effectTypes: ReadonlyArray<OrchestrationEffectRequestV2["type"]>;
          readonly preservePolicyAdmission?: true;
          readonly threadIds?: ReadonlyArray<ThreadId>;
          /** Cancel pending backoffs until due and policy waits until reclaimed. */
          readonly deferredOnly?: true;
          /** Leave steers sent to the thread's other runs. */
          readonly steerRunId?: RunId;
        }
      | { readonly providerStartRunId: RunId }
    ),
  ) => Effect.Effect<ReadonlyArray<string>, EffectOutboxError>;
  readonly policyAdmissionWaits: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationEffectV2>, EffectOutboxError>;
  readonly signalCancellations: (effectIds: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly awaitCancellation: (effectId: string) => Effect.Effect<void>;
  readonly clearCancellation: (effectId: string) => Effect.Effect<void>;
  /** Resolves once the effect is neither pending nor running, or right away when it does not exist. */
  readonly awaitSettled: (effectId: string) => Effect.Effect<void, EffectOutboxError>;
  /** Discover owners without decoding another thread's potentially damaged request. */
  readonly listUnsettledSteerThreadIds: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    EffectOutboxError
  >;
  readonly listUnsettledSteers: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationEffectV2>, EffectOutboxError>;
  /** Resolves once the thread's interrupted turns have been resumed or declined. */
  readonly awaitRestartContinuations: (
    threadId: ThreadId,
  ) => Effect.Effect<void, EffectOutboxError>;
  readonly reconcileAfterProcessLoss: Effect.Effect<
    { readonly requeued: number; readonly cancelled: number },
    EffectOutboxError
  >;
  readonly claimNext: (
    input: ClaimOptions & {
      readonly workerId: string;
      readonly excludeRestartContinuations?: boolean;
    },
  ) => Effect.Effect<Option.Option<OrchestrationEffectV2>, EffectOutboxError>;
  readonly nextClaimableAt: (
    input?: ClaimOptions,
  ) => Effect.Effect<Option.Option<DateTime.Utc>, EffectOutboxError>;
  readonly setResendWaiting: (
    input: EffectClaimFence & { readonly waiting: boolean },
  ) => Effect.Effect<void, EffectOutboxError>;
  readonly isClaimCurrent: (fence: EffectClaimFence) => Effect.Effect<boolean, EffectOutboxError>;
  /** Persist settlement in the caller's transaction; notify only after its commit. */
  readonly succeedFenced: (fence: EffectClaimFence) => Effect.Effect<boolean, EffectOutboxError>;
  /** Cancel only the still-current task attempt and wake its active worker after commit. */
  readonly cancelFenced: (fence: EffectClaimFence) => Effect.Effect<boolean, EffectOutboxError>;
  readonly notifySettled: (effectIds: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly deferFenced: (
    fence: EffectClaimFence & { readonly delayMs?: number; readonly policyAdmission?: true },
  ) => Effect.Effect<boolean, EffectOutboxError>;
  readonly succeed: (input: EffectSettlement) => Effect.Effect<boolean, EffectOutboxError>;
  readonly retry: (
    input: EffectSettlement & { readonly error: string; readonly delayMs: number },
  ) => Effect.Effect<boolean, EffectOutboxError>;
  readonly fail: (
    input: EffectSettlement & { readonly error: string },
  ) => Effect.Effect<boolean, EffectOutboxError>;
  readonly pruneSettled: Effect.Effect<number, EffectOutboxError>;
}

export class EffectOutboxV2 extends Context.Service<EffectOutboxV2, EffectOutboxV2Shape>()(
  "t3/orchestration-v2/EffectOutbox/EffectOutboxV2",
) {}

type EffectRow = {
  readonly effect_id: string;
  readonly command_id: string;
  readonly thread_id: string;
  readonly effect_type: string;
  readonly payload_json: string;
  readonly status: string;
  readonly attempt_count: number;
  readonly available_at: string;
  readonly lease_owner: string | null;
  readonly claim_id: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
  readonly last_error: string | null;
};

const encodeRequest = Schema.encodeSync(Schema.fromJsonString(OrchestrationEffectRequestV2));
const decodeRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationEffectRequestV2),
);

const rowToEffect = (row: EffectRow) =>
  decodeRequest(row.payload_json).pipe(
    Effect.map((request): OrchestrationEffectV2 => ({
      id: row.effect_id,
      commandId: CommandId.make(row.command_id),
      threadId: ThreadId.make(row.thread_id),
      request,
      status: row.status as OrchestrationEffectStatusV2,
      attemptCount: row.attempt_count,
      availableAt: row.available_at,
      leaseOwner: row.lease_owner,
      claimId: row.claim_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
      lastError: row.last_error,
    })),
  );

export const layer: Layer.Layer<EffectOutboxV2, never, SqlClient.SqlClient> = Layer.effect(
  EffectOutboxV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const available = {
      control: yield* Queue.dropping<void>(64),
      turns: yield* Queue.dropping<void>(64),
      titles: yield* Queue.dropping<void>(64),
      maintenance: yield* Queue.dropping<void>(64),
      housekeeping: yield* Queue.dropping<void>(64),
    } satisfies Record<EffectLane, Queue.Queue<void>>;
    const cancellationSignals = new Map<string, Deferred.Deferred<void>>();
    const settledSignals = new Map<string, Deferred.Deferred<void>>();
    const signalSettled = (effectIds: ReadonlyArray<string>) =>
      Effect.forEach(
        effectIds,
        (effectId) => {
          const signal = settledSignals.get(effectId);
          if (signal === undefined) return Effect.void;
          settledSignals.delete(effectId);
          return Deferred.succeed(signal, undefined);
        },
        { discard: true },
      );
    const recoverableSteer = sql`effect_type = 'provider-turn.steer' AND ${recoverableSteerEffect({
      // Literals, not bound values, so SQLite can still match its status indexes.
      statusIn: (statuses) =>
        sql`status IN (${sql.literal(statuses.map((status) => `'${status}'`).join(", "))})`,
      neverAttempted: () => sql`attempt_count = 0`,
      lastError: (error) => sql`last_error = ${error}`,
      both: (left, right) => sql`(${left} AND ${right})`,
      either: (left, right) => sql`(${left} OR ${right})`,
    })}`;
    const effectPayload = sql`CASE
      WHEN json_valid(orchestration_v2_effect_outbox.payload_json)
      THEN orchestration_v2_effect_outbox.payload_json ELSE '{}' END`;
    // A claim is still safe while admission has not entered the durable running boundary.
    // Never use recovery's rewound run here: it may conceal an uncertain provider send.
    const policyAdmissionState = (requireWait: boolean) => sql`
      SELECT json_object(
        'reason', 'thread-policy',
        'attemptId', attempt.attempt_id,
        'policyWork', json_extract(run.payload_json, '$.policyWork')
      )
      FROM orchestration_v2_projection_runs AS run
      JOIN orchestration_v2_projection_run_attempts AS attempt
        ON attempt.thread_id = run.thread_id AND attempt.run_id = run.run_id
        AND attempt.attempt_id = json_extract(run.payload_json, '$.activeAttemptId')
      WHERE orchestration_v2_effect_outbox.effect_type = 'provider-turn.start'
        AND run.thread_id = orchestration_v2_effect_outbox.thread_id
        AND run.run_id = json_extract(${effectPayload}, '$.runId')
        AND run.status = 'starting'
        AND json_type(run.payload_json, '$.policyWork') = 'object'
        AND ${isBeforeProviderStart(sql, { runningAttemptsAreEvidence: false })}
        AND ${
          requireWait
            ? sql`((json_extract(${effectPayload}, '$.admissionWait.reason') = 'thread-policy'
                AND json_extract(${effectPayload}, '$.admissionWait.attemptId') = attempt.attempt_id
                AND json_extract(${effectPayload}, '$.admissionWait.policyWork') = json_extract(run.payload_json, '$.policyWork'))
                OR (orchestration_v2_effect_outbox.status = 'pending'
                  AND orchestration_v2_effect_outbox.attempt_count = 0
                  AND EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs AS parent
                    WHERE json_valid(parent.payload_json)
                      AND json_type(parent.payload_json, '$.routingCoordinator') = 'object'
                      AND json_extract(parent.payload_json, '$.routingCoordinator.childRunId') = run.run_id
                      AND json_extract(parent.payload_json, '$.routingCoordinator.childThreadId') = run.thread_id
                      AND parent.run_id = json_extract(run.payload_json, '$.policyWork.parentRunId')
                      AND parent.status = 'running'
                  )))`
            : sql`1 = 1`
        }
      LIMIT 1
    `;
    const taskJson = (alias: "candidate" | "active") => {
      const payload =
        alias === "candidate" ? sql`candidate.payload_json` : sql`active.payload_json`;
      return sql`CASE WHEN json_valid(${payload}) THEN ${payload} ELSE '{}' END`;
    };
    // Deferral refunds the attempt, so the same worker can reclaim it at the same count.
    // A running row is at attempt 0 only while its own claim waits in setResendWaiting.
    const runningClaim = (fence: EffectSettlement) => sql`
      effect_id = ${fence.effectId} AND status = 'running' AND lease_owner = ${fence.workerId}
      AND ${
        fence.attemptCount === undefined
          ? sql`effect_type != 'plugin.task'`
          : sql`command_id = ${fence.commandId} AND claim_id = ${fence.claimId}
              AND attempt_count IN (0, ${fence.attemptCount})`
      }
    `;
    const eligibleTaskPredicate = (
      tasks: ReadonlyArray<PluginTaskEligibility>,
      alias: "candidate" | "active",
    ) => {
      if (tasks.length === 0) return sql`0`;
      const payload = taskJson(alias);
      return sql`EXISTS (
        SELECT 1 FROM json_each(${JSON.stringify(tasks)}) AS handler
        WHERE json_extract(${payload}, '$.pluginId') = json_extract(handler.value, '$.pluginId')
          AND json_extract(${payload}, '$.domainId') = json_extract(handler.value, '$.domainId')
          AND json_extract(${payload}, '$.stateVersion') = json_extract(handler.value, '$.stateVersion')
          AND json_extract(${payload}, '$.task.localId') = json_extract(handler.value, '$.policy.localId')
          AND json_extract(${payload}, '$.task.version') = json_extract(handler.value, '$.policy.version')
          AND json_extract(${payload}, '$.policy.localId') = json_extract(handler.value, '$.policy.localId')
          AND json_extract(${payload}, '$.policy.version') = json_extract(handler.value, '$.policy.version')
          AND json_extract(${payload}, '$.policy.lane') = json_extract(handler.value, '$.policy.lane')
          AND COALESCE(json_extract(${payload}, '$.policy.resourceClass'), '') = COALESCE(json_extract(handler.value, '$.policy.resourceClass'), '')
          AND COALESCE(json_extract(${payload}, '$.policy.coalescing'), 'none') = COALESCE(json_extract(handler.value, '$.policy.coalescing'), 'none')
          AND COALESCE(json_extract(${payload}, '$.policy.cancellation'), 'thread') = COALESCE(json_extract(handler.value, '$.policy.cancellation'), 'thread')
          AND COALESCE(json_extract(${payload}, '$.policy.sources'), '') = COALESCE(json_extract(handler.value, '$.policy.sources'), '')
          AND json_extract(${payload}, '$.policy.recovery') = json_extract(handler.value, '$.policy.recovery')
          AND json_extract(${payload}, '$.policy.maxAttempts') = json_extract(handler.value, '$.policy.maxAttempts')
          AND json_extract(${payload}, '$.policy.timeoutMs') = json_extract(handler.value, '$.policy.timeoutMs')
          AND json_extract(${payload}, '$.policy.retryDelayMs') = json_extract(handler.value, '$.policy.retryDelayMs')
          AND NOT EXISTS (
            SELECT 1 FROM plugin_domain_aggregates AS stored
            WHERE stored.plugin_id = json_extract(handler.value, '$.pluginId')
              AND stored.domain_id = json_extract(handler.value, '$.domainId')
              AND stored.thread_id = json_extract(${payload}, '$.scope.threadId')
              AND stored.state_version NOT BETWEEN
                COALESCE(json_extract(handler.value, '$.minimumStateVersion'), json_extract(handler.value, '$.stateVersion'))
                AND json_extract(handler.value, '$.stateVersion')
          )
      )`;
    };
    const isTurnLane = (alias: "candidate" | "active") => {
      const type = alias === "candidate" ? sql`candidate.effect_type` : sql`active.effect_type`;
      return sql`(${type} NOT IN ${sql.in(["plugin.task", ...SIDE_LANE_EFFECT_TYPES])}
        OR (${type} = 'plugin.task' AND json_extract(${taskJson(alias)}, '$.policy.lane') = 'turn'))`;
    };
    const notifyAvailable = (lanes: ReadonlyArray<EffectLane> = EFFECT_LANES, count = 1) => {
      const tokens = Array.from(
        { length: Math.min(64, Math.max(0, Math.floor(count))) },
        () => undefined,
      );
      return Effect.forEach(lanes, (lane) => Queue.offerAll(available[lane], tokens), {
        discard: true,
      }).pipe(Effect.uninterruptible);
    };
    interface SettledRow {
      readonly effect_id: string;
      readonly effect_type: string;
      readonly thread_id: string;
    }
    // Settling an effect can free capacity in its lane and unblock its thread's later effects,
    // nothing else. An idle lane that wakes scans the whole backlog to find that out.
    const wakeAfterSettling = (settled: SettledRow) =>
      sql<{ readonly effect_type: string }>`
        SELECT DISTINCT effect_type FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${settled.thread_id} AND status = 'pending'
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((pending) => [
          ...new Set(
            [settled, ...pending].map(({ effect_type }): EffectLane =>
              Object.hasOwn(EFFECT_LANE_BY_TYPE, effect_type)
                ? EFFECT_LANE_BY_TYPE[effect_type as OrchestrationEffectRequestV2["type"]]
                : "housekeeping",
            ),
          ),
        ]),
        Effect.orElseSucceed(() => EFFECT_LANES),
        Effect.flatMap((lanes) => notifyAvailable(lanes)),
      );
    // Retry backoff must block later effects so turns cannot race a pending rollback.
    const claimableCandidatePredicate = (
      availableBefore?: string,
      excludeRestartContinuations = false,
      lane?: EffectLane,
      delegateFilter?: ClaimOptions["delegateFilter"],
      pluginTasks: ReadonlyArray<PluginTaskEligibility> = [],
      maxRunningTitleGenerations?: number,
      maxRunningMaintenance?: number,
      maxRunningResources: PluginTaskResourceLimits = {},
    ) =>
      sql`
        ${
          availableBefore === undefined
            ? sql`1 = 1`
            : sql`candidate.available_at <= ${availableBefore}`
        }
        AND candidate.status = 'pending'
        AND (
          candidate.effect_type != 'plugin.task'
          OR (
            ${eligibleTaskPredicate(pluginTasks, "candidate")}
            AND candidate.attempt_count < json_extract(${taskJson("candidate")}, '$.policy.maxAttempts')
            AND candidate.thread_id = json_extract(${taskJson("candidate")}, '$.scope.threadId')
          )
        )
        AND ${
          delegateFilter
            ? sql`NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs r
                JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
                JOIN orchestration_v2_projection_messages m
                  ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
                WHERE candidate.effect_type IN ('provider-turn.start', 'provider-turn.restart')
                  AND r.run_id = json_extract(candidate.payload_json, '$.runId')
                  AND ${
                    delegateFilter === "foreground"
                      ? sql`1 = 1`
                      : sql`(EXISTS (
                        SELECT 1 FROM json_each(${JSON.stringify(delegateFilter)}) block
                        WHERE block.value ->> 0 = r.provider_instance_id
                          AND (block.value ->> 1 IS NULL OR block.value ->> 1 = json_extract(r.payload_json, '$.modelSelection.model'))
                      )
                        OR (r.provider_instance_id, json_extract(r.payload_json, '$.modelSelection.model')) IN (
                        SELECT busy.provider_instance_id, json_extract(busy.payload_json, '$.modelSelection.model')
                        FROM orchestration_v2_effect_outbox running
                        JOIN orchestration_v2_projection_runs busy ON busy.run_id = json_extract(running.payload_json, '$.runId')
                        WHERE running.status = 'running' AND running.effect_type IN ('provider-turn.start', 'provider-turn.restart')
                          AND busy.status = 'starting'
                      ))`
                  }
                  AND json_extract(m.payload_json, '$.createdBy') = 'agent'
                  AND (json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                    OR json_extract(t.payload_json, '$.delegatedFrom') IS NOT NULL)
              )`
            : sql`1 = 1`
        }
        AND ${
          lane === undefined
            ? sql`1 = 1`
            : lane === "housekeeping"
              ? // Also claims types this build does not know (after a downgrade) so they fail as unreadable.
                sql`candidate.effect_type NOT IN ${sql.in(
                  EFFECT_LANES.filter((other) => other !== lane).flatMap(
                    (other) => EFFECT_TYPES_BY_LANE[other],
                  ),
                )}`
              : sql`candidate.effect_type IN ${sql.in(EFFECT_TYPES_BY_LANE[lane])}`
        }
        AND NOT EXISTS (
          SELECT 1
          FROM orchestration_v2_effect_outbox AS active
          WHERE active.thread_id = candidate.thread_id
            AND active.status IN ('running', 'pending')
            AND (
              active.status = 'running'
              OR (
                active.status = 'pending'
                AND active.rowid < candidate.rowid
                AND ${
                  excludeRestartContinuations
                    ? sql`active.effect_type != 'provider-runtime.continue'`
                    : sql`1 = 1`
                }
              )
            )
            AND (
              (
                candidate.effect_type IN ${sql.in(SIDE_LANE_EFFECT_TYPES)}
                AND active.effect_type = candidate.effect_type
              )
              OR
              (
                candidate.effect_type = 'plugin.task'
                AND active.effect_type = 'plugin.task'
                AND json_extract(${taskJson("candidate")}, '$.pluginId') = json_extract(${taskJson("active")}, '$.pluginId')
                AND json_extract(${taskJson("candidate")}, '$.domainId') = json_extract(${taskJson("active")}, '$.domainId')
                AND json_extract(${taskJson("candidate")}, '$.task.serializationKey') = json_extract(${taskJson("active")}, '$.task.serializationKey')
                AND (
                  active.status = 'running'
                  OR (
                    ${eligibleTaskPredicate(pluginTasks, "active")}
                    AND active.attempt_count < json_extract(${taskJson("active")}, '$.policy.maxAttempts')
                  )
                )
              )
              OR
              (
                ${isTurnLane("candidate")} AND ${isTurnLane("active")}
                AND (active.effect_type != 'plugin.task' OR active.status = 'running'
                  OR (${eligibleTaskPredicate(pluginTasks, "active")}
                    AND active.attempt_count < json_extract(${taskJson("active")}, '$.policy.maxAttempts')))
              )
            )
            -- Switching providers and stopping before the new turn starts can leave a detach
            -- and a child stop ahead of a conversation-only rewind. None needs the snapshot.
            -- Keep them ordered with each other and leave account handoffs in sequence.
            AND NOT (
              active.effect_type = 'checkpoint.capture'
              AND (
                candidate.effect_type = 'delegated-tasks.stop'
                OR (
                  candidate.effect_type = 'provider-session.detach'
                  AND json_extract(candidate.payload_json, '$.handoffRunId') IS NULL
                )
                OR (
                  candidate.effect_type = 'provider-thread.rollback'
                  AND COALESCE(json_extract(candidate.payload_json, '$.restoreFiles'), 1) = 0
                )
              )
            )
            -- A provider can hold a steer for minutes (Cursor while subagents run, or until the
            -- user answers its question); Stop and that answer must not wait for it, nor for a
            -- title queued behind it. A steer the interrupt overtakes is requeued as unread.
            AND NOT (
              candidate.effect_type IN ('provider-turn.interrupt', 'runtime-request.respond')
              AND (
                active.effect_type = 'provider-turn.steer'
                OR (
                  active.effect_type = 'provider-session.apply-thread-title'
                  AND active.status = 'pending'
                )
              )
            )
        )
        AND ${
          maxRunningTitleGenerations === undefined
            ? sql`1 = 1`
            : sql`(
                candidate.effect_type != 'thread-title.generate'
                OR (
                  SELECT COUNT(*)
                  FROM orchestration_v2_effect_outbox AS running_title
                  WHERE running_title.status = 'running'
                    AND running_title.effect_type = 'thread-title.generate'
                ) < ${maxRunningTitleGenerations}
              )`
        }
        AND ${
          maxRunningMaintenance === undefined
            ? sql`1 = 1`
            : sql`(
                ${isTurnLane("candidate")}
                OR (
                  SELECT COUNT(*) FROM orchestration_v2_effect_outbox AS running_maintenance
                  WHERE running_maintenance.status = 'running'
                    AND (running_maintenance.effect_type = 'thread-title.generate'
                      OR (running_maintenance.effect_type = 'plugin.task'
                        AND json_extract(running_maintenance.payload_json, '$.policy.lane') = 'maintenance'))
                ) < ${maxRunningMaintenance}
              )`
        }
        AND (candidate.effect_type != 'plugin.task' OR json_extract(${taskJson("candidate")}, '$.policy.resourceClass') IS NULL OR (
          SELECT COUNT(*) FROM orchestration_v2_effect_outbox running_resource
          WHERE running_resource.effect_type = 'plugin.task' AND running_resource.status = 'running'
            AND json_extract(running_resource.payload_json, '$.policy.resourceClass')
              = json_extract(${taskJson("candidate")}, '$.policy.resourceClass')
            -- A task declared to run longer than the short limit holds its place for minutes, so
            -- long and short tasks of a class are counted apart: neither waits behind the other.
            AND (json_extract(running_resource.payload_json, '$.policy.timeoutMs') > ${FEATURE_TASK_MAX_TIMEOUT_MS})
              = (json_extract(${taskJson("candidate")}, '$.policy.timeoutMs') > ${FEATURE_TASK_MAX_TIMEOUT_MS})
        ) < json_extract(${JSON.stringify({ ...defaultTaskResourceLimits, ...maxRunningResources })},
          '$.' || COALESCE(json_extract(${taskJson("candidate")}, '$.policy.resourceClass'), 'general')))
      `;

    const cancellationSignal = (effectId: string) => {
      const existing = cancellationSignals.get(effectId);
      if (existing !== undefined) return existing;
      const created = Deferred.makeUnsafe<void>();
      cancellationSignals.set(effectId, created);
      return created;
    };

    const decodeRows = (operation: string, rows: ReadonlyArray<EffectRow>) =>
      Effect.forEach(rows, rowToEffect).pipe(
        Effect.mapError((cause) => new EffectOutboxError({ operation, cause })),
      );

    let lastClaimMs = 0;
    // Rows written later than now predate a clock set back. Restart each row's own delay from this
    // clock, or its thread waits until the old time comes around again.
    const rescheduleAfterClockSetBack = (nowIso: string) =>
      sql`
        UPDATE orchestration_v2_effect_outbox
        SET
          available_at = strftime(
            '%Y-%m-%dT%H:%M:%fZ',
            ${nowIso},
            printf(
              '+%.3f seconds',
              MAX(0, unixepoch(available_at, 'subsec') - unixepoch(updated_at, 'subsec'))
            )
          ),
          updated_at = ${nowIso}
        WHERE status = 'pending' AND updated_at > ${nowIso}
      `;

    const prepareEnqueue = Effect.fnUntraced(
      function* (effects: ReadonlyArray<PendingOrchestrationEffectV2>) {
        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);
        const statements: Array<Statement.Statement<unknown>> = effects.map(
          (effect) => sql`
            INSERT INTO orchestration_v2_effect_outbox (
              effect_id,
              command_id,
              thread_id,
              effect_type,
              payload_json,
              status,
              attempt_count,
              available_at,
              created_at,
              updated_at
            )
            VALUES (
              ${effect.id},
              ${effect.commandId},
              ${effect.threadId},
              ${effect.request.type},
              ${encodeRequest(effect.request)},
              'pending',
              0,
              ${DateTime.formatIso(effect.availableAt ?? now)},
              ${nowIso},
              ${nowIso}
            )
            ON CONFLICT(effect_id) DO NOTHING
          `,
        );
        // A purge runs only after the thread's earlier jobs, so the mark holds until they are done.
        for (const purge of effects) {
          if (purge.request.type !== "thread-content.purge") continue;
          statements.push(sql`
            UPDATE orchestration_v2_effect_outbox
            SET deleted_thread_cleanup = 1
            WHERE thread_id = ${purge.threadId}
              AND status IN ('pending', 'running')
              AND effect_type IN (
                'scheduled-tasks.cleanup', 'terminal.cleanup', 'preview.cleanup',
                'attachment.cleanup', 'thread-content.purge'
              )
          `);
        }
        return statements;
      },
      Effect.mapError((cause) => new EffectOutboxError({ operation: "enqueue", cause })),
    );

    const service: EffectOutboxV2Shape = {
      enqueue: Effect.fn("EffectOutbox.enqueue")(
        function* (effects) {
          if (!requiresEffectCoalescing(effects)) {
            yield* sql.batch(yield* prepareEnqueue(effects));
            return;
          }
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const superseded: string[] = [];
          yield* Effect.forEach(
            effects,
            Effect.fnUntraced(function* (effect) {
              const inserted = yield* sql`
              INSERT INTO orchestration_v2_effect_outbox (
                effect_id,
                command_id,
                thread_id,
                effect_type,
                payload_json,
                status,
                attempt_count,
                available_at,
                created_at,
                updated_at
              )
              SELECT
                ${effect.id},
                ${effect.commandId},
                ${effect.threadId},
                ${effect.request.type},
                ${encodeRequest(effect.request)},
                'pending',
                0,
                ${DateTime.formatIso(effect.availableAt ?? now)},
                ${nowIso},
                ${nowIso}
              ON CONFLICT(effect_id) DO NOTHING RETURNING effect_id
            `;
              if (
                inserted.length === 0 ||
                effect.request.type !== "plugin.task" ||
                effect.request.policy.coalescing !== "latest" ||
                effect.request.task.coalescingKey === undefined
              )
                return;
              const request = effect.request;
              const cancelled = yield* sql<{
                effect_id: string;
              }>`UPDATE orchestration_v2_effect_outbox
              SET status = 'cancelled', lease_owner = NULL, completed_at = ${nowIso}, updated_at = ${nowIso},
                last_error = 'Superseded by a newer task in the declared coalescing group.'
              WHERE effect_type = 'plugin.task' AND status IN ('pending', 'running') AND effect_id != ${effect.id}
                AND thread_id = ${effect.threadId}
                AND json_extract(payload_json, '$.scope.environmentId') = ${request.scope.environmentId}
                AND json_extract(payload_json, '$.scope.projectId') = ${request.scope.projectId}
                AND json_extract(payload_json, '$.pluginId') = ${request.pluginId}
                AND json_extract(payload_json, '$.domainId') = ${request.domainId}
                AND json_extract(payload_json, '$.task.localId') = ${request.task.localId}
                AND json_extract(payload_json, '$.task.version') = ${request.task.version}
                AND json_extract(payload_json, '$.policy.coalescing') = 'latest'
                AND json_extract(payload_json, '$.task.coalescingKey') = ${request.task.coalescingKey}
              RETURNING effect_id`;
              superseded.push(...cancelled.map((row) => row.effect_id));
            }),
            { concurrency: 1, discard: true },
          );
          // A purge runs only after the thread's earlier jobs, so the mark holds until they are done.
          yield* Effect.forEach(
            effects.filter((effect) => effect.request.type === "thread-content.purge"),
            (purge) => sql`
              UPDATE orchestration_v2_effect_outbox
              SET deleted_thread_cleanup = 1
              WHERE thread_id = ${purge.threadId}
                AND status IN ('pending', 'running')
                AND effect_type IN (
                  'scheduled-tasks.cleanup', 'terminal.cleanup', 'preview.cleanup',
                  'attachment.cleanup', 'thread-content.purge'
                )
            `,
            { concurrency: 1, discard: true },
          );
          if (superseded.length > 0)
            yield* sql.afterCommit(
              service
                .signalCancellations(superseded)
                .pipe(Effect.andThen(service.notifySettled(superseded))),
            );
          // EventSink owns the corresponding post-commit notification.
        },
        (effect) => sql.withTransaction(effect),
        Effect.mapError((cause) => new EffectOutboxError({ operation: "enqueue", cause })),
      ),
      prepareEnqueue,
      get: (effectId) =>
        sql<EffectRow>`
          SELECT *
          FROM orchestration_v2_effect_outbox
          WHERE effect_id = ${effectId}
          LIMIT 1
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => {
            const row = rows[0];
            return row === undefined ? Effect.succeedNone : rowToEffect(row).pipe(Effect.asSome);
          }),
          Effect.mapError((cause) => new EffectOutboxError({ operation: "get", effectId, cause })),
        ),
      hasUnsettledCheckpointCapture: Effect.fn("EffectOutbox.hasUnsettledCheckpointCapture")(
        (threadId) =>
          sql`
            SELECT 1
            FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type = 'checkpoint.capture'
            LIMIT 1
          `,
        (effect) =>
          effect.pipe(
            NodeSqliteClient.readOnly,
            Effect.map((rows) => rows.length > 0),
            Effect.mapError(
              (cause) =>
                new EffectOutboxError({ operation: "has-unsettled-checkpoint-capture", cause }),
            ),
          ),
      ),
      hasPendingRestartContinuation: Effect.fn("EffectOutbox.hasPendingRestartContinuation")(
        (threadId) =>
          sql`
            SELECT 1
            FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type = 'provider-runtime.continue'
            LIMIT 1
          `,
        (effect) =>
          effect.pipe(
            NodeSqliteClient.readOnly,
            Effect.map((rows) => rows.length > 0),
            Effect.mapError(
              (cause) =>
                new EffectOutboxError({ operation: "has-pending-restart-continuation", cause }),
            ),
          ),
      ),
      listUnsettledSteerEffectIds: Effect.fn("EffectOutbox.listUnsettledSteerEffectIds")(
        (threadId, messageId) =>
          sql<{ readonly effect_id: string }>`
            SELECT effect_id
            FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type = 'provider-turn.steer'
              ${messageId === undefined ? sql`` : sql`AND json_extract(payload_json, '$.messageId') = ${messageId}`}
            ORDER BY created_at ASC, effect_id ASC
          `,
        (effect) =>
          effect.pipe(
            NodeSqliteClient.readOnly,
            Effect.map((rows) => rows.map(({ effect_id }) => effect_id)),
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "list-unsettled-steers", cause }),
            ),
          ),
      ),
      listUnsettledSteerThreadIds: Effect.fn("EffectOutbox.listUnsettledSteerThreadIds")(() =>
        sql<{ readonly thread_id: ThreadId }>`
          SELECT DISTINCT thread_id FROM orchestration_v2_effect_outbox
          WHERE ${recoverableSteer}
        `.pipe(
          Effect.map((rows) => rows.map((row) => row.thread_id)),
          Effect.mapError(
            (cause) => new EffectOutboxError({ operation: "list-unsettled-steers", cause }),
          ),
        ),
      ),
      listUnsettledSteers: Effect.fn("EffectOutbox.listUnsettledSteers")(
        function* (threadId) {
          const rows = yield* sql<EffectRow>`
            SELECT * FROM orchestration_v2_effect_outbox
            WHERE ${recoverableSteer} AND thread_id = ${threadId}
            ORDER BY created_at ASC, effect_id ASC
          `;
          return yield* decodeRows("list-unsettled-steers", rows);
        },
        Effect.mapError((cause) =>
          isEffectOutboxError(cause)
            ? cause
            : new EffectOutboxError({ operation: "list-unsettled-steers", cause }),
        ),
      ),
      hasUnsettledInterrupt: Effect.fn("EffectOutbox.hasUnsettledInterrupt")(
        (threadId) =>
          sql`
            SELECT 1
            FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type = 'provider-turn.interrupt'
            LIMIT 1
          `,
        (effect) =>
          effect.pipe(
            NodeSqliteClient.readOnly,
            Effect.map((rows) => rows.length > 0),
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "find-unsettled-interrupt", cause }),
            ),
          ),
      ),
      notifyAvailable,
      awaitAvailable: (lane) => Queue.take(available[lane]),
      listByCommandId: (commandId) =>
        sql<EffectRow>`
          SELECT *
          FROM orchestration_v2_effect_outbox
          WHERE command_id = ${commandId}
          ORDER BY created_at ASC, effect_id ASC
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => decodeRows("list", rows)),
          Effect.mapError((cause) =>
            isEffectOutboxError(cause)
              ? cause
              : new EffectOutboxError({ operation: "list", cause }),
          ),
        ),
      firstSteers: (threadId, messageIds) =>
        (messageIds.length === 0
          ? Effect.succeed([])
          : sql<EffectRow>`
              SELECT *
              FROM orchestration_v2_effect_outbox
              WHERE rowid IN (
                SELECT MIN(rowid)
                FROM orchestration_v2_effect_outbox
                WHERE thread_id = ${threadId}
                  AND effect_type = 'provider-turn.steer'
                  AND json_extract(payload_json, '$.messageId') IN ${sql.in(messageIds)}
                GROUP BY json_extract(payload_json, '$.messageId')
              )
            `
        ).pipe(
          NodeSqliteClient.readOnly,
          Effect.flatMap((rows) => decodeRows("first-steer", rows)),
          Effect.map(
            (effects) =>
              new Map(
                effects.flatMap((effect) =>
                  effect.request.type === "provider-turn.steer"
                    ? [[effect.request.messageId, effect] as const]
                    : [],
                ),
              ),
          ),
          Effect.mapError((cause) =>
            isEffectOutboxError(cause)
              ? cause
              : new EffectOutboxError({ operation: "first-steer", cause }),
          ),
        ),
      cancelUnsettled: Effect.fn("EffectOutbox.cancelUnsettled")(
        function* (input) {
          if ("effectTypes" in input && input.effectTypes.length === 0) return [];
          const targetThreadIds =
            "providerStartRunId" in input
              ? [input.threadId]
              : Array.from(new Set(input.threadIds ?? [input.threadId]));
          if (targetThreadIds.length === 0) return [];
          const selection =
            "providerStartRunId" in input
              ? sql`effect_type = 'provider-turn.start'
                  AND json_extract(${effectPayload}, '$.runId') = ${input.providerStartRunId}`
              : sql`effect_type IN ${sql.in(input.effectTypes)}
                  AND ${input.preservePolicyAdmission ? sql`(${policyAdmissionState(true)}) IS NULL` : sql`1 = 1`}
                  AND ${
                    input.steerRunId === undefined
                      ? sql`1 = 1`
                      : sql`(effect_type <> 'provider-turn.steer'
                          OR json_extract(${effectPayload}, '$.providerTurnId') IN (
                            SELECT turn.provider_turn_id
                            FROM orchestration_v2_projection_run_attempts AS attempt
                            JOIN orchestration_v2_projection_provider_turns AS turn
                              ON turn.run_attempt_id = attempt.attempt_id
                            WHERE attempt.run_id = ${input.steerRunId}
                          ))`
                  }`;
          const now = DateTime.formatIso(yield* DateTime.now);
          const deferredOnly = "deferredOnly" in input && input.deferredOnly === true;
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'cancelled',
              lease_owner = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = ${input.reason}
            WHERE thread_id IN ${sql.in(targetThreadIds)}
              AND ${
                deferredOnly
                  ? // A parked steer remains deferred after its delay expires until a worker claims it.
                    sql`status = 'pending' AND (available_at > ${now} OR (available_at > updated_at AND last_error IS NULL))`
                  : sql`status IN ('pending', 'running')`
              }
              AND ${selection}
            RETURNING effect_id
          `;
          return rows.map(({ effect_id }) => effect_id);
        },
        Effect.mapError((cause) => new EffectOutboxError({ operation: "cancel-unsettled", cause })),
      ),
      policyAdmissionWaits: Effect.fn("EffectOutbox.policyAdmissionWaits")(
        function* (threadId) {
          const rows = yield* sql<EffectRow>`
            SELECT * FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId} AND status IN ('pending', 'running')
              AND (${policyAdmissionState(true)}) IS NOT NULL
          `;
          return yield* decodeRows("read-policy-admission", rows);
        },
        Effect.mapError((cause) =>
          isEffectOutboxError(cause)
            ? cause
            : new EffectOutboxError({ operation: "read-policy-admission", cause }),
        ),
      ),
      signalCancellations: Effect.fn("EffectOutbox.signalCancellations")(function* (effectIds) {
        yield* Effect.forEach(
          effectIds,
          (effectId) => {
            const signal = cancellationSignals.get(effectId);
            return signal === undefined ? Effect.void : Deferred.succeed(signal, undefined);
          },
          { discard: true },
        );
        yield* signalSettled(effectIds);
        if (effectIds.length > 0) yield* notifyAvailable(EFFECT_LANES, effectIds.length);
      }),
      awaitCancellation: (effectId) => {
        const signal = cancellationSignal(effectId);
        return Deferred.await(signal).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (cancellationSignals.get(effectId) === signal) {
                cancellationSignals.delete(effectId);
              }
            }),
          ),
        );
      },
      clearCancellation: (effectId) =>
        Effect.sync(() => {
          cancellationSignals.delete(effectId);
        }),
      awaitSettled: Effect.fn("EffectOutbox.awaitSettled")(function* (effectId) {
        // Registered before the read, so a settle right after it still resolves.
        const signal = settledSignals.get(effectId) ?? Deferred.makeUnsafe<void>();
        settledSignals.set(effectId, signal);
        const effect = yield* service.get(effectId);
        if (Option.exists(effect, ({ status }) => status === "pending" || status === "running")) {
          return yield* Deferred.await(signal);
        }
        yield* signalSettled([effectId]);
      }),
      awaitRestartContinuations: Effect.fn("EffectOutbox.awaitRestartContinuations")(
        function* (threadId) {
          const rows = yield* sql<{ readonly effect_id: string }>`
            SELECT effect_id
            FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}
              AND status IN ('pending', 'running')
              AND effect_type = 'provider-runtime.continue'
          `.pipe(NodeSqliteClient.readOnly);
          yield* Effect.forEach(rows, ({ effect_id }) => service.awaitSettled(effect_id), {
            discard: true,
          });
        },
        Effect.mapError((cause) =>
          isEffectOutboxError(cause)
            ? cause
            : new EffectOutboxError({ operation: "await-restart-continuations", cause }),
        ),
      ),
      reconcileAfterProcessLoss: Effect.gen(function* () {
        const now = DateTime.formatIso(yield* DateTime.now);
        const cancelledRows = yield* sql<{ readonly effect_id: string }>`
          UPDATE orchestration_v2_effect_outbox
          SET
            status = 'cancelled',
            lease_owner = NULL,
            completed_at = ${now},
            updated_at = ${now},
            last_error = 'Cancelled because the server process ended before the effect completed.'
          WHERE status IN ('pending', 'running')
            AND (${policyAdmissionState(true)}) IS NULL
            AND (
              -- Only settleSteersAfterProcessLoss can retire a steer, in the same
              -- transaction as its outcome. Leave failed settlements recoverable.
              (effect_type IN ${sql.in(PROCESS_BOUND_EFFECT_TYPES)} AND effect_type <> 'provider-turn.steer')
              OR (
                effect_type = 'plugin.task' AND json_valid(payload_json)
                AND json_extract(payload_json, '$.policy.recovery') = 'process-bound'
              )
            )
          RETURNING effect_id
        `;
        const requeuedRows = yield* sql<{ readonly effect_id: string }>`
          UPDATE orchestration_v2_effect_outbox
          SET
            status = 'pending',
            lease_owner = NULL,
            available_at = ${now},
            updated_at = ${now},
            attempt_count = CASE WHEN (${policyAdmissionState(true)}) IS NOT NULL
              THEN MAX(0, attempt_count - 1) ELSE attempt_count END,
            last_error = 'Requeued after the previous server process ended.'
          WHERE status = 'running'
            AND (
              effect_type IN ${sql.in(REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS)}
              OR (${policyAdmissionState(true)}) IS NOT NULL
              OR (
                effect_type = 'plugin.task' AND json_valid(payload_json)
                AND json_extract(payload_json, '$.policy.recovery') = 'replay-safe'
                AND attempt_count < json_extract(payload_json, '$.policy.maxAttempts')
              )
            )
          RETURNING effect_id
        `;
        const exhaustedRows = yield* sql<{ readonly effect_id: string }>`
          UPDATE orchestration_v2_effect_outbox
          SET status = 'failed', lease_owner = NULL, completed_at = ${now}, updated_at = ${now},
            last_error = 'The plugin task exhausted its attempts before the server process ended.'
          WHERE status = 'running' AND effect_type = 'plugin.task' AND json_valid(payload_json)
            AND json_extract(payload_json, '$.policy.recovery') = 'replay-safe'
            AND attempt_count >= json_extract(payload_json, '$.policy.maxAttempts')
          RETURNING effect_id
        `;
        yield* sql.afterCommit(
          service.notifySettled([...cancelledRows, ...exhaustedRows].map((row) => row.effect_id)),
        );
        if (requeuedRows.length + cancelledRows.length > 0) {
          yield* notifyAvailable(EFFECT_LANES, requeuedRows.length + cancelledRows.length);
        }
        return {
          requeued: requeuedRows.length,
          cancelled: cancelledRows.length,
        };
      }).pipe(
        Effect.mapError(
          (cause) => new EffectOutboxError({ operation: "reconcile-process-loss", cause }),
        ),
      ),
      // The worker polls for the next effect even when there is no work to claim.
      claimNext: Effect.fnUntraced(
        function* ({
          workerId,
          maxRunningTitleGenerations,
          maxRunningMaintenance,
          maxRunningResources,
          pluginTasks = [],
          lane,
          excludeRestartContinuations = false,
          delegateFilter,
        }) {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const agedBefore = DateTime.formatIso(DateTime.subtract(now, { seconds: 30 }));
          const nowMs = DateTime.toEpochMillis(now);
          if (nowMs < lastClaimMs) yield* rescheduleAfterClockSetBack(nowIso);
          lastClaimMs = nowMs;
          const eligible = sql`
            FROM orchestration_v2_effect_outbox AS candidate
            WHERE ${claimableCandidatePredicate(nowIso, excludeRestartContinuations, lane, delegateFilter, pluginTasks, maxRunningTitleGenerations, maxRunningMaintenance, maxRunningResources)}
              AND ${excludeRestartContinuations ? sql`candidate.effect_type != 'provider-runtime.continue'` : sql`1 = 1`}
          `;
          const first = sql`
              ORDER BY CASE WHEN candidate.available_at <= ${agedBefore} THEN 0
                WHEN candidate.effect_type != 'plugin.task' OR ${isTurnLane("candidate")}
                  THEN 1 ELSE 2 END, candidate.available_at ASC,
                candidate.created_at ASC, candidate.effect_id ASC
              LIMIT 1
          `;
          const canClaimDeletedThreadCleanup = lane === undefined || lane === "housekeeping";
          // Idle claims return empty; tracing their full SQL on every poll overwhelms useful traces.
          const claimStatement = sql<EffectRow>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'running',
              attempt_count = attempt_count + 1,
              lease_owner = ${workerId},
              claim_id = hex(randomblob(16)),
              updated_at = ${nowIso},
              last_error = NULL
            -- Other threads' work goes ahead of deletion cleanup. Two indexed lookups, because
            -- sorting by that priority would scan the entire backlog on every claim.
            WHERE effect_id = COALESCE(
              (SELECT candidate.effect_id ${eligible} AND candidate.deleted_thread_cleanup = 0 ${first}),
              ${canClaimDeletedThreadCleanup ? sql`(SELECT candidate.effect_id ${eligible} ${first})` : sql`NULL`}
            )
            RETURNING *
          `;
          while (true) {
            const rows = yield* claimStatement.pipe(Effect.withTracerEnabled(false));
            const row = rows[0];
            if (row === undefined) return Option.none();
            const decoded = yield* Effect.result(rowToEffect(row));
            if (Result.isSuccess(decoded)) {
              cancellationSignals.set(row.effect_id, Deferred.makeUnsafe<void>());
              const effect = decoded.success;
              if (effect.request.type !== "plugin.task") return Option.some(effect);
              const request = effect.request;
              const handler = pluginTasks.find((entry) => matchesPluginTask(request, entry));
              if (handler !== undefined) {
                return Option.some({ ...effect, pluginTaskGeneration: handler.generation });
              }
              yield* service.deferFenced(claimFence(effect, workerId));
              return Option.none();
            }
            // Left running, an unreadable row would block every later effect on its thread.
            yield* Effect.logWarning("Failing an orchestration effect this build cannot decode", {
              effectId: row.effect_id,
              effectType: row.effect_type,
              cause: decoded.failure,
            });
            yield* service.fail({
              effectId: row.effect_id,
              commandId: row.command_id,
              workerId,
              claimId: row.claim_id,
              attemptCount: row.attempt_count,
              error: `This server build cannot decode the ${row.effect_type} effect.`,
            });
          }
        },
        Effect.mapError((cause) =>
          isEffectOutboxError(cause) ? cause : new EffectOutboxError({ operation: "claim", cause }),
        ),
      ),
      nextClaimableAt: Effect.fnUntraced(
        function* ({
          lane,
          delegateFilter,
          pluginTasks,
          maxRunningTitleGenerations,
          maxRunningMaintenance,
          maxRunningResources,
        }: ClaimOptions = {}) {
          const readNext = sql<{
            readonly available_at: string | null;
            readonly updated_at: string;
          }>`
            SELECT candidate.available_at, candidate.updated_at
            FROM orchestration_v2_effect_outbox AS candidate
            WHERE ${claimableCandidatePredicate(undefined, false, lane, delegateFilter, pluginTasks, maxRunningTitleGenerations, maxRunningMaintenance, maxRunningResources)}
            ORDER BY candidate.available_at, candidate.created_at, candidate.effect_id
            LIMIT 1
          `.pipe(NodeSqliteClient.readOnly, Effect.withTracerEnabled(false));
          let row = (yield* readNext)[0];
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          // Claims cannot see a clock that was set back while the server was down.
          if (row !== undefined && row.updated_at > nowIso) {
            yield* rescheduleAfterClockSetBack(nowIso);
            row = (yield* readNext)[0];
          }
          const availableAt = row?.available_at;
          if (availableAt === undefined || availableAt === null) return Option.none();
          const parsed = DateTime.make(availableAt);
          if (Option.isNone(parsed)) {
            return yield* new EffectOutboxError({
              operation: "next-claimable",
              cause: `Invalid available_at timestamp: ${availableAt}`,
            });
          }
          return parsed;
        },
        Effect.mapError((cause) =>
          isEffectOutboxError(cause)
            ? cause
            : new EffectOutboxError({ operation: "next-claimable", cause }),
        ),
      ),
      isClaimCurrent: Effect.fn("EffectOutbox.isClaimCurrent")(
        function* (fence) {
          const rows = yield* sql`
            SELECT 1 FROM orchestration_v2_effect_outbox
            WHERE ${runningClaim(fence)}
          `;
          return rows.length === 1;
        },
        Effect.mapError((cause) => new EffectOutboxError({ operation: "claim-current", cause })),
      ),
      succeedFenced: Effect.fn("EffectOutbox.succeedFenced")(
        function* (fence) {
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql`
            UPDATE orchestration_v2_effect_outbox
            SET status = 'succeeded', lease_owner = NULL, completed_at = ${now},
              updated_at = ${now}, last_error = NULL
            WHERE ${runningClaim(fence)}
            RETURNING effect_id
          `;
          return rows.length === 1;
        },
        Effect.mapError((cause) => new EffectOutboxError({ operation: "succeed-fenced", cause })),
      ),
      cancelFenced: Effect.fn("EffectOutbox.cancelFenced")(
        function* (fence) {
          const { effectId } = fence;
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql`UPDATE orchestration_v2_effect_outbox
            SET status = 'cancelled', lease_owner = NULL, completed_at = ${now}, updated_at = ${now},
              last_error = 'Task source revision is no longer current.'
            WHERE ${runningClaim(fence)} AND effect_type = 'plugin.task'
            RETURNING effect_id`;
          if (rows.length > 0)
            yield* sql.afterCommit(
              service
                .signalCancellations([effectId])
                .pipe(Effect.andThen(service.notifySettled([effectId]))),
            );
          return rows.length === 1;
        },
        (effect) => sql.withTransaction(effect),
        Effect.mapError((cause) => new EffectOutboxError({ operation: "cancel-fenced", cause })),
      ),
      notifySettled: Effect.fn("EffectOutbox.notifySettled")(function* (effectIds) {
        for (const effectId of effectIds) cancellationSignals.delete(effectId);
        yield* signalSettled(effectIds);
        if (effectIds.length > 0) yield* notifyAvailable(EFFECT_LANES, effectIds.length);
      }),
      deferFenced: Effect.fn("EffectOutbox.deferFenced")(
        function* (fence) {
          const { effectId, delayMs = 0, policyAdmission } = fence;
          const currentTime = yield* DateTime.now;
          const now = DateTime.formatIso(currentTime);
          const availableAt = DateTime.formatIso(
            DateTime.add(currentTime, { milliseconds: Math.max(0, delayMs) }),
          );
          const rows = yield* sql`
            UPDATE orchestration_v2_effect_outbox
            SET status = 'pending', lease_owner = NULL, attempt_count = attempt_count - 1,
              payload_json = ${
                policyAdmission
                  ? sql`json_patch(payload_json, json_object('admissionWait', json((${policyAdmissionState(false)}))))`
                  : sql`payload_json`
              },
              available_at = ${availableAt}, updated_at = ${now}, last_error = NULL
            WHERE ${runningClaim(fence)}
              AND (
                effect_type IN ('plugin.task', 'provider-turn.start', 'provider-turn.steer',
                  'provider-turn.restart', 'provider-session.detach', 'provider-runtime.continue')
                OR (effect_type = 'delegated-tasks.stop'
                  AND json_type(${effectPayload}, '$.scope') = 'object')
              )
            RETURNING effect_id
          `;
          if (rows.length === 1) {
            cancellationSignals.delete(effectId);
            yield* notifyAvailable();
          }
          return rows.length === 1;
        },
        Effect.mapError((cause) => new EffectOutboxError({ operation: "defer-fenced", cause })),
      ),
      setResendWaiting: Effect.fn("EffectOutbox.setResendWaiting")(
        function* (fence) {
          const { waiting } = fence;
          // Recovery counts resends that reached startup. Keep the lease while
          // waiting for admission, without spending a crash retry on the wait.
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET attempt_count = ${waiting ? 0 : 1}
            WHERE ${runningClaim(fence)}
              AND attempt_count = ${waiting ? 1 : 0}
            RETURNING effect_id
          `;
          if (!rows.length) return yield* Effect.interrupt;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "resend-wait", effectId, cause }),
            ),
          ),
      ),
      succeed: Effect.fn("EffectOutbox.succeed")(
        function* (fence) {
          const { effectId } = fence;
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql<SettledRow>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'succeeded',
              lease_owner = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = NULL
            WHERE ${runningClaim(fence)}
            RETURNING effect_id, effect_type, thread_id
          `;
          const settled = rows[0];
          if (settled !== undefined) {
            cancellationSignals.delete(effectId);
            yield* signalSettled([effectId]);
            yield* wakeAfterSettling(settled);
          }
          return settled !== undefined;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "succeed", effectId, cause }),
            ),
          ),
      ),
      retry: Effect.fn("EffectOutbox.retry")(
        function* (fence) {
          const { effectId, error, delayMs } = fence;
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const availableAt = DateTime.formatIso(
            DateTime.add(now, { milliseconds: Math.max(0, delayMs) }),
          );
          const rows = yield* sql<{ readonly effect_id: string }>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'pending',
              available_at = ${availableAt},
              lease_owner = NULL,
              updated_at = ${nowIso},
              last_error = ${error}
            WHERE ${runningClaim(fence)}
            RETURNING effect_id
          `;
          if (rows.length === 1) {
            cancellationSignals.delete(effectId);
            yield* notifyAvailable();
          }
          return rows.length === 1;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "retry", effectId, cause }),
            ),
          ),
      ),
      fail: Effect.fn("EffectOutbox.fail")(
        function* (fence) {
          const { effectId, error } = fence;
          const now = DateTime.formatIso(yield* DateTime.now);
          const rows = yield* sql<SettledRow>`
            UPDATE orchestration_v2_effect_outbox
            SET
              status = 'failed',
              lease_owner = NULL,
              completed_at = ${now},
              updated_at = ${now},
              last_error = ${error}
            WHERE ${runningClaim(fence)}
            RETURNING effect_id, effect_type, thread_id
          `;
          const settled = rows[0];
          if (settled !== undefined) {
            cancellationSignals.delete(effectId);
            yield* signalSettled([effectId]);
            yield* wakeAfterSettling(settled);
          }
          return settled !== undefined;
        },
        (effect, { effectId }) =>
          effect.pipe(
            Effect.mapError(
              (cause) => new EffectOutboxError({ operation: "fail", effectId, cause }),
            ),
          ),
      ),
      pruneSettled: Effect.gen(function* () {
        const cutoff = DateTime.formatIso(
          DateTime.subtractDuration(yield* DateTime.now, SETTLED_EFFECT_RETENTION),
        );
        // Live continuations retain their preceding intent's cumulative crash budget.
        // Separate batch statements release the write lock between batches.
        const deleteBatch = sql<{ readonly effect_id: string }>`
          DELETE FROM orchestration_v2_effect_outbox
          WHERE rowid IN (
            SELECT rowid
            FROM orchestration_v2_effect_outbox
            WHERE status IN ('succeeded', 'cancelled')
              AND completed_at < ${cutoff}
              AND NOT (
                effect_type = 'provider-runtime.continue'
                AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_runs AS recovery_run
                  WHERE recovery_run.thread_id = orchestration_v2_effect_outbox.thread_id
                    AND recovery_run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                    AND json_extract(recovery_run.payload_json, '$.restartContinuationOfRunId') =
                      json_extract(orchestration_v2_effect_outbox.payload_json, '$.sourceRunId')
                )
              )
            LIMIT ${PRUNE_BATCH_SIZE}
          )
          RETURNING effect_id
        `;
        let pruned = 0;
        while (true) {
          const deleted = (yield* deleteBatch).length;
          pruned += deleted;
          if (deleted < PRUNE_BATCH_SIZE) return pruned;
          yield* Effect.yieldNow;
        }
      }).pipe(
        Effect.mapError((cause) => new EffectOutboxError({ operation: "prune-settled", cause })),
      ),
    };

    return service;
  }),
);

export const layerPruneWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const outbox = yield* EffectOutboxV2;
    yield* forkParked(
      outbox.pruneSettled.pipe(
        Effect.catch((cause) => Effect.logWarning("Failed to prune settled effects", { cause })),
        Effect.repeat(Schedule.spaced(Duration.hours(1))),
      ),
    );
  }),
);
