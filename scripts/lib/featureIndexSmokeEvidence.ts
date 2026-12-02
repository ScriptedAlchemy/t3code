// @effect-diagnostics nodeBuiltinImport:off
import * as NodeAssert from "node:assert/strict";
import * as NodeSqlite from "node:sqlite";
import { indexDomain, indexIdentity, indexTask } from "@t3tools/plugin-index-progress/metadata";

export function readFeatureIndexSmokeEvidence(filename: string) {
  const database = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
  try {
    database.exec("BEGIN");
    const aggregates = database
      .prepare(`
      SELECT thread_id, revision, state_version,
        json_extract(snapshot_json, '$.scope.environmentId') AS environment_id,
        json_extract(snapshot_json, '$.scope.projectId') AS project_id,
        json_extract(snapshot_json, '$.state.epoch') AS epoch,
        json_extract(snapshot_json, '$.state.status') AS status,
        json_extract(snapshot_json, '$.state.completed') AS completed,
        json_extract(snapshot_json, '$.state.total') AS total,
        json_extract(snapshot_json, '$.state.symbols') AS symbols
      FROM plugin_domain_aggregates WHERE plugin_id = ? AND domain_id = ?
    `)
      .all(indexIdentity.pluginId, indexDomain.localId);
    NodeAssert.equal(aggregates.length, 1, "Indexing must commit one thread-scoped aggregate.");
    const aggregate = aggregates[0];
    NodeAssert.ok(aggregate);
    NodeAssert.equal(aggregate.state_version, indexDomain.stateVersion);
    NodeAssert.equal(aggregate.revision, 4);
    NodeAssert.equal(aggregate.epoch, 1);
    NodeAssert.equal(aggregate.status, "completed");
    NodeAssert.equal(aggregate.completed, 3);
    NodeAssert.equal(aggregate.total, 3);
    NodeAssert.equal(aggregate.symbols, 7);

    const receipts = database
      .prepare(`
      SELECT command_id,
        json_extract(receipt_json, '$.commandName') AS command_name,
        json_extract(receipt_json, '$.scope.threadId') AS thread_id,
        json_extract(receipt_json, '$.scope.environmentId') AS environment_id,
        json_extract(receipt_json, '$.scope.projectId') AS project_id,
        json_extract(receipt_json, '$.revision') AS revision,
        json_extract(receipt_json, '$.value.epoch') AS epoch,
        json_extract(receipt_json, '$.value.status') AS status,
        json_extract(receipt_json, '$.value.completed') AS completed,
        json_extract(receipt_json, '$.value.total') AS total,
        json_extract(receipt_json, '$.value.symbols') AS symbols
      FROM plugin_domain_commands WHERE plugin_id = ? AND domain_id = ?
      ORDER BY revision
    `)
      .all(indexIdentity.pluginId, indexDomain.localId);
    NodeAssert.equal(
      receipts.length,
      4,
      "One start and three committed task results must have receipts.",
    );
    NodeAssert.deepEqual(
      receipts.map((receipt) => receipt.command_name),
      ["start", "task.complete", "task.complete", "task.complete"],
    );
    NodeAssert.deepEqual(
      receipts.map((receipt) => receipt.revision),
      [1, 2, 3, 4],
    );
    for (const receipt of receipts) {
      NodeAssert.equal(receipt.thread_id, aggregate.thread_id);
      NodeAssert.equal(receipt.environment_id, aggregate.environment_id);
      NodeAssert.equal(receipt.project_id, aggregate.project_id);
      NodeAssert.equal(receipt.epoch, 1);
    }
    NodeAssert.deepEqual(
      receipts.slice(1).map((receipt) => receipt.completed),
      [1, 2, 3],
    );
    NodeAssert.deepEqual(
      receipts.slice(1).map((receipt) => receipt.symbols),
      [2, 5, 7],
    );
    NodeAssert.deepEqual(
      receipts.slice(1).map((receipt) => receipt.status),
      ["running", "running", "completed"],
    );
    for (const receipt of receipts.slice(1)) NodeAssert.equal(receipt.total, 3);

    const tasks = database
      .prepare(`
      SELECT effect_id, command_id, thread_id, status, attempt_count,
        json_extract(payload_json, '$.scope.environmentId') AS environment_id,
        json_extract(payload_json, '$.scope.projectId') AS project_id,
        json_extract(payload_json, '$.stateVersion') AS state_version,
        json_extract(payload_json, '$.task.localId') AS task_kind,
        json_extract(payload_json, '$.task.version') AS task_version,
        json_extract(payload_json, '$.task.key') AS task_key,
        json_extract(payload_json, '$.task.serializationKey') AS serialization_key,
        json_extract(payload_json, '$.task.payload.epoch') AS epoch,
        json_extract(payload_json, '$.task.payload.offset') AS offset,
        json_extract(payload_json, '$.policy.recovery') AS recovery
      FROM orchestration_v2_effect_outbox
      WHERE effect_type = 'plugin.task'
        AND json_extract(payload_json, '$.pluginId') = ?
        AND json_extract(payload_json, '$.domainId') = ?
      ORDER BY offset
    `)
      .all(indexIdentity.pluginId, indexDomain.localId);
    NodeAssert.equal(
      tasks.length,
      3,
      "Three bounded helper tasks must finish independently of the observer.",
    );
    for (const [offset, task] of tasks.entries()) {
      NodeAssert.equal(task.status, "succeeded");
      NodeAssert.equal(task.attempt_count, 1);
      NodeAssert.equal(task.thread_id, aggregate.thread_id);
      NodeAssert.equal(task.environment_id, aggregate.environment_id);
      NodeAssert.equal(task.project_id, aggregate.project_id);
      NodeAssert.equal(task.state_version, indexDomain.stateVersion);
      NodeAssert.equal(task.task_kind, indexTask.localId);
      NodeAssert.equal(task.task_version, indexTask.version);
      NodeAssert.equal(task.task_key, `index-1-${offset}`);
      NodeAssert.equal(task.serialization_key, "index");
      NodeAssert.equal(task.offset, offset);
      NodeAssert.equal(task.epoch, 1);
      NodeAssert.equal(task.recovery, indexTask.recovery);
      NodeAssert.equal(task.command_id, receipts[offset]?.command_id);
    }

    const events = database
      .prepare(`
      SELECT cursor, thread_id,
        json_extract(observation_json, '$.scope.environmentId') AS environment_id,
        json_extract(observation_json, '$.scope.projectId') AS project_id,
        json_extract(observation_json, '$.commandId') AS command_id,
        json_extract(observation_json, '$.revision') AS revision,
        json_extract(observation_json, '$.event.localId') AS local_id,
        json_extract(observation_json, '$.event.version') AS version,
        json_extract(observation_json, '$.event.payload.epoch') AS epoch,
        json_extract(observation_json, '$.event.payload.status') AS status,
        json_extract(observation_json, '$.event.payload.completed') AS completed,
        json_extract(observation_json, '$.event.payload.total') AS total,
        json_extract(observation_json, '$.event.payload.symbols') AS symbols
      FROM plugin_domain_events WHERE plugin_id = ? AND domain_id = ? ORDER BY cursor
    `)
      .all(indexIdentity.pluginId, indexDomain.localId);
    NodeAssert.equal(
      events.length,
      4,
      "Every progress update must be in the committed domain journal.",
    );
    NodeAssert.deepEqual(
      events.map((event) => event.completed),
      [0, 1, 2, 3],
    );
    NodeAssert.deepEqual(
      events.map((event) => event.symbols),
      [0, 2, 5, 7],
    );
    NodeAssert.deepEqual(
      events.map((event) => event.status),
      ["running", "running", "running", "completed"],
    );
    for (const [index, event] of events.entries()) {
      NodeAssert.equal(event.local_id, "progress");
      NodeAssert.equal(event.version, 1);
      NodeAssert.equal(event.epoch, 1);
      NodeAssert.equal(event.total, 3);
      NodeAssert.equal(event.revision, index + 1);
      NodeAssert.equal(event.command_id, receipts[index]?.command_id);
      NodeAssert.equal(event.thread_id, aggregate.thread_id);
      NodeAssert.equal(event.environment_id, aggregate.environment_id);
      NodeAssert.equal(event.project_id, aggregate.project_id);
    }

    const notices = database
      .prepare(`
      SELECT thread_id,
        json_extract(payload_json, '$.title') AS plugin_id,
        json_extract(payload_json, '$.message') AS message
      FROM orchestration_v2_projection_turn_items
      WHERE json_extract(payload_json, '$.type') = 'system_notice'
        AND json_extract(payload_json, '$.title') = ?
    `)
      .all(indexIdentity.pluginId);
    NodeAssert.equal(notices.length, 1, "The final notice must retain its plugin attribution.");
    NodeAssert.equal(notices[0]?.thread_id, aggregate.thread_id);
    NodeAssert.equal(notices[0]?.message, "Index complete: 3 files, 7 symbols.");
    return {
      pluginId: indexIdentity.pluginId,
      domainId: indexDomain.localId,
      aggregate,
      receipts,
      tasks,
      events,
      notices,
    };
  } finally {
    database.close();
  }
}
