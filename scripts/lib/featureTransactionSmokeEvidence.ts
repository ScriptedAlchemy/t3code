// @effect-diagnostics nodeBuiltinImport:off
import * as NodeAssert from "node:assert/strict";
import * as NodeSqlite from "node:sqlite";

export function readFeatureTransactionSmokeEvidence(
  filename: string,
  pluginId: string,
  domainId: string,
) {
  const database = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
  try {
    database.exec("BEGIN");
    const aggregates = database
      .prepare(`
      SELECT thread_id, revision,
        json_extract(snapshot_json, '$.scope.environmentId') AS environment_id,
        json_extract(snapshot_json, '$.scope.projectId') AS project_id,
        json_extract(snapshot_json, '$.state.count') AS count,
        json_extract(snapshot_json, '$.state.completed') AS completed
      FROM plugin_domain_aggregates WHERE plugin_id = ? AND domain_id = ?
    `)
      .all(pluginId, domainId);
    NodeAssert.equal(aggregates.length, 1, "The fixture must commit one thread-scoped aggregate.");
    const aggregate = aggregates[0];
    NodeAssert.ok(aggregate);
    NodeAssert.equal(aggregate.count, 1);
    NodeAssert.equal(aggregate.completed, 1);
    NodeAssert.equal(aggregate.revision, 2);

    const receipts = database
      .prepare(`
      SELECT command_id,
        json_extract(receipt_json, '$.commandName') AS command_name,
        json_extract(receipt_json, '$.scope.threadId') AS thread_id,
        json_extract(receipt_json, '$.scope.environmentId') AS environment_id,
        json_extract(receipt_json, '$.scope.projectId') AS project_id,
        json_extract(receipt_json, '$.revision') AS revision,
        json_extract(receipt_json, '$.value.count') AS count,
        json_extract(receipt_json, '$.value.completed') AS completed
      FROM plugin_domain_commands WHERE plugin_id = ? AND domain_id = ?
      ORDER BY revision
    `)
      .all(pluginId, domainId);
    NodeAssert.equal(receipts.length, 2, "One UI command and one task result must have receipts.");
    const accepted = receipts.find((row) => row.command_name === "record");
    const completed = receipts.find((row) => row.command_name === "task.complete");
    NodeAssert.ok(accepted);
    NodeAssert.ok(completed);
    NodeAssert.equal(accepted.count, 1);
    NodeAssert.equal(accepted.revision, 1);
    NodeAssert.equal(completed.count, 1);
    NodeAssert.equal(completed.completed, 1);
    NodeAssert.equal(completed.revision, 2);
    for (const receipt of receipts) {
      NodeAssert.equal(receipt.thread_id, aggregate.thread_id);
      NodeAssert.equal(receipt.environment_id, aggregate.environment_id);
      NodeAssert.equal(receipt.project_id, aggregate.project_id);
    }

    const tasks = database
      .prepare(`
      SELECT effect_id, command_id, thread_id, status, attempt_count,
        json_extract(payload_json, '$.stateVersion') AS state_version,
        json_extract(payload_json, '$.task.key') AS task_key,
        json_extract(payload_json, '$.task.payload.count') AS count,
        json_extract(payload_json, '$.policy.recovery') AS recovery
      FROM orchestration_v2_effect_outbox
      WHERE effect_type = 'plugin.task'
        AND json_extract(payload_json, '$.pluginId') = ?
        AND json_extract(payload_json, '$.domainId') = ?
    `)
      .all(pluginId, domainId);
    NodeAssert.equal(tasks.length, 1);
    const task = tasks[0];
    NodeAssert.ok(task);
    NodeAssert.equal(task.status, "succeeded");
    NodeAssert.equal(task.attempt_count, 1);
    NodeAssert.equal(task.state_version, 1);
    NodeAssert.equal(task.task_key, "settle-1");
    NodeAssert.equal(task.count, 1);
    NodeAssert.equal(task.recovery, "replay-safe");
    NodeAssert.equal(task.command_id, accepted.command_id);
    NodeAssert.equal(task.thread_id, aggregate.thread_id);

    const events = database
      .prepare(`
      SELECT cursor, thread_id,
        json_extract(observation_json, '$.commandId') AS command_id,
        json_extract(observation_json, '$.event.payload.phase') AS phase,
        json_extract(observation_json, '$.event.payload.count') AS count,
        json_extract(observation_json, '$.event.payload.taskId') AS task_id
      FROM plugin_domain_events WHERE plugin_id = ? AND domain_id = ? ORDER BY cursor
    `)
      .all(pluginId, domainId);
    NodeAssert.equal(events.length, 2);
    NodeAssert.deepEqual(
      events.map((event) => event.phase),
      ["accepted", "completed"],
    );
    NodeAssert.equal(events[0]?.command_id, accepted.command_id);
    NodeAssert.equal(events[1]?.command_id, completed.command_id);
    NodeAssert.equal(events[1]?.task_id, task.effect_id);
    for (const event of events) {
      NodeAssert.equal(event.thread_id, aggregate.thread_id);
      NodeAssert.equal(event.count, 1);
    }

    const notices = database
      .prepare(`
      SELECT thread_id,
        json_extract(payload_json, '$.title') AS plugin_id,
        json_extract(payload_json, '$.message') AS message
      FROM orchestration_v2_projection_turn_items
      WHERE json_extract(payload_json, '$.type') = 'system_notice'
        AND json_extract(payload_json, '$.title') = ?
      ORDER BY json_extract(payload_json, '$.message')
    `)
      .all(pluginId);
    NodeAssert.equal(notices.length, 2, "Both host notices must retain the plugin attribution.");
    NodeAssert.deepEqual(
      notices.map((notice) => notice.message),
      ["Transaction 1 committed", "Transaction 1 completed"],
    );
    for (const notice of notices) NodeAssert.equal(notice.thread_id, aggregate.thread_id);
    return { pluginId, domainId, aggregate, receipts, tasks, events, notices };
  } finally {
    database.close();
  }
}
