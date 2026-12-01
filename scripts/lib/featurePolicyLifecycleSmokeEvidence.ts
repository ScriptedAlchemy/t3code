// The packaged Playwright smoke reads one synchronous, read-only SQLite snapshot.
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeAssert from "node:assert/strict";
import * as NodeSqlite from "node:sqlite";

import {
  BUILTIN_CHAT_POLICY_BINDING,
  OrchestrationV2RunStatus,
  ThreadPolicyApproval,
  ThreadPolicyApprovalRespondRequest,
  ThreadPolicyApprovalRespondResult,
  ThreadPolicyBinding,
  ThreadPolicyRunWork,
  ThreadPolicyWorkOwner,
} from "@t3tools/contracts";
import { FeatureContextRequest } from "@t3tools/plugin-api/feature-context";
import {
  threadRoutingDeclaration,
  threadRoutingDomain,
  threadRoutingIdentity,
} from "@t3tools/plugin-thread-context/thread-routing-metadata";
import * as Schema from "effect/Schema";

export interface FeaturePolicyLifecycleSmokeEvidenceInput {
  readonly phase: "available" | "missing-before-stop" | "missing" | "restored";
  readonly environmentId: string;
  readonly projectId: string;
  readonly stop: {
    readonly threadId: string;
    readonly parentRunId: string;
    readonly parentMessageId: string;
    readonly childThreadId: string;
    readonly taskId: string;
    readonly initialRunId: string;
    readonly queuedRunId: string;
    readonly queuedMessageId: string;
    readonly proposal: ThreadPolicyApproval;
    readonly stopCommandId?: string;
  };
  readonly decline: { readonly threadId: string; readonly proposal: ThreadPolicyApproval };
  readonly restore: {
    readonly threadId: string;
    readonly proposal: ThreadPolicyApproval;
    readonly childThreadId?: string;
  };
}

const RunEvidence = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  ordinal: Schema.Int,
  providerInstanceId: Schema.String,
  providerThreadId: Schema.NullOr(Schema.String),
  userMessageId: Schema.String,
  activeAttemptId: Schema.NullOr(Schema.String),
  status: OrchestrationV2RunStatus,
  queueHeld: Schema.optionalKey(Schema.Boolean),
  startedAt: Schema.NullOr(Schema.String),
  completedAt: Schema.NullOr(Schema.String),
  delegatedTaskId: Schema.optionalKey(Schema.String),
  policyWork: Schema.optionalKey(ThreadPolicyRunWork),
});
const decodeRun = Schema.decodeUnknownSync(Schema.fromJsonString(RunEvidence));
const decodeBinding = Schema.decodeUnknownSync(Schema.fromJsonString(ThreadPolicyBinding));
const decodeOwner = Schema.decodeUnknownSync(Schema.fromJsonString(ThreadPolicyWorkOwner));
const decodeApproval = Schema.decodeUnknownSync(Schema.fromJsonString(ThreadPolicyApproval));
const decodeApprovalRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(ThreadPolicyApprovalRespondRequest),
);
const decodeApprovalResult = Schema.decodeUnknownSync(
  Schema.fromJsonString(ThreadPolicyApprovalRespondResult),
);
const decodeContextRequest = Schema.decodeUnknownSync(Schema.fromJsonString(FeatureContextRequest));
const decodeFixtureEvidence = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      phase: Schema.Literals(["start", "steer"]),
      instanceId: Schema.String,
      sessionId: Schema.String,
      threadId: Schema.String,
      runId: Schema.String,
      providerTurnId: Schema.String,
      messageId: Schema.String,
      messageText: Schema.String,
    }),
  ),
);
const decodeStop = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("delegated-tasks.stop"),
      scope: Schema.Struct({
        taskIds: Schema.Array(Schema.String),
        threads: Schema.Array(
          Schema.Struct({
            threadId: Schema.String,
            lastRunOrdinal: Schema.Int,
            runs: Schema.Array(
              Schema.Struct({ runId: Schema.String, attemptId: Schema.NullOr(Schema.String) }),
            ),
          }),
        ),
        policyWork: Schema.Array(
          Schema.Struct({
            parentThreadId: Schema.String,
            childThreadId: Schema.String,
            runId: Schema.String,
            messageId: Schema.String,
            policyWork: ThreadPolicyRunWork,
            attemptId: Schema.NullOr(Schema.String),
            providerTurnId: Schema.NullOr(Schema.String),
          }),
        ),
      }),
    }),
  ),
);
const one = <Value>(values: ReadonlyArray<Value>, label: string): Value => {
  NodeAssert.equal(values.length, 1, label);
  const value = values[0];
  NodeAssert.ok(value !== undefined, label);
  return value;
};

export function readFeaturePolicyLifecycleSmokeEvidence(
  filename: string,
  input: FeaturePolicyLifecycleSmokeEvidenceInput,
) {
  const database = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
  try {
    database.exec("BEGIN");
    const stopped = input.phase === "missing" || input.phase === "restored";
    const scope = (threadId: string) => ({
      environmentId: input.environmentId,
      projectId: input.projectId,
      threadId,
    });
    const count = (query: string, ...parameters: NodeSqlite.SQLInputValue[]) => {
      const value = database.prepare(query).get(...parameters)?.count;
      NodeAssert.ok(typeof value === "number");
      return value;
    };
    const thread = (threadId: string) => {
      const row = database
        .prepare(`SELECT project_id, json_extract(payload_json, '$.policyBinding') AS binding,
          json_extract(payload_json, '$.lineage.parentThreadId') AS parent_thread_id
          FROM orchestration_v2_projection_threads WHERE thread_id = ? AND deleted_at IS NULL`)
        .get(threadId);
      NodeAssert.ok(row, "The same persisted thread remains readable.");
      NodeAssert.equal(row.project_id, input.projectId);
      return { binding: decodeBinding(row.binding), parentThreadId: row.parent_thread_id };
    };
    const runs = (threadId: string) =>
      database
        .prepare(`SELECT payload_json FROM orchestration_v2_projection_runs
          WHERE thread_id = ? ORDER BY ordinal`)
        .all(threadId)
        .map((row) => decodeRun(row.payload_json));
    const children = (threadId: string) =>
      database
        .prepare(`SELECT subagent_id, run_id, child_thread_id,
          json_extract(payload_json, '$.policyOwnership') AS owner
          FROM orchestration_v2_projection_subagents
          WHERE thread_id = ? AND child_thread_id IS NOT NULL ORDER BY subagent_id`)
        .all(threadId);
    const userMessage = (run: typeof RunEvidence.Type, expected: string) => {
      const row = database
        .prepare(`SELECT run_id, role, json_extract(payload_json, '$.text') AS text
          FROM orchestration_v2_projection_messages WHERE thread_id = ? AND message_id = ?`)
        .get(run.threadId, run.userMessageId);
      NodeAssert.ok(row);
      NodeAssert.equal(row.run_id, run.id);
      NodeAssert.equal(row.role, "user");
      NodeAssert.equal(row.text, expected, "Persisted user text does not contain inlined context.");
      return row;
    };
    const commandReceipt = (threadId: string, commandId: string, commandType: string) => {
      const row = database
        .prepare(`SELECT command_id, aggregate_id, command_type, status, result_sequence
          FROM orchestration_command_receipts WHERE command_id = ?`)
        .get(commandId);
      NodeAssert.ok(row, "The command has a durable receipt.");
      NodeAssert.equal(row.aggregate_id, threadId);
      NodeAssert.equal(row.command_type, commandType);
      NodeAssert.equal(row.status, "accepted");
      NodeAssert.ok(typeof row.result_sequence === "number");
      return { commandId, sequence: row.result_sequence };
    };
    const runHistory = (run: typeof RunEvidence.Type) =>
      database
        .prepare(`SELECT event_id, sequence, command_id,
          json_extract(payload_json, '$.status') AS status,
          LAG(json_extract(payload_json, '$.status')) OVER (ORDER BY sequence) AS previous_status
          FROM orchestration_events WHERE stream_id = ? AND event_type IN ('run.created', 'run.updated')
            AND json_extract(payload_json, '$.id') = ? ORDER BY sequence`)
        .all(run.threadId, run.id);
    const acceptedTurn = (run: typeof RunEvidence.Type) => {
      const delivery = one(
        database
          .prepare(`SELECT delivery_id, request_key, plan_digest, status, request_json
            FROM plugin_context_deliveries WHERE environment_id = ? AND project_id = ?
              AND thread_id = ? AND json_extract(request_json, '$.runId') = ?
              AND json_extract(request_json, '$.messageId') = ?
              AND json_extract(request_json, '$.phase') = 'start'`)
          .all(input.environmentId, input.projectId, run.threadId, run.id, run.userMessageId),
        "The initial provider input has exactly one durable context delivery.",
      );
      NodeAssert.equal(delivery.status, "accepted");
      const request = decodeContextRequest(delivery.request_json);
      NodeAssert.deepEqual(request.scope, scope(run.threadId));
      NodeAssert.equal(request.attemptId, run.activeAttemptId);
      NodeAssert.equal(request.providerThreadId, run.providerThreadId);
      NodeAssert.equal(
        request.text,
        database
          .prepare(`SELECT json_extract(payload_json, '$.text') AS text
            FROM orchestration_v2_projection_messages WHERE thread_id = ? AND message_id = ?`)
          .get(run.threadId, run.userMessageId)?.text,
      );
      const replies = database
        .prepare(`SELECT provider_thread_id, provider_turn_id,
          json_extract(payload_json, '$.text') AS text
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ? AND run_id = ? AND type = 'assistant_message'
            AND json_extract(payload_json, '$.streaming') = 0`)
        .all(run.threadId, run.id)
        .flatMap((row) => {
          const prefix = "T3_FIXTURE_EVIDENCE:";
          if (typeof row.text !== "string" || !row.text.startsWith(prefix)) return [];
          const evidence = decodeFixtureEvidence(row.text.slice(prefix.length));
          return evidence.phase === "start" && evidence.messageId === run.userMessageId
            ? [{ row, evidence }]
            : [];
        });
      const { row, evidence } = one(replies, "The fixture acknowledged this exact initial input.");
      NodeAssert.equal(evidence.threadId, run.threadId);
      NodeAssert.equal(evidence.runId, run.id);
      NodeAssert.equal(evidence.instanceId, run.providerInstanceId);
      NodeAssert.equal(evidence.providerTurnId, row.provider_turn_id);
      NodeAssert.equal(row.provider_thread_id, run.providerThreadId);
      NodeAssert.ok(evidence.messageText.endsWith(request.text));
      const turn = database
        .prepare(`SELECT turn.status, turn.run_attempt_id, thread.provider_session_id
          FROM orchestration_v2_projection_provider_turns AS turn
          JOIN orchestration_v2_projection_provider_threads AS thread USING (provider_thread_id)
          WHERE turn.thread_id = ? AND turn.provider_turn_id = ?`)
        .get(run.threadId, evidence.providerTurnId);
      NodeAssert.ok(turn);
      NodeAssert.equal(turn.run_attempt_id, run.activeAttemptId);
      NodeAssert.equal(turn.provider_session_id, evidence.sessionId);
      NodeAssert.equal(turn.status, run.status);
      NodeAssert.equal(
        count(
          `SELECT COUNT(*) AS count FROM orchestration_v2_projection_run_attempts
          WHERE thread_id = ? AND run_id = ?`,
          run.threadId,
          run.id,
        ),
        1,
        "Restarts did not create a second attempt for an accepted turn.",
      );
      const effect = one(
        database
          .prepare(`SELECT effect_id, command_id, status, attempt_count
            FROM orchestration_v2_effect_outbox WHERE thread_id = ?
              AND effect_type = 'provider-turn.start' AND json_extract(payload_json, '$.runId') = ?`)
          .all(run.threadId, run.id),
        "One start effect owns the accepted turn.",
      );
      NodeAssert.equal(effect.attempt_count, 1);
      NodeAssert.ok(["running", "succeeded", "cancelled"].includes(String(effect.status)));
      return { delivery, request, evidence, turn, effect };
    };
    const expectedOwner = (binding: ThreadPolicyBinding) => ({
      pluginId: threadRoutingIdentity.pluginId,
      domainId: threadRoutingDomain.localId,
      kindLocalId: threadRoutingDeclaration.localId,
      kindContractVersion: threadRoutingDeclaration.contractVersion,
      bindingRevision: binding.revision,
      key: "review",
    });
    const inertSource = (threadId: string) => {
      NodeAssert.equal(runs(threadId).length, 0, "An inert source creates no run.");
      NodeAssert.equal(children(threadId).length, 0, "An inert source creates no child.");
      for (const table of [
        "orchestration_v2_projection_messages",
        "orchestration_v2_effect_outbox",
        "plugin_domain_aggregates",
      ])
        NodeAssert.equal(
          count(`SELECT COUNT(*) AS count FROM ${table} WHERE thread_id = ?`, threadId),
          0,
          `An inert source has no writes in ${table}.`,
        );
    };
    const approval = (
      entry: { readonly threadId: string; readonly proposal: ThreadPolicyApproval },
      status: "pending" | "cancelled" | "declined" | "approved",
      stopCommandId?: string,
    ) => {
      const original = entry.proposal;
      NodeAssert.equal(original.status, "pending");
      NodeAssert.deepEqual(original.scope, scope(entry.threadId));
      NodeAssert.deepEqual(thread(entry.threadId).binding, original.binding);
      NodeAssert.equal(original.binding.kind.pluginId, threadRoutingIdentity.pluginId);
      NodeAssert.equal(original.binding.kind.localId, threadRoutingDeclaration.localId);
      NodeAssert.deepEqual(original.binding.config, { delegate: true });
      const saved = one(
        database
          .prepare(`SELECT proposal_id, source_command_id, digest, status,
            resolved_at, result_sequence, record_json
            FROM plugin_thread_policy_approvals WHERE environment_id = ? AND project_id = ?
              AND thread_id = ?`)
          .all(input.environmentId, input.projectId, entry.threadId),
        "The source retains exactly its original proposal.",
      );
      NodeAssert.equal(saved.proposal_id, original.id);
      NodeAssert.equal(saved.source_command_id, original.sourceCommandId);
      NodeAssert.equal(saved.digest, original.digest);
      NodeAssert.equal(saved.status, status);
      NodeAssert.deepEqual(decodeApproval(saved.record_json), original);
      const source = commandReceipt(entry.threadId, original.sourceCommandId, "message.dispatch");
      const responses = database
        .prepare(`SELECT command_id, principal, request_json, result_json
          FROM plugin_thread_policy_approval_receipts WHERE thread_id = ?`)
        .all(entry.threadId);
      const history = database
        .prepare(`SELECT event_id, sequence, command_id,
          json_extract(payload_json, '$.id') AS notice_id,
          json_extract(payload_json, '$.runId') AS run_id,
          json_extract(payload_json, '$.ordinal') AS ordinal,
          json_extract(payload_json, '$.policyApproval') AS approval
          FROM orchestration_events WHERE stream_id = ? AND event_type = 'turn-item.updated'
            AND json_extract(payload_json, '$.policyApproval.id') = ? ORDER BY sequence`)
        .all(entry.threadId, original.id);
      NodeAssert.deepEqual(
        history.map((event) => decodeApproval(event.approval).status),
        status === "pending" ? ["pending"] : ["pending", status],
        "Approval history never applies or revives a declined/cancelled proposal.",
      );
      const requested = history[0];
      NodeAssert.ok(requested);
      NodeAssert.deepEqual(decodeApproval(requested.approval), original);
      NodeAssert.equal(requested.command_id, original.sourceCommandId);
      NodeAssert.ok(
        typeof requested.sequence === "number" && requested.sequence <= source.sequence,
      );
      for (const event of history) {
        NodeAssert.equal(event.notice_id, requested.notice_id);
        NodeAssert.equal(event.ordinal, requested.ordinal);
        NodeAssert.equal(event.run_id, null);
        NodeAssert.equal(decodeApproval(event.approval).digest, original.digest);
      }
      const projected = one(
        database
          .prepare(`SELECT turn_item_id, run_id, ordinal,
            json_extract(payload_json, '$.policyApproval') AS approval
            FROM orchestration_v2_projection_turn_items WHERE thread_id = ?
              AND json_extract(payload_json, '$.policyApproval.id') = ?`)
          .all(entry.threadId, original.id),
        "The host projects one stable approval card.",
      );
      NodeAssert.equal(projected.turn_item_id, requested.notice_id);
      NodeAssert.equal(projected.ordinal, requested.ordinal);
      NodeAssert.equal(projected.run_id, null);
      NodeAssert.equal(decodeApproval(projected.approval).status, status);
      let response;
      if (status === "approved" || status === "declined") {
        const receipt = one(responses, "Exactly one accepted response resolves the proposal.");
        NodeAssert.ok(typeof receipt.principal === "string" && receipt.principal.length > 0);
        const request = decodeApprovalRequest(receipt.request_json);
        const result = decodeApprovalResult(receipt.result_json);
        NodeAssert.deepEqual(request.scope, original.scope);
        NodeAssert.equal(request.proposalId, original.id);
        NodeAssert.equal(request.digest, original.digest);
        NodeAssert.equal(request.commandId, receipt.command_id);
        NodeAssert.equal(request.decision, status === "approved" ? "approve" : "decline");
        NodeAssert.equal(result.commandId, request.commandId);
        NodeAssert.equal(result.sequence, saved.result_sequence);
        NodeAssert.deepEqual(result.approval, {
          ...original,
          status,
          resolvedAt: saved.resolved_at,
          resultSequence: result.sequence,
        });
        const command = commandReceipt(
          entry.threadId,
          request.commandId,
          "thread.policy.approval.respond",
        );
        NodeAssert.equal(command.sequence, result.sequence);
        NodeAssert.equal(history[1]?.command_id, request.commandId);
        response = { principal: receipt.principal, request, result };
      } else {
        NodeAssert.equal(
          responses.length,
          0,
          "A refused approval and host Stop create no response receipt.",
        );
        NodeAssert.equal(saved.result_sequence, null);
        if (status === "pending") NodeAssert.equal(saved.resolved_at, null);
        else {
          NodeAssert.ok(typeof saved.resolved_at === "string");
          NodeAssert.ok(stopCommandId !== undefined);
          NodeAssert.equal(history[1]?.command_id, stopCommandId);
        }
      }
      if (status !== "approved")
        NodeAssert.equal(
          count(
            `SELECT COUNT(*) AS count FROM plugin_domain_commands
            WHERE plugin_id = ? AND domain_id = ? AND command_id = ?`,
            threadRoutingIdentity.pluginId,
            threadRoutingDomain.localId,
            original.sourceCommandId,
          ),
          0,
          "An unapproved proposal never commits its captured domain decision.",
        );
      return { original, status, source, history, response };
    };

    const parent = one(runs(input.stop.threadId), "The held parent has no replay or wake run.");
    NodeAssert.equal(parent.id, input.stop.parentRunId);
    NodeAssert.equal(parent.userMessageId, input.stop.parentMessageId);
    NodeAssert.equal(parent.status, input.phase === "available" ? "running" : "cancelled");
    userMessage(parent, "[fixture:hold]");
    const task = one(children(input.stop.threadId), "The held parent owns exactly one child.");
    NodeAssert.equal(task.subagent_id, input.stop.taskId);
    NodeAssert.equal(task.run_id, parent.id);
    NodeAssert.equal(task.child_thread_id, input.stop.childThreadId);
    const owner = decodeOwner(task.owner);
    NodeAssert.deepEqual(owner, expectedOwner(input.stop.proposal.binding));
    const child = thread(input.stop.childThreadId);
    NodeAssert.deepEqual(child.binding, BUILTIN_CHAT_POLICY_BINDING);
    NodeAssert.equal(child.parentThreadId, input.stop.threadId);
    const childRuns = runs(input.stop.childThreadId);
    NodeAssert.equal(childRuns.length, 2, "Stop/restoration cannot add another owned execution.");
    const initial = one(
      childRuns.filter((run) => run.id === input.stop.initialRunId),
      "Initial child run.",
    );
    const queued = one(
      childRuns.filter((run) => run.id === input.stop.queuedRunId),
      "Exact queued child run.",
    );
    NodeAssert.equal(initial.status, parent.status);
    NodeAssert.equal(queued.userMessageId, input.stop.queuedMessageId);
    NodeAssert.equal(queued.status, stopped ? "cancelled" : "queued");
    NodeAssert.ok(queued.activeAttemptId !== null);
    NodeAssert.equal(queued.startedAt, null);
    NodeAssert.equal(queued.providerThreadId, initial.providerThreadId);
    if (input.phase === "missing-before-stop") NodeAssert.equal(queued.queueHeld, true);
    userMessage(initial, "Review the parent request: [fixture:hold]");
    userMessage(queued, "Review the follow-up through the same owned child.");
    for (const run of [initial, queued]) {
      NodeAssert.ok(run.policyWork);
      NodeAssert.equal(run.delegatedTaskId, input.stop.taskId);
      NodeAssert.equal(run.policyWork.parentThreadId, input.stop.threadId);
      NodeAssert.equal(run.policyWork.parentRunId, parent.id);
      NodeAssert.equal(run.policyWork.taskId, input.stop.taskId);
      NodeAssert.deepEqual(run.policyWork.owner, owner);
      NodeAssert.equal(run.policyWork.queuedOrdinal, run.ordinal);
    }
    NodeAssert.equal(initial.policyWork?.key, "initial");
    NodeAssert.equal(initial.policyWork?.origin, "create");
    NodeAssert.ok(queued.policyWork);
    NodeAssert.equal(queued.policyWork.key, "follow-up");
    NodeAssert.equal(queued.policyWork.origin, undefined);
    commandReceipt(input.stop.threadId, queued.policyWork.commandId, "message.dispatch");
    const queuedAttempt = one(
      database
        .prepare(`SELECT attempt_id, status, provider_turn_id,
          json_extract(payload_json, '$.startedAt') AS started_at
          FROM orchestration_v2_projection_run_attempts WHERE thread_id = ? AND run_id = ?`)
        .all(queued.threadId, queued.id),
      "Queue admission preallocates exactly one attempt without starting it.",
    );
    NodeAssert.equal(queuedAttempt.attempt_id, queued.activeAttemptId);
    NodeAssert.equal(queuedAttempt.status, stopped ? "cancelled" : "pending");
    NodeAssert.equal(queuedAttempt.started_at, null);
    NodeAssert.equal(queuedAttempt.provider_turn_id, null);
    for (const query of [
      `SELECT COUNT(*) AS count FROM orchestration_v2_projection_provider_turns
        WHERE thread_id = ? AND run_attempt_id IN
          (SELECT attempt_id FROM orchestration_v2_projection_run_attempts WHERE run_id = ?)`,
      `SELECT COUNT(*) AS count FROM orchestration_v2_effect_outbox WHERE thread_id = ? AND effect_type = 'provider-turn.start' AND json_extract(payload_json, '$.runId') = ?`,
      `SELECT COUNT(*) AS count FROM plugin_context_deliveries WHERE thread_id = ? AND json_extract(request_json, '$.runId') = ?`,
    ])
      NodeAssert.equal(
        count(query, queued.threadId, queued.id),
        0,
        "The queued work never crosses provider admission.",
      );
    const accepted = { parent: acceptedTurn(parent), child: acceptedTurn(initial) };
    const recovered = [parent, initial].map((run) => {
      const history = runHistory(run);
      const cancelled = history.filter(
        (event) => event.status === "cancelled" && event.previous_status !== "cancelled",
      );
      if (input.phase === "available") {
        NodeAssert.equal(cancelled.length, 0);
        return undefined;
      }
      const event = one(cancelled, "Recovery terminalizes the accepted run exactly once.");
      NodeAssert.ok(typeof event.sequence === "number");
      for (const later of history) {
        NodeAssert.ok(typeof later.sequence === "number");
        if (later.sequence >= event.sequence) NodeAssert.equal(later.status, "cancelled");
      }
      NodeAssert.ok(typeof event.command_id === "string");
      NodeAssert.ok(
        event.command_id.startsWith(`command:runtime-reconcile:shutdown:${run.threadId}:`) ||
          event.command_id.startsWith(`command:runtime-reconcile:startup:${run.threadId}:`),
        "Initial accepted-turn cancellation belongs to recovery, not the later Stop.",
      );
      return event;
    });

    const stopEffects = database
      .prepare(`SELECT effect_id, command_id, status, attempt_count, payload_json
        FROM orchestration_v2_effect_outbox WHERE thread_id = ? AND effect_type = 'delegated-tasks.stop'`)
      .all(input.stop.threadId);
    let stop;
    if (!stopped) {
      NodeAssert.equal(stopEffects.length, 0);
      NodeAssert.equal(runHistory(queued).filter((event) => event.status !== "queued").length, 0);
    } else {
      const effect = one(stopEffects, "Exactly one host Stop captures the owned queue.");
      NodeAssert.ok(typeof effect.command_id === "string");
      if (input.stop.stopCommandId !== undefined)
        NodeAssert.equal(effect.command_id, input.stop.stopCommandId);
      NodeAssert.equal(effect.effect_id, `effect:${effect.command_id}:delegated-tasks.stop`);
      NodeAssert.ok(effect.status === "running" || effect.status === "succeeded");
      NodeAssert.ok(typeof effect.attempt_count === "number" && effect.attempt_count >= 1);
      const receipt = commandReceipt(input.stop.threadId, effect.command_id, "thread.stop");
      const captured = decodeStop(effect.payload_json).scope;
      NodeAssert.deepEqual(
        captured.taskIds,
        [],
        "Owned work grants no ordinary thread-wide task control.",
      );
      const target = one(captured.policyWork, "Stop captures the exact unstarted owned execution.");
      NodeAssert.deepEqual(target, {
        parentThreadId: input.stop.threadId,
        childThreadId: input.stop.childThreadId,
        runId: queued.id,
        messageId: queued.userMessageId,
        policyWork: queued.policyWork,
        attemptId: queued.activeAttemptId,
        providerTurnId: null,
      });
      const capturedChild = one(
        captured.threads.filter((entry) => entry.threadId === queued.threadId),
        "Captured child epoch.",
      );
      NodeAssert.equal(capturedChild.lastRunOrdinal, queued.ordinal);
      NodeAssert.deepEqual(capturedChild.runs, [
        { runId: queued.id, attemptId: queued.activeAttemptId },
      ]);
      const cancellation = one(
        runHistory(queued).filter(
          (event) => event.status === "cancelled" && event.previous_status !== "cancelled",
        ),
        "The queued execution is cancelled once.",
      );
      NodeAssert.equal(cancellation.command_id, `${effect.command_id}:policy-stop:${queued.id}`);
      NodeAssert.ok(
        typeof cancellation.sequence === "number" && cancellation.sequence > receipt.sequence,
      );
      for (const event of runHistory(queued)) {
        NodeAssert.ok(typeof event.sequence === "number");
        NodeAssert.equal(
          event.status,
          event.sequence < cancellation.sequence ? "queued" : "cancelled",
        );
      }
      for (const event of recovered)
        NodeAssert.ok(
          event !== undefined &&
            typeof event.sequence === "number" &&
            event.sequence < receipt.sequence,
        );
      const fence = database
        .prepare(
          `SELECT stopped_run_ordinal FROM plugin_thread_policy_stop_fences WHERE thread_id = ?`,
        )
        .get(parent.threadId);
      NodeAssert.ok(
        typeof fence?.stopped_run_ordinal === "number" &&
          fence.stopped_run_ordinal >= parent.ordinal,
      );
      stop = { receipt, effect, captured, cancellation, fence };
    }

    const proposals = {
      stop: approval(input.stop, stopped ? "cancelled" : "pending", stop?.receipt.commandId),
      decline: approval(input.decline, stopped ? "declined" : "pending"),
      restore: approval(input.restore, input.phase === "restored" ? "approved" : "pending"),
    };
    inertSource(input.decline.threadId);
    let restored;
    if (input.phase !== "restored") inertSource(input.restore.threadId);
    else {
      NodeAssert.ok(input.restore.childThreadId !== undefined);
      const task = one(
        children(input.restore.threadId),
        "Restoration approves exactly one owned child.",
      );
      NodeAssert.equal(task.child_thread_id, input.restore.childThreadId);
      NodeAssert.deepEqual(decodeOwner(task.owner), expectedOwner(input.restore.proposal.binding));
      const child = thread(input.restore.childThreadId);
      NodeAssert.deepEqual(child.binding, BUILTIN_CHAT_POLICY_BINDING);
      NodeAssert.equal(child.parentThreadId, input.restore.threadId);
      const run = one(
        runs(input.restore.childThreadId),
        "The restored proposal starts one child execution.",
      );
      NodeAssert.equal(run.status, "completed");
      NodeAssert.ok(run.policyWork);
      NodeAssert.equal(run.delegatedTaskId, task.subagent_id);
      NodeAssert.deepEqual(run.policyWork, {
        parentThreadId: input.restore.threadId,
        parentRunId: task.run_id,
        taskId: task.subagent_id,
        owner: expectedOwner(input.restore.proposal.binding),
        key: "initial",
        commandId: input.restore.proposal.sourceCommandId,
        queuedOrdinal: run.ordinal,
        origin: "create",
      });
      const source = one(
        runs(input.restore.threadId).filter((entry) => entry.id === task.run_id),
        "Restored proposal's source run.",
      );
      NodeAssert.equal(source.status, "completed");
      userMessage(source, "test-approval");
      userMessage(run, "Review the parent request: test-approval");
      restored = {
        task,
        source,
        childRun: run,
        sourceDelivery: acceptedTurn(source),
        childDelivery: acceptedTurn(run),
      };
    }
    return {
      phase: input.phase,
      scope: { environmentId: input.environmentId, projectId: input.projectId },
      parent,
      task,
      childRuns,
      queuedAttempt,
      accepted,
      runHistories: [parent, initial, queued].map((run) => ({
        runId: run.id,
        events: runHistory(run),
      })),
      recovered,
      stop,
      proposals,
      restored,
      fixtureNativeSessionResumeClaimed: false,
    };
  } finally {
    database.close();
  }
}
