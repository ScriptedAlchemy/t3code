import { CommandId, RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import { PluginOperationScope } from "@t3tools/contracts/plugins";
import {
  ThreadPolicyApproval,
  ThreadPolicyBinding,
  ThreadPolicyContinuationLineage,
  sameThreadPolicy,
  isBuiltinChatPolicy,
  threadPolicyOf,
  threadPolicySummaryOf,
} from "@t3tools/contracts/threadPolicy";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import {
  FeatureThreadContinuationObservation,
  FeatureThreadKindDeclaration,
} from "@t3tools/plugin-api/feature-thread-policy";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { canonicalJson, stableId } from "./DomainPlanner.ts";
import {
  reopenPolicyFence,
  stopPolicyFence,
  type PolicyStopFence,
} from "./threadPolicyStopFence.ts";

export const LEASE_MS = 30_000;
const MAX_ATTEMPTS = 3;

const ContinuationObservationSchema = Schema.Struct({
  observation: FeatureThreadContinuationObservation,
  binding: ThreadPolicyBinding,
  scope: PluginOperationScope,
  commandId: CommandId,
  runOrdinal: Schema.Int.check(Schema.isGreaterThan(0)),
});
type ContinuationObservation = typeof ContinuationObservationSchema.Type;

export interface ContinuationClaim extends ContinuationObservation {
  readonly workerId: string;
  readonly token: string;
  readonly attempt: number;
  readonly expiresAt: string;
}

const receiptLimit = Schema.optionalKey(ThreadPolicyContinuationLineage.fields.maxContinuations);

const ContinuationReadyReceiptSchema = Schema.Struct({
  maxContinuations: receiptLimit,
  outcome: Schema.Literals(["complete", "continue", "refused"]),
  commandId: CommandId,
  resultSequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  followupRunId: Schema.optionalKey(RunId),
});
const ContinuationApprovalReceiptSchema = Schema.Struct({
  maxContinuations: receiptLimit,
  outcome: Schema.Literal("approval"),
  commandId: CommandId,
  resultSequence: ContinuationReadyReceiptSchema.fields.resultSequence,
  proposalId: ThreadPolicyApproval.fields.id,
  followupRunId: Schema.optionalKey(Schema.Never),
});
const ContinuationReceiptSchema = Schema.Union([
  ContinuationReadyReceiptSchema,
  ContinuationApprovalReceiptSchema,
]);
export type ContinuationReceipt = typeof ContinuationReceiptSchema.Type;
type ContinuationReadyReceipt = typeof ContinuationReadyReceiptSchema.Type;

const ContinuationApprovalIdentitySchema = Schema.Struct({
  observationId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
  commandId: CommandId,
  proposalId: ThreadPolicyApproval.fields.id,
});
export type ContinuationApprovalIdentity = typeof ContinuationApprovalIdentitySchema.Type;
type ApprovedContinuationReceipt = Omit<ContinuationReadyReceipt, "outcome"> & {
  readonly outcome: "complete" | "continue";
};

interface ContinuationRecord extends ContinuationObservation {
  readonly status: "pending" | "running" | "processed" | "cancelled" | "failed";
  readonly attemptCount: number;
  readonly availableAt: string;
  readonly leaseExpiresAt: string | null;
  readonly lastReason: string | null;
  readonly receipt: ContinuationReceipt | null;
}

interface ContinuationTrigger {
  readonly stored: OrchestrationV2StoredEvent;
  readonly run: OrchestrationV2Run;
  readonly binding: ThreadPolicyBinding;
  readonly lineage: ThreadPolicyContinuationLineage;
  readonly cancelled: boolean;
}

export class ContinuationStoreError extends Schema.TaggedError<
  ContinuationStoreError,
  { readonly brand: unique symbol }
>()("ContinuationStoreError", {
  operation: Schema.String,
  reason: Schema.Literals(["invalid-input", "stale", "storage"]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

export class ThreadPolicyContinuationStore extends Context.Service<
  ThreadPolicyContinuationStore,
  {
    readonly install: (
      release: FeaturePluginRelease,
      isCurrent?: () => boolean,
    ) => Effect.Effect<void, ContinuationStoreError>;
    readonly prepare: (
      events: ReadonlyArray<OrchestrationV2StoredEvent>,
    ) => Effect.Effect<ReadonlyArray<ContinuationTrigger>, ContinuationStoreError>;
    readonly capture: (
      triggers: ReadonlyArray<ContinuationTrigger>,
    ) => Effect.Effect<void, ContinuationStoreError>;
    readonly listReady: () => Effect.Effect<
      ReadonlyArray<ContinuationObservation>,
      ContinuationStoreError
    >;
    readonly get: (
      observationId: string,
    ) => Effect.Effect<ContinuationRecord | null, ContinuationStoreError>;
    readonly findByRun: (
      threadId: ThreadId,
      runId: RunId,
    ) => Effect.Effect<ContinuationRecord | null, ContinuationStoreError>;
    readonly claim: (input: {
      readonly observationId: string;
      readonly workerId: string;
    }) => Effect.Effect<ContinuationClaim | null, ContinuationStoreError>;
    readonly isClaimCurrent: (
      claim: ContinuationClaim,
    ) => Effect.Effect<boolean, ContinuationStoreError>;
    readonly park: (
      claim: ContinuationClaim,
      reason: "unavailable" | "incompatible" | "stale" | "blocked",
      delayMs?: number,
    ) => Effect.Effect<boolean, ContinuationStoreError>;
    readonly retryOrFail: (
      claim: ContinuationClaim,
      reason: "invalid-decision" | "stale" | "failed",
    ) => Effect.Effect<boolean, ContinuationStoreError>;
    readonly fail: (
      claim: ContinuationClaim,
      reason: "invalid-decision" | "failed",
    ) => Effect.Effect<boolean, ContinuationStoreError>;
    readonly complete: (
      claim: ContinuationClaim,
      receipt: ContinuationReadyReceipt,
    ) => Effect.Effect<boolean, ContinuationStoreError>;
    readonly transferApproval: (
      claim: ContinuationClaim,
      input: {
        readonly proposalId: string;
        readonly resultSequence: number;
        readonly maxContinuations?: number;
      },
    ) => Effect.Effect<boolean, ContinuationStoreError>;
    readonly checkApproval: (
      input: ContinuationApprovalIdentity,
    ) => Effect.Effect<"ready" | "blocked" | "stale", ContinuationStoreError>;
    readonly completeApproval: (
      input: ContinuationApprovalIdentity,
      receipt: ApprovedContinuationReceipt,
    ) => Effect.Effect<boolean, ContinuationStoreError>;
    readonly cancelThread: (
      threadId: ThreadId,
      reason: "stopped" | "deleted",
    ) => Effect.Effect<void, ContinuationStoreError>;
    /** Lifts an earlier Stop from a run the user retried, which keeps its ordinal. */
    readonly reopenRun: (
      threadId: ThreadId,
      runOrdinal: number,
    ) => Effect.Effect<void, ContinuationStoreError>;
    readonly reconcile: Effect.Effect<void, ContinuationStoreError>;
    readonly notifyAvailable: Effect.Effect<void>;
    readonly awaitAvailable: Effect.Effect<void>;
    readonly hasUnfinished: Effect.Effect<boolean, ContinuationStoreError>;
  }
>()("t3/plugins/ThreadPolicyContinuationStore") {}

interface ObservationRow {
  readonly payload_json: string;
  readonly status: ContinuationRecord["status"];
  readonly attempt_count: number;
  readonly available_at: string;
  readonly lease_owner: string | null;
  readonly lease_token: string | null;
  readonly lease_expires_at: string | null;
  readonly last_reason: string | null;
  readonly receipt_json: string | null;
}

const decodeObservation = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ContinuationObservationSchema),
);
const encodeObservation = Schema.encodeEffect(Schema.fromJsonString(ContinuationObservationSchema));
const decodeReceipt = Schema.decodeUnknownEffect(Schema.fromJsonString(ContinuationReceiptSchema));
const encodeReceipt = Schema.encodeEffect(Schema.fromJsonString(ContinuationReceiptSchema));
const approvalIdentityCodec = Schema.fromJsonString(ContinuationApprovalIdentitySchema);
const encodeApprovalIdentity = Schema.encodeEffect(approvalIdentityCodec);
const decodeApprovalIdentity = Schema.decodeUnknownEffect(approvalIdentityCodec);
const decodeDeclaration = Schema.decodeUnknownEffect(
  Schema.fromJsonString(FeatureThreadKindDeclaration),
);
const encodeDeclaration = Schema.encodeEffect(Schema.fromJsonString(FeatureThreadKindDeclaration));
const isStoreError = Schema.is(ContinuationStoreError);
const storageError = (operation: string) => (cause: unknown) =>
  isStoreError(cause) ? cause : new ContinuationStoreError({ operation, reason: "storage", cause });

const decodeRecord = Effect.fn("ThreadPolicyContinuationStore.decodeRecord")(function* (
  row: ObservationRow,
) {
  const payload = yield* decodeObservation(row.payload_json);
  return {
    ...payload,
    status: row.status,
    attemptCount: row.attempt_count,
    availableAt: row.available_at,
    leaseExpiresAt: row.lease_expires_at,
    lastReason: row.last_reason,
    receipt: row.receipt_json === null ? null : yield* decodeReceipt(row.receipt_json),
  } satisfies ContinuationRecord;
});

function boundedResult(text: string): string {
  let end = Math.min(text.length, 65_536);
  if (end > 0 && end < text.length) {
    const previous = text.charCodeAt(end - 1);
    const next = text.charCodeAt(end);
    if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
  }
  return text.slice(0, end);
}

function continuationLimit(record: ContinuationRecord, activeLimit: number | undefined) {
  const captured = record.observation.lineage.maxContinuations;
  return Math.min(captured, record.receipt?.maxContinuations ?? captured, activeLimit ?? captured);
}

function nextLineage(
  prior: ContinuationRecord,
  activeLimit: number | undefined,
): ThreadPolicyContinuationLineage {
  const lineage = prior.observation.lineage;
  const depth = Math.min(lineage.depth + 1, lineage.maxContinuations);
  return {
    ...lineage,
    depth,
    maxContinuations: Math.max(depth, continuationLimit(prior, activeLimit)),
  };
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* environment.getEnvironmentId;
  const random = yield* SecureRandom.SecureRandom;
  const available = yield* Queue.dropping<void>(1);
  const notifyAvailable = Queue.offer(available, undefined).pipe(Effect.asVoid);

  const readStopFence = Effect.fnUntraced(function* (threadId: ThreadId) {
    const fences = yield* sql<{ readonly ordinal: number }>`
      SELECT stopped_run_ordinal AS ordinal FROM plugin_thread_policy_stop_fences
      WHERE thread_id = ${threadId}
    `;
    const exemptions = yield* sql<{ readonly ordinal: number }>`
      SELECT run_ordinal AS ordinal FROM plugin_thread_policy_stop_exceptions
      WHERE thread_id = ${threadId}
    `;
    return {
      stoppedRunOrdinal: fences[0]?.ordinal ?? 0,
      exemptRunOrdinals: exemptions.map((row) => row.ordinal),
    };
  });
  const writeStopFence = Effect.fnUntraced(function* (threadId: ThreadId, fence: PolicyStopFence) {
    yield* sql`
      INSERT INTO plugin_thread_policy_stop_fences (thread_id, stopped_run_ordinal)
      VALUES (${threadId}, ${fence.stoppedRunOrdinal})
      ON CONFLICT (thread_id) DO UPDATE SET stopped_run_ordinal = excluded.stopped_run_ordinal
    `;
    yield* sql`DELETE FROM plugin_thread_policy_stop_exceptions WHERE thread_id = ${threadId}`;
    for (const runOrdinal of fence.exemptRunOrdinals)
      yield* sql`
        INSERT INTO plugin_thread_policy_stop_exceptions (thread_id, run_ordinal)
        VALUES (${threadId}, ${runOrdinal})
      `;
  });

  const stopAllowed = sql`(candidate.run_ordinal > COALESCE((
    SELECT stopped_run_ordinal FROM plugin_thread_policy_stop_fences
    WHERE thread_id = candidate.thread_id
  ), 0) OR EXISTS (
    SELECT 1 FROM plugin_thread_policy_stop_exceptions AS exception
    WHERE exception.thread_id = candidate.thread_id AND exception.run_ordinal = candidate.run_ordinal
  ))`;
  const sourceRun = sql`
    SELECT 1 FROM orchestration_v2_projection_threads AS thread
    JOIN projection_projects AS project ON project.project_id = thread.project_id
    JOIN orchestration_v2_projection_runs AS run
      ON run.thread_id = thread.thread_id AND run.run_id = candidate.run_id
    WHERE thread.thread_id = candidate.thread_id
      AND thread.project_id = json_extract(candidate.payload_json, '$.scope.projectId')
      AND json_extract(candidate.payload_json, '$.scope.environmentId') = ${environmentId}
      AND thread.deleted_at IS NULL AND project.deleted_at IS NULL
      AND COALESCE(json_extract(thread.payload_json, '$.lineage.relationshipToParent'), '') != 'subagent'
      AND json_extract(thread.payload_json, '$.policy.revision') = candidate.binding_revision
      AND json_extract(thread.payload_json, '$.policy.kind.pluginId') = json_extract(candidate.payload_json, '$.binding.kind.pluginId')
      AND json_extract(thread.payload_json, '$.policy.kind.localId') = json_extract(candidate.payload_json, '$.binding.kind.localId')
      AND json_extract(thread.payload_json, '$.policy.kind.contractVersion') = json_extract(candidate.payload_json, '$.binding.kind.contractVersion')
      AND json_extract(thread.payload_json, '$.policy.configVersion') = json_extract(candidate.payload_json, '$.binding.configVersion')
      AND run.ordinal = candidate.run_ordinal
      AND run.status = json_extract(candidate.payload_json, '$.observation.status')
      AND json_extract(run.payload_json, '$.activeAttemptId') IS json_extract(candidate.payload_json, '$.observation.attemptId')
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs AS newer
        WHERE newer.thread_id = thread.thread_id AND newer.ordinal > run.ordinal
          -- A queued turn the user retracted never ran, so it does not supersede the turn before it.
          AND NOT (newer.status = 'cancelled' AND json_extract(newer.payload_json, '$.startedAt') IS NULL)
      )
  `;
  const sourceIsCurrent = sql`${stopAllowed} AND EXISTS (${sourceRun})`;
  const readiness = (now: string) => sql`
    ${stopAllowed}
    AND EXISTS (
      ${sourceRun}
        AND thread.archived_at IS NULL AND project.archived_at IS NULL
        AND COALESCE(json_extract(thread.payload_json, '$.settledOverride'), '') != 'settled'
        AND (json_extract(thread.payload_json, '$.snoozedUntil') IS NULL
          OR json_extract(thread.payload_json, '$.snoozedUntil') <= ${now})
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runtime_requests AS request
          WHERE request.thread_id = thread.thread_id AND request.status = 'pending'
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items AS item
          WHERE item.thread_id = thread.thread_id AND item.run_id = candidate.run_id
            AND item.type = 'run_interrupt_request' AND item.status <> 'cancelled'
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items AS item
          WHERE item.thread_id = thread.thread_id AND (
            (item.type = 'user_message' AND item.status = 'pending'
              -- A message removed from the queue keeps its pending prompt, but nothing will send it.
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs AS removed
                WHERE removed.run_id = item.run_id AND removed.status = 'cancelled'
                  AND json_extract(removed.payload_json, '$.startedAt') IS NULL
              ))
            OR (item.type = 'secret_request' AND json_extract(item.payload_json, '$.secretStatus') = 'pending')
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_effect_outbox AS effect
          WHERE effect.thread_id = thread.thread_id AND effect.status IN ('pending', 'running')
            AND (effect.effect_type = 'provider-thread.rollback'
              OR (effect.effect_type = 'checkpoint.capture'
                AND json_extract(effect.payload_json, '$.runId') = candidate.run_id))
        )
    )
  `;
  const fence = (claim: ContinuationClaim, now: string) => sql`
    candidate.observation_id = ${claim.observation.observationId}
    AND candidate.status = 'running' AND candidate.lease_owner = ${claim.workerId}
    AND candidate.lease_token = ${claim.token} AND candidate.attempt_count = ${claim.attempt}
    AND candidate.lease_expires_at > ${now}
  `;
  const approvalFence = (input: ContinuationApprovalIdentity) => sql`
    candidate.observation_id = ${input.observationId}
    AND candidate.command_id = ${input.commandId} AND candidate.status = 'processed'
    AND json_extract(candidate.receipt_json, '$.outcome') = 'approval'
    AND json_extract(candidate.receipt_json, '$.commandId') = ${input.commandId}
    AND json_extract(candidate.receipt_json, '$.proposalId') = ${input.proposalId}
  `;
  const copyApprovalIdentity = (input: ContinuationApprovalIdentity, operation: string) =>
    encodeApprovalIdentity(input).pipe(
      Effect.flatMap(decodeApprovalIdentity),
      Effect.mapError(
        (cause) => new ContinuationStoreError({ operation, reason: "invalid-input", cause }),
      ),
    );
  const readOne = Effect.fn("ThreadPolicyContinuationStore.readOne")(function* (
    rows: ReadonlyArray<ObservationRow>,
  ) {
    return rows[0] === undefined ? null : yield* decodeRecord(rows[0]);
  });
  const reconcile = Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
        UPDATE plugin_thread_policy_observations AS candidate
        SET status = 'cancelled', lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL,
          completed_at = ${now}, updated_at = ${now}, last_reason = 'stale-source'
        WHERE candidate.status IN ('pending', 'running') AND NOT (${sourceIsCurrent})
      `;
  }).pipe(
    Effect.mapError(storageError("reconcile")),
    Effect.withSpan("ThreadPolicyContinuationStore.reconcile"),
  );

  return ThreadPolicyContinuationStore.of({
    install: Effect.fn("ThreadPolicyContinuationStore.install")(
      function* (release, isCurrent = () => true) {
        if (!isCurrent())
          return yield* new ContinuationStoreError({ operation: "install", reason: "stale" });
        for (const declaration of release.threadKinds ?? []) {
          const json = yield* encodeDeclaration(declaration);
          yield* sql`
            INSERT INTO plugin_thread_policy_continuation_definitions
              (plugin_id, kind_id, contract_version, config_version, declaration_json)
            VALUES (${release.pluginId}, ${declaration.localId}, ${declaration.contractVersion}, ${declaration.configVersion}, ${json})
            ON CONFLICT (plugin_id, kind_id, contract_version, config_version)
            DO UPDATE SET declaration_json = excluded.declaration_json
          `;
        }
        if (!isCurrent())
          return yield* new ContinuationStoreError({ operation: "install", reason: "stale" });
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          UPDATE plugin_thread_policy_observations SET available_at = ${now}, updated_at = ${now}
          WHERE status = 'pending' AND last_reason IN ('unavailable', 'incompatible')
            AND json_extract(payload_json, '$.binding.kind.pluginId') = ${release.pluginId}
        `;
        if (!isCurrent())
          return yield* new ContinuationStoreError({ operation: "install", reason: "stale" });
        yield* sql.afterCommit(notifyAvailable);
      },
      (effect) => sql.withTransaction(effect),
      Effect.mapError(storageError("install")),
    ),
    prepare: Effect.fn("ThreadPolicyContinuationStore.prepare")(
      function* (events) {
        const triggers: ContinuationTrigger[] = [];
        const seen = new Set<RunId>();
        const created = new Map<ThreadId, OrchestrationV2AppThread>();
        for (const stored of events) {
          const { event } = stored;
          if (event.type === "thread.created") created.set(event.threadId, event.payload);
          if (event.type !== "run.created" && event.type !== "run.updated") continue;
          const run = event.payload;
          if (run.routingCoordinator !== undefined) continue;
          if ((run.status !== "completed" && run.status !== "failed") || seen.has(run.id)) continue;
          // Preparation retries reuse the run and attempt IDs; no execution has finished yet.
          if (run.status === "failed" && run.startedAt === null) continue;
          seen.add(run.id);
          const thread =
            (yield* projections.findThread(event.threadId)) ?? created.get(event.threadId);
          if (
            thread == null ||
            thread.deletedAt !== null ||
            thread.lineage.relationshipToParent === "subagent"
          )
            continue;
          const policy = threadPolicyOf(thread);
          if (isBuiltinChatPolicy(policy)) continue;
          const priorRun = yield* sql<{ status: string; started_at: string | null }>`
            SELECT status, json_extract(payload_json, '$.startedAt') AS started_at
            FROM orchestration_v2_projection_runs WHERE run_id = ${run.id} AND thread_id = ${event.threadId}
          `;
          if (
            priorRun[0]?.status === "completed" ||
            (priorRun[0]?.status === "failed" && priorRun[0].started_at !== null)
          )
            continue;
          const definitions = yield* sql<{ declaration_json: string }>`
            SELECT declaration_json FROM plugin_thread_policy_continuation_definitions
            WHERE plugin_id = ${policy.kind.pluginId} AND kind_id = ${policy.kind.localId}
              AND contract_version = ${policy.kind.contractVersion} AND config_version = ${policy.configVersion}
          `;
          const declaration =
            definitions[0] === undefined
              ? undefined
              : yield* decodeDeclaration(definitions[0].declaration_json);
          const continuation = declaration?.continuation;
          const priorRows = yield* sql<ObservationRow>`
            SELECT * FROM plugin_thread_policy_observations WHERE followup_run_id = ${run.id} LIMIT 1
          `;
          const prior = yield* readOne(priorRows);
          if (prior === null && continuation?.type !== "plugin") continue;
          const binding = yield* projections.getThreadPolicyBinding(thread);
          const handler =
            continuation?.type === "plugin"
              ? {
                  localId: continuation.localId,
                  contractVersion: continuation.contractVersion,
                  domainId: continuation.domainId,
                }
              : undefined;
          const cancelled =
            prior !== null &&
            (prior.status !== "processed" ||
              prior.receipt?.outcome !== "continue" ||
              canonicalJson(prior.binding) !== canonicalJson(binding) ||
              canonicalJson(prior.observation.lineage.handler) !== canonicalJson(handler) ||
              prior.observation.lineage.depth >= prior.observation.lineage.maxContinuations);
          const lineage: ThreadPolicyContinuationLineage =
            prior === null
              ? {
                  binding: threadPolicySummaryOf(binding),
                  handler: handler!,
                  originRunId: run.id,
                  depth: 0,
                  maxContinuations:
                    continuation!.type === "plugin" ? continuation!.maxContinuations : 1,
                }
              : nextLineage(
                  prior,
                  continuation?.type === "plugin" ? continuation.maxContinuations : undefined,
                );
          triggers.push({ stored, run, binding: prior?.binding ?? binding, lineage, cancelled });
        }
        return triggers;
      },
      Effect.mapError(storageError("prepare")),
    ),
    capture: Effect.fn("ThreadPolicyContinuationStore.capture")(
      function* (triggers) {
        for (const trigger of triggers) {
          const thread = yield* projections.findThread(trigger.stored.event.threadId);
          if (
            thread === null ||
            thread.deletedAt !== null ||
            Option.isNone(yield* projects.get(thread.projectId))
          )
            continue;
          const { turnItems } = yield* projections.getThreadRecords(thread.id, ["turnItems"], {
            turnItemRunIds: [trigger.run.id],
            turnItemTypes: ["assistant_message"],
          });
          const messages = turnItems.filter(
            (item) =>
              item.type === "assistant_message" && !item.streaming && item.delivery !== "async",
          );
          const answer =
            messages.findLast(
              (item) => item.type === "assistant_message" && item.phase === "final_answer",
            ) ?? messages.at(-1);
          const text = answer?.type === "assistant_message" ? answer.text : "";
          const resultText = boundedResult(text);
          const observationId = stableId(
            "thread-policy-observation",
            trigger.binding.kind.pluginId,
            trigger.binding.kind.localId,
            trigger.binding.kind.contractVersion,
            String(trigger.binding.revision),
            thread.id,
            trigger.run.id,
            "run-terminal",
          );
          const scope = { environmentId, projectId: thread.projectId, threadId: thread.id };
          const payload: ContinuationObservation = {
            observation: {
              phase: "run-terminal",
              observationId,
              sourceEventId: trigger.stored.event.id,
              sourceSequence: trigger.stored.sequence,
              threadId: thread.id,
              runId: trigger.run.id,
              attemptId: trigger.run.activeAttemptId,
              checkpointId: trigger.run.checkpointId,
              occurredAt: DateTime.formatIso(trigger.stored.event.occurredAt),
              status: trigger.run.status === "failed" ? "failed" : "completed",
              resultText,
              resultTruncated: resultText.length < text.length,
              lineage: trigger.lineage,
            },
            binding: trigger.binding,
            scope,
            commandId: CommandId.make(stableId("thread-policy-continuation", observationId)),
            runOrdinal: trigger.run.ordinal,
          };
          const json = yield* encodeObservation(payload);
          const now = DateTime.formatIso(yield* DateTime.now);
          const stopped = yield* sql<{ stopped: number }>`
            SELECT EXISTS (
              SELECT 1 FROM plugin_thread_policy_stop_fences AS fence
              WHERE fence.thread_id = ${thread.id} AND fence.stopped_run_ordinal >= ${trigger.run.ordinal}
                AND NOT EXISTS (
                  SELECT 1 FROM plugin_thread_policy_stop_exceptions AS exception
                  WHERE exception.thread_id = fence.thread_id AND exception.run_ordinal = ${trigger.run.ordinal}
                )
            ) AS stopped
          `;
          const cancelled =
            trigger.cancelled ||
            stopped[0]?.stopped === 1 ||
            !sameThreadPolicy(threadPolicyOf(thread), trigger.binding);
          yield* sql`
            INSERT INTO plugin_thread_policy_observations
              (observation_id, thread_id, binding_revision, run_id, run_ordinal, phase, source_event_id,
                source_sequence, command_id, payload_json, status, available_at, last_reason, created_at, updated_at, completed_at)
            VALUES (${observationId}, ${thread.id}, ${trigger.binding.revision}, ${trigger.run.id}, ${trigger.run.ordinal},
              'run-terminal', ${trigger.stored.event.id}, ${trigger.stored.sequence}, ${payload.commandId}, ${json},
              ${cancelled ? "cancelled" : "pending"}, ${now}, ${cancelled ? "stale-source" : null}, ${now}, ${now}, ${cancelled ? now : null})
            ON CONFLICT DO NOTHING
          `;
        }
        if (triggers.length > 0) yield* sql.afterCommit(notifyAvailable);
      },
      Effect.mapError(storageError("capture")),
    ),
    listReady: Effect.fn("ThreadPolicyContinuationStore.listReady")(
      function* () {
        yield* reconcile;
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          UPDATE plugin_thread_policy_observations SET status = 'failed', lease_owner = NULL,
            lease_token = NULL, lease_expires_at = NULL, completed_at = ${now}, updated_at = ${now}, last_reason = 'attempts-exhausted'
          WHERE status = 'running' AND lease_expires_at <= ${now} AND attempt_count >= ${MAX_ATTEMPTS}
        `;
        const rows = yield* sql<ObservationRow>`
          SELECT candidate.* FROM plugin_thread_policy_observations AS candidate
          WHERE ((candidate.status = 'pending' AND candidate.available_at <= ${now})
              OR (candidate.status = 'running' AND candidate.lease_expires_at <= ${now}))
            AND candidate.attempt_count < ${MAX_ATTEMPTS} AND ${readiness(now)}
          ORDER BY candidate.source_sequence, candidate.observation_id
          LIMIT 32
        `;
        return yield* Effect.forEach(rows, (row) => decodeObservation(row.payload_json));
      },
      Effect.mapError(storageError("list-ready")),
    ),
    get: Effect.fn("ThreadPolicyContinuationStore.get")(
      function* (observationId) {
        return yield* readOne(
          yield* sql<ObservationRow>`SELECT * FROM plugin_thread_policy_observations WHERE observation_id = ${observationId}`,
        );
      },
      Effect.mapError(storageError("get")),
    ),
    findByRun: Effect.fn("ThreadPolicyContinuationStore.findByRun")(
      function* (threadId, runId) {
        return yield* readOne(
          yield* sql<ObservationRow>`
          SELECT * FROM plugin_thread_policy_observations WHERE thread_id = ${threadId} AND run_id = ${runId}
          ORDER BY source_sequence LIMIT 1
        `,
        );
      },
      Effect.mapError(storageError("find-by-run")),
    ),
    claim: Effect.fn("ThreadPolicyContinuationStore.claim")(
      function* ({ observationId, workerId }) {
        const clock = yield* DateTime.now;
        const now = DateTime.formatIso(clock);
        const expiresAt = DateTime.formatIso(DateTime.add(clock, { milliseconds: LEASE_MS }));
        const token = yield* random.uuidV4();
        const rows = yield* sql<ObservationRow>`
          UPDATE plugin_thread_policy_observations AS candidate
          SET status = 'running', attempt_count = attempt_count + 1, lease_owner = ${workerId},
            lease_token = ${token}, lease_expires_at = ${expiresAt}, updated_at = ${now}, last_reason = NULL
          WHERE candidate.observation_id = ${observationId} AND candidate.attempt_count < ${MAX_ATTEMPTS}
            AND ((candidate.status = 'pending' AND candidate.available_at <= ${now})
              OR (candidate.status = 'running' AND candidate.lease_expires_at <= ${now}))
            AND ${readiness(now)}
          RETURNING *
        `;
        const row = rows[0];
        if (row === undefined) return null;
        return {
          ...(yield* decodeObservation(row.payload_json)),
          workerId,
          token,
          attempt: row.attempt_count,
          expiresAt,
        };
      },
      Effect.mapError(storageError("claim")),
    ),
    isClaimCurrent: Effect.fn("ThreadPolicyContinuationStore.isClaimCurrent")(
      function* (claim) {
        const now = DateTime.formatIso(yield* DateTime.now);
        const rows = yield* sql`
          SELECT 1 FROM plugin_thread_policy_observations AS candidate WHERE ${fence(claim, now)} AND ${readiness(now)}
        `;
        return rows.length > 0;
      },
      Effect.mapError(storageError("claim-current")),
    ),
    park: Effect.fn("ThreadPolicyContinuationStore.park")(
      function* (claim, reason, delayMs = 1_000) {
        const clock = yield* DateTime.now;
        const now = DateTime.formatIso(clock);
        const availableAt = DateTime.formatIso(
          DateTime.add(clock, { milliseconds: Math.max(0, delayMs) }),
        );
        const rows = yield* sql`
          UPDATE plugin_thread_policy_observations AS candidate SET status = 'pending',
            attempt_count = MAX(0, attempt_count - 1), lease_owner = NULL, lease_token = NULL,
            lease_expires_at = NULL, available_at = ${availableAt}, updated_at = ${now}, last_reason = ${reason}
          WHERE ${fence(claim, now)} RETURNING observation_id
        `;
        if (rows.length > 0) yield* sql.afterCommit(notifyAvailable);
        return rows.length > 0;
      },
      Effect.mapError(storageError("park")),
    ),
    retryOrFail: Effect.fn("ThreadPolicyContinuationStore.retryOrFail")(
      function* (claim, reason) {
        const clock = yield* DateTime.now;
        const now = DateTime.formatIso(clock);
        const availableAt = DateTime.formatIso(DateTime.add(clock, { seconds: 1 }));
        const rows = yield* sql`
          UPDATE plugin_thread_policy_observations AS candidate
          SET status = CASE WHEN attempt_count >= ${MAX_ATTEMPTS} THEN 'failed' ELSE 'pending' END,
            lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, available_at = ${availableAt},
            updated_at = ${now}, last_reason = ${reason},
            completed_at = CASE WHEN attempt_count >= ${MAX_ATTEMPTS} THEN ${now} ELSE NULL END
          WHERE ${fence(claim, now)} RETURNING observation_id
        `;
        if (rows.length > 0) yield* sql.afterCommit(notifyAvailable);
        return rows.length > 0;
      },
      Effect.mapError(storageError("retry")),
    ),
    fail: Effect.fn("ThreadPolicyContinuationStore.fail")(
      function* (claim, reason) {
        const now = DateTime.formatIso(yield* DateTime.now);
        const rows = yield* sql`
          UPDATE plugin_thread_policy_observations AS candidate SET status = 'failed',
            lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL,
            updated_at = ${now}, completed_at = ${now}, last_reason = ${reason}
          WHERE ${fence(claim, now)} RETURNING observation_id
        `;
        return rows.length > 0;
      },
      Effect.mapError(storageError("fail")),
    ),
    complete: Effect.fn("ThreadPolicyContinuationStore.complete")(
      function* (claim, receipt) {
        if (
          receipt.commandId !== claim.commandId ||
          (receipt.outcome === "continue") !== (receipt.followupRunId !== undefined) ||
          (receipt.outcome === "continue" &&
            (claim.observation.lineage.depth >=
              Math.min(
                claim.observation.lineage.maxContinuations,
                receipt.maxContinuations ?? claim.observation.lineage.maxContinuations,
              ) ||
              receipt.followupRunId === claim.observation.runId))
        )
          return yield* new ContinuationStoreError({
            operation: "complete",
            reason: "invalid-input",
          });
        const json = yield* encodeReceipt(receipt);
        const now = DateTime.formatIso(yield* DateTime.now);
        const rows = yield* sql`
          UPDATE plugin_thread_policy_observations AS candidate SET status = 'processed',
            lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, receipt_json = ${json},
            followup_run_id = ${receipt.followupRunId ?? null}, updated_at = ${now}, completed_at = ${now}, last_reason = NULL
          WHERE ${fence(claim, now)} AND ${stopAllowed} RETURNING observation_id
        `;
        return rows.length > 0;
      },
      Effect.mapError(storageError("complete")),
    ),
    transferApproval: Effect.fn("ThreadPolicyContinuationStore.transferApproval")(
      function* (claim, input) {
        const commandId = claim.commandId;
        const json = yield* encodeReceipt({
          ...input,
          outcome: "approval",
          commandId,
        }).pipe(
          Effect.mapError(
            (cause) =>
              new ContinuationStoreError({
                operation: "transfer-approval",
                reason: "invalid-input",
                cause,
              }),
          ),
        );
        const now = DateTime.formatIso(yield* DateTime.now);
        const rows = yield* sql`
          UPDATE plugin_thread_policy_observations AS candidate SET status = 'processed',
            lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, receipt_json = ${json},
            followup_run_id = NULL, updated_at = ${now}, completed_at = ${now}, last_reason = NULL
          WHERE ${fence(claim, now)} AND candidate.command_id = ${commandId} AND ${readiness(now)}
          RETURNING observation_id
        `;
        return rows.length > 0;
      },
      Effect.mapError(storageError("transfer-approval")),
    ),
    checkApproval: Effect.fn("ThreadPolicyContinuationStore.checkApproval")(
      function* (input) {
        const request = yield* copyApprovalIdentity(input, "check-approval");
        const now = DateTime.formatIso(yield* DateTime.now);
        const rows = yield* sql<{ readonly source_current: number; readonly ready: number }>`
          SELECT CASE WHEN ${sourceIsCurrent} THEN 1 ELSE 0 END AS source_current,
            CASE WHEN ${readiness(now)} THEN 1 ELSE 0 END AS ready
          FROM plugin_thread_policy_observations AS candidate WHERE ${approvalFence(request)}
        `;
        const row = rows[0];
        if (row === undefined || row.source_current === 0) return "stale" as const;
        return row.ready === 1 ? ("ready" as const) : ("blocked" as const);
      },
      Effect.mapError(storageError("check-approval")),
    ),
    completeApproval: Effect.fn("ThreadPolicyContinuationStore.completeApproval")(
      function* (input, receipt) {
        const request = yield* copyApprovalIdentity(input, "complete-approval");
        const record = yield* readOne(
          yield* sql<ObservationRow>`
            SELECT candidate.* FROM plugin_thread_policy_observations AS candidate
            WHERE ${approvalFence(request)}
          `,
        );
        if (record === null) return false;
        const maxContinuations = continuationLimit(record, receipt.maxContinuations);
        const json = yield* encodeReceipt({
          ...receipt,
          ...(receipt.outcome === "continue" ? { maxContinuations } : {}),
        }).pipe(
          Effect.mapError(
            (cause) =>
              new ContinuationStoreError({
                operation: "complete-approval",
                reason: "invalid-input",
                cause,
              }),
          ),
        );
        const captured = yield* decodeReceipt(json);
        if (
          captured.commandId !== request.commandId ||
          (captured.outcome !== "complete" && captured.outcome !== "continue") ||
          (captured.outcome === "continue") !== (captured.followupRunId !== undefined)
        )
          return yield* new ContinuationStoreError({
            operation: "complete-approval",
            reason: "invalid-input",
          });
        if (
          captured.outcome === "continue" &&
          (record.observation.lineage.depth >= maxContinuations ||
            captured.followupRunId === record.observation.runId)
        )
          return yield* new ContinuationStoreError({
            operation: "complete-approval",
            reason: "invalid-input",
          });
        const now = DateTime.formatIso(yield* DateTime.now);
        // EventSink checks readiness before applying the approved run. That run can
        // itself make the source no longer latest, so finalization keeps only its fence.
        const rows = yield* sql`
          UPDATE plugin_thread_policy_observations AS candidate SET receipt_json = ${json},
            followup_run_id = ${captured.followupRunId ?? null}, updated_at = ${now}, completed_at = ${now}, last_reason = NULL
          WHERE ${approvalFence(request)} AND ${stopAllowed} RETURNING observation_id
        `;
        return rows.length > 0;
      },
      Effect.mapError(storageError("complete-approval")),
    ),
    cancelThread: Effect.fn("ThreadPolicyContinuationStore.cancelThread")(
      function* (threadId, reason) {
        const now = DateTime.formatIso(yield* DateTime.now);
        // Read and write the fence in one transaction, as the single upsert it replaced was atomic.
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const latest = yield* sql<{ readonly ordinal: number }>`
              SELECT COALESCE(MAX(ordinal), 0) AS ordinal
              FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId}
            `;
            const fence = yield* readStopFence(threadId);
            yield* writeStopFence(threadId, stopPolicyFence(fence, latest[0]?.ordinal ?? 0));
          }),
        );
        yield* sql`
          UPDATE plugin_thread_policy_observations SET status = 'cancelled', lease_owner = NULL,
            lease_token = NULL, lease_expires_at = NULL, completed_at = ${now}, updated_at = ${now}, last_reason = ${reason}
          WHERE thread_id = ${threadId} AND status IN ('pending', 'running')
        `;
        yield* sql.afterCommit(notifyAvailable);
      },
      Effect.mapError(storageError("cancel-thread")),
    ),
    reopenRun: Effect.fn("ThreadPolicyContinuationStore.reopenRun")(
      function* (threadId, runOrdinal) {
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const fence = yield* readStopFence(threadId);
            const started = yield* sql<{ readonly ordinal: number }>`
              SELECT ordinal FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND ordinal > ${runOrdinal}
                AND json_extract(payload_json, '$.startedAt') IS NOT NULL
            `;
            const reopened = reopenPolicyFence(
              fence,
              runOrdinal,
              started.map((run) => run.ordinal),
            );
            if (reopened !== fence) yield* writeStopFence(threadId, reopened);
          }),
        );
      },
      Effect.mapError(storageError("reopen-run")),
    ),
    notifyAvailable,
    awaitAvailable: Queue.take(available),
    hasUnfinished: sql`
      SELECT 1 FROM plugin_thread_policy_observations
      WHERE status IN ('pending', 'running') LIMIT 1
    `.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(storageError("has-unfinished")),
    ),
    reconcile,
  });
});

export const layer = Layer.effect(ThreadPolicyContinuationStore, make);
