// @effect-diagnostics nodeBuiltinImport:off -- The packaged proof takes a synchronous, read-only SQLite snapshot.
import * as NodeAssert from "node:assert/strict";
import * as NodeSqlite from "node:sqlite";

import { BUILTIN_CHAT_POLICY_BINDING, ThreadPolicyBinding } from "@t3tools/contracts";
import { FeatureContextItem, FeatureContextRequest } from "@t3tools/plugin-api/feature-context";
import { contextNotesIdentity } from "@t3tools/plugin-thread-context/context-notes-metadata";
import { contextPolicyIdentity } from "@t3tools/plugin-thread-context/context-policy-metadata";
import type { ConformanceDeliveryFault } from "@t3tools/provider-fixture/conformance-faults";
import * as Schema from "effect/Schema";

const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(FeatureContextRequest));
const decodeBinding = Schema.decodeUnknownSync(Schema.fromJsonString(ThreadPolicyBinding));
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

const startEffects = (database: NodeSqlite.DatabaseSync, threadId: string) =>
  database
    .prepare(`SELECT effect_id, command_id, attempt_count, status, lease_owner, completed_at,
    json_extract(payload_json, '$.runId') AS run_id
    FROM orchestration_v2_effect_outbox WHERE thread_id = ? AND effect_type = 'provider-turn.start'`)
    .all(threadId);

export function readFeatureProviderDeliveryWorkState(filename: string, threadId: string) {
  const database = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
  try {
    return startEffects(database, threadId);
  } finally {
    database.close();
  }
}

export function readFeatureProviderDeliverySmokeEvidence(
  filename: string,
  input: {
    readonly environmentId: string;
    readonly projectId: string;
    readonly threadId: string;
    readonly commandId: string;
    readonly sequence: number;
    readonly rawText: string;
    readonly consumed: ConformanceDeliveryFault;
  },
) {
  const database = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
  try {
    database.exec("BEGIN");
    const thread = database
      .prepare(`SELECT project_id, json_extract(payload_json, '$.policyBinding') AS binding
        FROM orchestration_v2_projection_threads WHERE thread_id = ?`)
      .get(input.threadId);
    NodeAssert.ok(thread);
    NodeAssert.equal(thread.project_id, input.projectId);
    NodeAssert.deepStrictEqual(decodeBinding(thread.binding), BUILTIN_CHAT_POLICY_BINDING);
    const runs = database
      .prepare(`SELECT run_id, status, json_extract(payload_json, '$.userMessageId') AS message_id,
        json_extract(payload_json, '$.activeAttemptId') AS attempt_id,
        json_extract(payload_json, '$.providerThreadId') AS provider_thread_id,
        json_extract(payload_json, '$.providerInstanceId') AS instance_id
        FROM orchestration_v2_projection_runs WHERE thread_id = ? ORDER BY ordinal`)
      .all(input.threadId);
    NodeAssert.equal(runs.length, 1);
    const run = runs[0]!;
    NodeAssert.equal(run.status, "failed");
    NodeAssert.equal(run.run_id, input.consumed.runId);
    NodeAssert.equal(run.attempt_id, input.consumed.attemptId);
    NodeAssert.equal(run.message_id, input.consumed.messageId);
    NodeAssert.equal(run.provider_thread_id, input.consumed.providerThreadId);
    NodeAssert.equal(run.instance_id, input.consumed.instanceId);
    const messages = database
      .prepare(`SELECT message_id, run_id, role,
        json_extract(payload_json, '$.text') AS text,
        json_extract(payload_json, '$.createdBy') AS created_by,
        json_extract(payload_json, '$.creationSource') AS creation_source
        FROM orchestration_v2_projection_messages WHERE thread_id = ? ORDER BY message_id`)
      .all(input.threadId);
    NodeAssert.deepStrictEqual(
      messages.map((message) => ({ ...message })),
      [
        {
          message_id: input.consumed.messageId,
          run_id: input.consumed.runId,
          role: "user",
          text: input.rawText,
          created_by: "user",
          creation_source: "web",
        },
      ],
    );
    NodeAssert.equal(
      database
        .prepare(`SELECT COUNT(*) AS count FROM orchestration_v2_projection_provider_turns
        WHERE thread_id = ?`)
        .get(input.threadId)?.count,
      0,
    );
    const deliveries = database
      .prepare(`SELECT delivery_id, request_key, status, plan_digest, request_json, plan_json
        FROM plugin_context_deliveries WHERE environment_id = ? AND project_id = ?
          AND thread_id = ? ORDER BY delivery_id`)
      .all(input.environmentId, input.projectId, input.threadId);
    NodeAssert.equal(deliveries.length, 1);
    const delivery = deliveries[0]!;
    NodeAssert.equal(delivery.status, "uncertain");
    const request = decodeRequest(delivery.request_json);
    NodeAssert.deepStrictEqual(request.scope, {
      environmentId: input.environmentId,
      projectId: input.projectId,
      threadId: input.threadId,
    });
    NodeAssert.equal(request.phase, "start");
    NodeAssert.equal(request.runId, input.consumed.runId);
    NodeAssert.equal(request.attemptId, input.consumed.attemptId);
    NodeAssert.equal(request.messageId, input.consumed.messageId);
    NodeAssert.equal(request.providerThreadId, input.consumed.providerThreadId);
    NodeAssert.equal(
      database
        .prepare(`SELECT provider_session_id FROM orchestration_v2_projection_provider_threads
        WHERE thread_id = ? AND provider_thread_id = ?`)
        .get(input.threadId, request.providerThreadId)?.provider_session_id,
      input.consumed.sessionId,
    );
    NodeAssert.equal(request.text, input.rawText);
    const plan = decodePlan(delivery.plan_json);
    NodeAssert.deepStrictEqual(
      plan.map(({ pluginId, releaseId, contributorId, contributorVersion, items }) => ({
        pluginId,
        releaseId,
        contributorId,
        contributorVersion,
        items,
      })),
      [
        {
          pluginId: contextPolicyIdentity.pluginId,
          releaseId: contextPolicyIdentity.releaseId,
          contributorId: "policy",
          contributorVersion: 1,
          items: [
            {
              localId: "policy",
              sourceId: "project-policy",
              sourceRevision: "0",
              text: "Project policy: Keep repository changes confined to the active project.",
            },
          ],
        },
        {
          pluginId: contextNotesIdentity.pluginId,
          releaseId: contextNotesIdentity.releaseId,
          contributorId: "notes",
          contributorVersion: 1,
          items: [
            {
              localId: "note",
              sourceId: "project-note",
              sourceRevision: "0",
              text: "Project note: Prefer small changes that keep existing behavior.",
            },
          ],
        },
      ],
    );
    const context = [
      "[Plugin context: t3/context-policy-fixture/policy/policy]\nProject policy: Keep repository changes confined to the active project.",
      "[Plugin context: t3/context-notes-fixture/notes/note]\nProject note: Prefer small changes that keep existing behavior.",
    ].join("\n\n");
    NodeAssert.ok(
      input.consumed.messageText.endsWith(`${context}\n\nUser message:\n${input.rawText}`),
    );
    for (const marker of [
      "[Plugin context: t3/context-policy-fixture/",
      "[Plugin context: t3/context-notes-fixture/",
    ])
      NodeAssert.equal(input.consumed.messageText.split(marker).length - 1, 1);
    const commands = database
      .prepare(`SELECT command_id, aggregate_id, command_type, status, result_sequence
        FROM orchestration_command_receipts WHERE command_id = ?`)
      .all(input.commandId);
    NodeAssert.deepStrictEqual(
      commands.map((command) => ({ ...command })),
      [
        {
          command_id: input.commandId,
          aggregate_id: input.threadId,
          command_type: "message.dispatch",
          status: "accepted",
          result_sequence: input.sequence,
        },
      ],
    );
    const effects = startEffects(database, input.threadId);
    NodeAssert.equal(effects.length, 1);
    NodeAssert.equal(effects[0]?.command_id, input.commandId);
    NodeAssert.equal(effects[0]?.run_id, input.consumed.runId);
    NodeAssert.equal(effects[0]?.attempt_count, 1);
    NodeAssert.ok(["succeeded", "failed", "cancelled"].includes(String(effects[0]?.status)));
    NodeAssert.equal(effects[0]?.lease_owner, null);
    NodeAssert.equal(typeof effects[0]?.completed_at, "string");
    return { thread, runs, messages, deliveries, request, plan, commands, effects };
  } finally {
    database.close();
  }
}
