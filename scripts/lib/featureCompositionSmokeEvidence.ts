// The packaged Playwright smoke reads one synchronous, read-only SQLite snapshot.
import * as NodeAssert from "node:assert/strict";
import * as NodeSqlite from "node:sqlite";

import {
  BUILTIN_CHAT_POLICY_BINDING,
  OrchestrationV2AppThreadJson,
  OrchestrationV2ConversationMessageJson,
  PluginOperationScope,
  ThreadPolicyApproval,
  ThreadPolicyApprovalRespondRequest,
  ThreadPolicyApprovalRespondResult,
  ThreadPolicyBinding,
} from "@t3tools/contracts";
import { FeatureContextItem, FeatureContextRequest } from "@t3tools/plugin-api/feature-context";
import { FeatureThreadContinuationObservation } from "@t3tools/plugin-api/feature-thread-policy";
import { contextNotesIdentity } from "@t3tools/plugin-thread-context/context-notes-metadata";
import { contextPolicyIdentity } from "@t3tools/plugin-thread-context/context-policy-metadata";
import {
  threadContinuationDomain,
  threadContinuationIdentity,
} from "@t3tools/plugin-thread-context/thread-continuation-metadata";
import { threadRoutingIdentity } from "@t3tools/plugin-thread-context/thread-routing-metadata";
import {
  formatMessageWithProvenance,
  liveMessagePurpose,
  messageProvenance,
} from "@t3tools/provider-core/server/messageProvenance";
import {
  FIXTURE_PROVIDER_EVIDENCE_PREFIX,
  FixtureProviderEvidence,
} from "@t3tools/provider-fixture/conformance-evidence";
import * as Schema from "effect/Schema";

export interface FeatureCompositionSmokeEvidenceInput {
  readonly environmentId: string;
  readonly projectId: string;
  readonly ordinary: {
    readonly threadId: string;
    readonly runId: string;
    readonly startMessageId: string;
    readonly steerMessageId: string;
    readonly stopRunId: string;
    readonly stopMessageId: string;
  };
  readonly continuation: {
    readonly threadId: string;
    readonly originRunId: string;
    readonly followupRunId: string;
    readonly originMessageId: string;
  };
  readonly routing?: {
    readonly threadId: string;
    readonly runId: string;
    readonly messageId: string;
    readonly childThreadId: string;
    readonly completionRunId: string;
    readonly completionMessageId: string;
  };
}

const decodeThread = Schema.decodeUnknownSync(Schema.fromJsonString(OrchestrationV2AppThreadJson));
const decodeMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);
const decodeEvidence = Schema.decodeUnknownSync(FixtureProviderEvidence);
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(FeatureContextRequest));
const decodePlan = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        pluginId: Schema.String,
        releaseId: Schema.String,
        generation: Schema.String,
        contributorId: Schema.String,
        contributorVersion: Schema.Int,
        items: Schema.Array(FeatureContextItem),
      }),
    ),
  ),
);
const decodeApproval = Schema.decodeUnknownSync(Schema.fromJsonString(ThreadPolicyApproval));
const decodeApprovalRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(ThreadPolicyApprovalRespondRequest),
);
const decodeApprovalResult = Schema.decodeUnknownSync(
  Schema.fromJsonString(ThreadPolicyApprovalRespondResult),
);
const decodeObservation = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      scope: PluginOperationScope,
      binding: ThreadPolicyBinding,
      commandId: Schema.String,
      runOrdinal: Schema.Int,
      observation: FeatureThreadContinuationObservation,
    }),
  ),
);
const one = <Value>(values: ReadonlyArray<Value>, label: string): Value => {
  NodeAssert.equal(values.length, 1, label);
  const value = values[0];
  NodeAssert.ok(value !== undefined, label);
  return value;
};

export function readFeatureCompositionSmokeEvidence(
  filename: string,
  input: FeatureCompositionSmokeEvidenceInput,
) {
  const database = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
  try {
    database.exec("BEGIN");
    const scope = (threadId: string) => ({
      environmentId: input.environmentId,
      projectId: input.projectId,
      threadId,
    });
    const readThread = (threadId: string) => {
      const row = database
        .prepare(`SELECT project_id, payload_json
          FROM orchestration_v2_projection_threads WHERE thread_id = ? AND deleted_at IS NULL`)
        .get(threadId);
      NodeAssert.ok(row, `Thread ${threadId} must remain readable.`);
      NodeAssert.equal(row.project_id, input.projectId);
      return decodeThread(row.payload_json);
    };
    const binding = (threadId: string) => {
      const { policyBinding } = readThread(threadId);
      NodeAssert.ok(policyBinding);
      return policyBinding;
    };
    const runs = (threadId: string) =>
      database
        .prepare(`SELECT run_id, thread_id, ordinal, status,
          json_extract(payload_json, '$.userMessageId') AS message_id,
          json_extract(payload_json, '$.providerInstanceId') AS instance_id,
          json_extract(payload_json, '$.providerThreadId') AS provider_thread_id,
          json_extract(payload_json, '$.activeAttemptId') AS attempt_id,
          json_extract(payload_json, '$.policyWork') AS policy_work
          FROM orchestration_v2_projection_runs WHERE thread_id = ? ORDER BY ordinal`)
        .all(threadId);
    const message = (threadId: string, messageId: string, expected?: string) => {
      const row = database
        .prepare(`SELECT message_id, run_id, role, payload_json, json_extract(payload_json, '$.text') AS text,
          json_extract(payload_json, '$.createdBy') AS created_by,
          json_extract(payload_json, '$.creationSource') AS creation_source
          FROM orchestration_v2_projection_messages WHERE thread_id = ? AND message_id = ?`)
        .get(threadId, messageId);
      NodeAssert.ok(row);
      NodeAssert.equal(row.role, "user");
      NodeAssert.ok(typeof row.text === "string");
      if (expected !== undefined) NodeAssert.equal(row.text, expected);
      return row;
    };
    const effects = (threadId: string) =>
      database
        .prepare(`SELECT effect_id, command_id, thread_id, effect_type, status, attempt_count,
          json_extract(payload_json, '$.runId') AS run_id,
          json_extract(payload_json, '$.messageId') AS message_id,
          json_extract(payload_json, '$.providerTurnId') AS provider_turn_id
          FROM orchestration_v2_effect_outbox
          WHERE thread_id = ? AND effect_type IN
            ('provider-turn.start', 'provider-turn.steer', 'provider-turn.interrupt')
          ORDER BY effect_id`)
        .all(threadId);
    const delivery = (
      threadId: string,
      runId: string,
      messageId: string,
      phase: "start" | "steer",
      hasNote: boolean,
    ) => {
      const row = one(
        database
          .prepare(`SELECT delivery_id, request_key, plan_digest, status, request_json, plan_json
            FROM plugin_context_deliveries WHERE environment_id = ? AND project_id = ?
              AND thread_id = ? AND json_extract(request_json, '$.runId') = ?
              AND json_extract(request_json, '$.messageId') = ?
              AND json_extract(request_json, '$.phase') = ?`)
          .all(input.environmentId, input.projectId, threadId, runId, messageId, phase),
        "Each provider input must have one context delivery attempt.",
      );
      NodeAssert.equal(row.status, "accepted");
      const request = decodeRequest(row.request_json);
      const plan = decodePlan(row.plan_json);
      NodeAssert.deepEqual(request.scope, scope(threadId));
      const run = one(
        runs(threadId).filter((entry) => entry.run_id === runId),
        "The run exists.",
      );
      NodeAssert.equal(request.attemptId, run.attempt_id);
      NodeAssert.equal(request.providerThreadId, run.provider_thread_id);
      const sourceMessage = message(threadId, messageId);
      NodeAssert.equal(sourceMessage.run_id, runId);
      const original = decodeMessage(sourceMessage.payload_json);
      const rendered = formatMessageWithProvenance(
        original.text,
        messageProvenance(original),
        liveMessagePurpose(original, readThread(threadId)),
      );
      NodeAssert.equal(request.text, rendered);
      NodeAssert.deepEqual(
        plan.map((entry) => [
          entry.pluginId,
          entry.releaseId,
          entry.contributorId,
          entry.contributorVersion,
        ]),
        [
          [contextPolicyIdentity.pluginId, contextPolicyIdentity.releaseId, "policy", 1],
          [contextNotesIdentity.pluginId, contextNotesIdentity.releaseId, "notes", 1],
        ],
      );
      const policy = plan[0]!;
      const notes = plan[1]!;
      NodeAssert.deepEqual(policy.items, [
        {
          localId: "policy",
          sourceId: "project-policy",
          sourceRevision: "0",
          text: "Project policy: Keep repository changes confined to the active project.",
        },
      ]);
      NodeAssert.deepEqual(
        notes.items,
        hasNote
          ? [
              {
                localId: "note",
                sourceId: "project-note",
                sourceRevision: "0",
                text: "Project note: Prefer small changes that keep existing behavior.",
              },
            ]
          : [],
      );

      const replies = database
        .prepare(`SELECT turn_item_id, provider_thread_id, provider_turn_id,
          json_extract(payload_json, '$.text') AS text
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ? AND run_id = ? AND type = 'assistant_message'
            AND json_extract(payload_json, '$.streaming') = 0`)
        .all(threadId, runId)
        .flatMap((reply) => {
          if (
            typeof reply.text !== "string" ||
            !reply.text.startsWith(FIXTURE_PROVIDER_EVIDENCE_PREFIX)
          )
            return [];
          const evidence = decodeEvidence(
            reply.text.slice(FIXTURE_PROVIDER_EVIDENCE_PREFIX.length),
          );
          return evidence.messageId === messageId && evidence.phase === phase
            ? [{ reply, evidence }]
            : [];
        });
      const { reply, evidence } = one(
        replies,
        "One fixture reply must acknowledge this exact input.",
      );
      NodeAssert.equal(evidence.threadId, threadId);
      NodeAssert.equal(evidence.runId, runId);
      NodeAssert.equal(evidence.instanceId, run.instance_id);
      NodeAssert.equal(evidence.providerTurnId, reply.provider_turn_id);
      NodeAssert.equal(reply.provider_thread_id, request.providerThreadId);
      const target = database
        .prepare(`SELECT turn.run_attempt_id, turn.status AS turn_status, thread.provider_session_id,
        json_extract(thread.payload_json, '$.nativeThreadRef.nativeId') AS native_thread_id
        FROM orchestration_v2_projection_provider_turns AS turn
        JOIN orchestration_v2_projection_provider_threads AS thread USING (provider_thread_id)
        WHERE turn.provider_turn_id = ? AND turn.thread_id = ?`)
        .get(evidence.providerTurnId, threadId);
      NodeAssert.ok(target);
      NodeAssert.equal(target.run_attempt_id, request.attemptId);
      NodeAssert.equal(target.provider_session_id, evidence.sessionId);
      NodeAssert.equal(target.native_thread_id, request.nativeThreadId);
      const context = [
        "[Plugin context: t3/context-policy-fixture/policy/policy]\nProject policy: Keep repository changes confined to the active project.",
        ...(hasNote
          ? [
              "[Plugin context: t3/context-notes-fixture/notes/note]\nProject note: Prefer small changes that keep existing behavior.",
            ]
          : []),
      ].join("\n\n");
      const userMessage = `\n\nCurrent message:\n${rendered}`;
      const deliveryLabel = `${phase} delivery for ${threadId}, message ${messageId}`;
      NodeAssert.ok(
        evidence.messageText.endsWith(`${context}${userMessage}`),
        `Expected plugin context and original input in ${deliveryLabel}.`,
      );
      // A continuation can quote a fixture reply that echoes its earlier prompt.
      const injectedContext = evidence.messageText.slice(0, -userMessage.length);
      NodeAssert.equal(
        injectedContext.split("[Plugin context: t3/context-policy-fixture/").length - 1,
        1,
        `Expected one required policy context in ${deliveryLabel}.`,
      );
      NodeAssert.equal(
        injectedContext.split("[Plugin context: t3/context-notes-fixture/").length - 1,
        hasNote ? 1 : 0,
        `Unexpected notes context count in ${deliveryLabel}.`,
      );

      const effect = one(
        effects(threadId).filter((entry) =>
          phase === "start"
            ? entry.effect_type === "provider-turn.start" && entry.run_id === runId
            : entry.effect_type === "provider-turn.steer" && entry.message_id === messageId,
        ),
        "One dispatch effect owns the accepted input.",
      );
      NodeAssert.equal(effect.attempt_count, 1);
      // Lifecycle events and effect completion are separate commits; the reply proves delivery.
      NodeAssert.ok(
        effect.status === "succeeded" ||
          effect.status === "running" ||
          effect.status === "cancelled",
      );
      return {
        deliveryId: row.delivery_id,
        requestKey: row.request_key,
        planDigest: row.plan_digest,
        status: row.status,
        request,
        plan,
        evidence,
        providerTurnStatus: target.turn_status,
        turnItemId: reply.turn_item_id,
        effect,
      };
    };
    const approvals = (threadId: string) =>
      database
        .prepare(`SELECT proposal_id, source_command_id,
      digest, status, resolved_at, result_sequence, record_json,
      json_extract(record_json, '$.payload.continuation.request.observation.observationId') AS observation_id
      FROM plugin_thread_policy_approvals WHERE environment_id = ? AND project_id = ? AND thread_id = ?
      ORDER BY requested_at, proposal_id`)
        .all(input.environmentId, input.projectId, threadId);
    const approvalResponse = (
      threadId: string,
      proposalId: NodeSqlite.SQLOutputValue,
      expected: "approved" | "declined",
    ) => {
      const approval = one(
        approvals(threadId).filter((entry) => entry.proposal_id === proposalId),
        "The proposal is durable.",
      );
      NodeAssert.equal(approval.status, expected);
      NodeAssert.ok(typeof approval.resolved_at === "string");
      const captured = decodeApproval(approval.record_json);
      NodeAssert.deepEqual(captured.scope, scope(threadId));
      NodeAssert.deepEqual(captured.binding, binding(threadId));
      const receipt = one(
        database
          .prepare(`SELECT command_id, principal, request_json, result_json
        FROM plugin_thread_policy_approval_receipts WHERE thread_id = ?
          AND json_extract(request_json, '$.proposalId') = ?`)
          .all(threadId, proposalId),
        "One response receipt resolves the proposal.",
      );
      const request = decodeApprovalRequest(receipt.request_json);
      const result = decodeApprovalResult(receipt.result_json);
      NodeAssert.deepEqual(request.scope, scope(threadId));
      NodeAssert.equal(request.commandId, receipt.command_id);
      NodeAssert.equal(request.digest, approval.digest);
      NodeAssert.equal(request.decision, expected === "approved" ? "approve" : "decline");
      NodeAssert.equal(result.commandId, request.commandId);
      NodeAssert.equal(result.approval.id, proposalId);
      NodeAssert.equal(result.approval.status, expected);
      NodeAssert.equal(result.approval.digest, request.digest);
      NodeAssert.deepEqual(result.approval.scope, request.scope);
      NodeAssert.equal(result.sequence, approval.result_sequence);
      NodeAssert.equal(result.approval.resultSequence, result.sequence);
      const command = database
        .prepare(`SELECT aggregate_id, command_type, status, result_sequence
        FROM orchestration_command_receipts WHERE command_id = ?`)
        .get(request.commandId);
      NodeAssert.ok(command);
      NodeAssert.equal(command.aggregate_id, threadId);
      NodeAssert.equal(command.command_type, "thread.policy.approval.respond");
      NodeAssert.equal(command.status, "accepted");
      NodeAssert.equal(command.result_sequence, result.sequence);
      return {
        proposalId,
        sourceCommandId: approval.source_command_id,
        status: approval.status,
        observationId: approval.observation_id,
        principal: receipt.principal,
        request,
        result,
      };
    };

    const ordinaryRuns = runs(input.ordinary.threadId);
    NodeAssert.equal(ordinaryRuns.length, 2);
    NodeAssert.deepEqual(binding(input.ordinary.threadId), BUILTIN_CHAT_POLICY_BINDING);
    const completed = one(
      ordinaryRuns.filter((run) => run.run_id === input.ordinary.runId),
      "The steered run is retained.",
    );
    NodeAssert.equal(completed.status, "completed");
    const stopped = one(
      ordinaryRuns.filter((run) => run.run_id === input.ordinary.stopRunId),
      "The stopped run is retained.",
    );
    NodeAssert.ok(stopped.status === "interrupted" || stopped.status === "cancelled");
    message(input.ordinary.threadId, input.ordinary.startMessageId, "[fixture:hold]");
    message(input.ordinary.threadId, input.ordinary.steerMessageId, "[fixture:complete]");
    message(input.ordinary.threadId, input.ordinary.stopMessageId, "[fixture:hold]");
    const ordinary = {
      runs: ordinaryRuns,
      start: delivery(
        input.ordinary.threadId,
        input.ordinary.runId,
        input.ordinary.startMessageId,
        "start",
        true,
      ),
      steer: delivery(
        input.ordinary.threadId,
        input.ordinary.runId,
        input.ordinary.steerMessageId,
        "steer",
        false,
      ),
      stopped: delivery(
        input.ordinary.threadId,
        input.ordinary.stopRunId,
        input.ordinary.stopMessageId,
        "start",
        false,
      ),
    };
    NodeAssert.equal(
      ordinary.start.evidence.providerTurnId,
      ordinary.steer.evidence.providerTurnId,
    );
    NodeAssert.notEqual(ordinary.start.planDigest, ordinary.steer.planDigest);
    const interrupt = one(
      effects(input.ordinary.threadId).filter(
        (effect) =>
          effect.effect_type === "provider-turn.interrupt" &&
          effect.provider_turn_id === ordinary.stopped.evidence.providerTurnId,
      ),
      "Stop targets the exact held provider turn.",
    );
    NodeAssert.equal(interrupt.attempt_count, 1);
    NodeAssert.equal(ordinary.start.providerTurnStatus, "completed");
    NodeAssert.equal(ordinary.steer.providerTurnStatus, "completed");
    NodeAssert.equal(ordinary.stopped.providerTurnStatus, "interrupted");
    NodeAssert.equal(approvals(input.ordinary.threadId).length, 0);
    NodeAssert.equal(
      database
        .prepare(`SELECT COUNT(*) AS count FROM plugin_thread_policy_observations
      WHERE thread_id = ?`)
        .get(input.ordinary.threadId)?.count,
      0,
    );
    const noteRemoval = one(
      database
        .prepare(`SELECT command_id,
      json_extract(receipt_json, '$.scope.environmentId') AS environment_id,
      json_extract(receipt_json, '$.scope.projectId') AS project_id,
      json_extract(receipt_json, '$.revision') AS revision,
      json_extract(receipt_json, '$.value.present') AS present
      FROM plugin_domain_commands WHERE plugin_id = ? AND domain_id = 'notes'
        AND json_extract(receipt_json, '$.scope.threadId') = ?
        AND json_extract(receipt_json, '$.commandName') = 'write-note'`)
        .all(contextNotesIdentity.pluginId, input.ordinary.threadId),
      "One public command removes the note.",
    );
    NodeAssert.equal(noteRemoval.environment_id, input.environmentId);
    NodeAssert.equal(noteRemoval.project_id, input.projectId);
    NodeAssert.equal(noteRemoval.revision, 1);
    NodeAssert.equal(noteRemoval.present, 0);

    const continuationRuns = runs(input.continuation.threadId);
    NodeAssert.deepEqual(
      continuationRuns.map((run) => run.run_id),
      [input.continuation.originRunId, input.continuation.followupRunId],
    );
    for (const run of continuationRuns) NodeAssert.equal(run.status, "completed");
    NodeAssert.equal(
      binding(input.continuation.threadId).kind.pluginId,
      threadContinuationIdentity.pluginId,
    );
    message(input.continuation.threadId, input.continuation.originMessageId, "[fixture:complete]");
    const observationRows = database
      .prepare(`SELECT observation_id, thread_id, binding_revision,
      run_id, run_ordinal, source_event_id, source_sequence, command_id, status, attempt_count,
      followup_run_id, payload_json, json_extract(receipt_json, '$.outcome') AS outcome,
      json_extract(receipt_json, '$.proposalId') AS proposal_id,
      json_extract(receipt_json, '$.followupRunId') AS receipt_followup_run_id
      FROM plugin_thread_policy_observations WHERE thread_id = ? ORDER BY run_ordinal`)
      .all(input.continuation.threadId);
    NodeAssert.equal(observationRows.length, 2);
    for (const [depth, row] of observationRows.entries()) {
      const payload = decodeObservation(row.payload_json);
      NodeAssert.equal(row.status, "processed");
      NodeAssert.equal(row.attempt_count, 1);
      NodeAssert.equal(row.run_id, continuationRuns[depth]?.run_id);
      NodeAssert.deepEqual(payload.scope, scope(input.continuation.threadId));
      NodeAssert.deepEqual(payload.binding, binding(input.continuation.threadId));
      NodeAssert.equal(payload.observation.runId, row.run_id);
      NodeAssert.equal(payload.observation.attemptId, continuationRuns[depth]?.attempt_id);
      NodeAssert.equal(payload.observation.lineage.originRunId, input.continuation.originRunId);
      NodeAssert.equal(payload.observation.lineage.depth, depth);
      NodeAssert.ok(typeof row.source_event_id === "string");
      const terminal = database
        .prepare(`SELECT sequence, stream_id, event_type,
        json_extract(payload_json, '$.id') AS run_id, json_extract(payload_json, '$.status') AS status
        FROM orchestration_events WHERE event_id = ?`)
        .get(row.source_event_id);
      NodeAssert.ok(terminal);
      NodeAssert.equal(terminal.sequence, row.source_sequence);
      NodeAssert.equal(terminal.stream_id, input.continuation.threadId);
      NodeAssert.equal(terminal.event_type, "run.updated");
      NodeAssert.equal(terminal.run_id, row.run_id);
      NodeAssert.equal(terminal.status, "completed");
    }
    const firstObservation = observationRows[0]!;
    const lastObservation = observationRows[1]!;
    NodeAssert.equal(firstObservation.outcome, "continue");
    NodeAssert.equal(firstObservation.followup_run_id, input.continuation.followupRunId);
    NodeAssert.equal(firstObservation.receipt_followup_run_id, input.continuation.followupRunId);
    NodeAssert.equal(lastObservation.outcome, "approval");
    NodeAssert.equal(lastObservation.followup_run_id, null);
    const continuationApprovals = approvals(input.continuation.threadId);
    NodeAssert.equal(continuationApprovals.length, 2);
    const originApproval = one(
      continuationApprovals.filter(
        (approval) => approval.observation_id === firstObservation.observation_id,
      ),
      "The origin observation has one proposal.",
    );
    NodeAssert.equal(originApproval.source_command_id, firstObservation.command_id);
    NodeAssert.ok(typeof originApproval.proposal_id === "string");
    NodeAssert.ok(typeof lastObservation.proposal_id === "string");
    const followedUp = approvalResponse(
      input.continuation.threadId,
      originApproval.proposal_id,
      "approved",
    );
    const declined = approvalResponse(
      input.continuation.threadId,
      lastObservation.proposal_id,
      "declined",
    );
    NodeAssert.equal(declined.observationId, lastObservation.observation_id);
    NodeAssert.equal(declined.sourceCommandId, lastObservation.command_id);
    const aggregate = database
      .prepare(`SELECT revision, json_extract(snapshot_json, '$.state.routed') AS routed,
      json_extract(snapshot_json, '$.state.continued') AS continued,
      json_extract(snapshot_json, '$.state.completed') AS completed
      FROM plugin_domain_aggregates WHERE plugin_id = ? AND domain_id = ? AND thread_id = ?`)
      .get(
        threadContinuationIdentity.pluginId,
        threadContinuationDomain.localId,
        input.continuation.threadId,
      );
    NodeAssert.deepEqual({ ...aggregate }, { revision: 2, routed: 1, continued: 1, completed: 0 });
    const followupMessageId = continuationRuns[1]!.message_id;
    NodeAssert.ok(typeof followupMessageId === "string");
    const observed = decodeObservation(firstObservation.payload_json).observation;
    message(
      input.continuation.threadId,
      followupMessageId,
      `Review the previous result and complete the next step: ${observed.resultText.slice(0, 16_000)}`.trim(),
    );
    const continuation = {
      runs: continuationRuns,
      observations: observationRows,
      aggregate,
      followedUp,
      declined,
      origin: delivery(
        input.continuation.threadId,
        input.continuation.originRunId,
        input.continuation.originMessageId,
        "start",
        true,
      ),
      followup: delivery(
        input.continuation.threadId,
        input.continuation.followupRunId,
        followupMessageId,
        "start",
        true,
      ),
    };

    const routing =
      input.routing === undefined
        ? undefined
        : (() => {
            const selected = input.routing!;
            NodeAssert.equal(
              binding(selected.threadId).kind.pluginId,
              threadRoutingIdentity.pluginId,
            );
            message(selected.threadId, selected.messageId, "test-approval");
            const proposal = one(approvals(selected.threadId), "Routing captures one proposal.");
            NodeAssert.ok(typeof proposal.proposal_id === "string");
            const approved = approvalResponse(selected.threadId, proposal.proposal_id, "approved");
            const children = database
              .prepare(`SELECT subagent_id, run_id, child_thread_id,
        json_extract(payload_json, '$.policyOwnership.pluginId') AS plugin_id,
        json_extract(payload_json, '$.policyOwnership.bindingRevision') AS binding_revision,
        json_extract(payload_json, '$.policyOwnership.key') AS work_key,
        json_extract(payload_json, '$.completionDelivery.state') AS completion_state
        FROM orchestration_v2_projection_subagents WHERE thread_id = ? AND child_thread_id IS NOT NULL`)
              .all(selected.threadId);
            const child = one(children, "Approving routing creates exactly one owned child.");
            NodeAssert.equal(child.child_thread_id, selected.childThreadId);
            NodeAssert.equal(child.run_id, selected.runId);
            NodeAssert.equal(child.plugin_id, threadRoutingIdentity.pluginId);
            NodeAssert.equal(child.binding_revision, binding(selected.threadId).revision);
            NodeAssert.equal(child.work_key, "review");
            NodeAssert.equal(child.completion_state, "delivered");
            const parentRuns = runs(selected.threadId);
            NodeAssert.deepEqual(
              parentRuns.map((run) => run.run_id),
              [selected.runId, selected.completionRunId],
            );
            for (const run of parentRuns) NodeAssert.equal(run.status, "completed");
            const completionMessage = message(selected.threadId, selected.completionMessageId);
            NodeAssert.equal(completionMessage.run_id, selected.completionRunId);
            NodeAssert.equal(completionMessage.created_by, "agent");
            NodeAssert.equal(completionMessage.creation_source, "server");
            NodeAssert.deepEqual(binding(selected.childThreadId), BUILTIN_CHAT_POLICY_BINDING);
            const childRun = one(
              runs(selected.childThreadId),
              "The owned child starts one execution.",
            );
            NodeAssert.equal(childRun.status, "completed");
            NodeAssert.ok(
              typeof childRun.run_id === "string" && typeof childRun.message_id === "string",
            );
            const owned = database
              .prepare(`SELECT json_extract(payload_json, '$.policyWork.parentThreadId') AS parent_thread_id,
        json_extract(payload_json, '$.policyWork.parentRunId') AS parent_run_id,
        json_extract(payload_json, '$.policyWork.taskId') AS task_id,
        json_extract(payload_json, '$.policyWork.key') AS execution_key,
        json_extract(payload_json, '$.policyWork.origin') AS origin,
        json_extract(payload_json, '$.policyWork.commandId') AS source_command_id
        FROM orchestration_v2_projection_runs WHERE run_id = ?`)
              .get(childRun.run_id);
            NodeAssert.deepEqual(
              { ...owned },
              {
                parent_thread_id: selected.threadId,
                parent_run_id: selected.runId,
                task_id: child.subagent_id,
                execution_key: "initial",
                origin: "create",
                source_command_id: proposal.source_command_id,
              },
            );
            return {
              approved,
              child,
              childRun,
              owned,
              completionMessage,
              completion: delivery(
                selected.threadId,
                selected.completionRunId,
                selected.completionMessageId,
                "start",
                true,
              ),
              source: delivery(
                selected.threadId,
                selected.runId,
                selected.messageId,
                "start",
                true,
              ),
              childDelivery: delivery(
                selected.childThreadId,
                childRun.run_id,
                childRun.message_id,
                "start",
                true,
              ),
            };
          })();
    return {
      scope: { environmentId: input.environmentId, projectId: input.projectId },
      ordinary,
      interrupt,
      noteRemoval,
      continuation,
      routing,
    };
  } finally {
    database.close();
  }
}
