import { CommandId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";

import type { PendingOrchestrationEffectV2 } from "../orchestration-v2/EffectOutbox.ts";
import { mayHaveBeenSent, startOfToday } from "../textGeneration/dailyCallCount.ts";

/** Commit this with `project.deleted`, so a crash cannot separate the deletion from its cleanup. */
export function purgePluginDataEffect(projectId: ProjectId): PendingOrchestrationEffectV2 {
  const id = `effect:plugin-data.purge:${projectId}`;
  return {
    id,
    commandId: CommandId.make(id),
    // A project-wide lane of its own; no surviving thread owns this work.
    threadId: ThreadId.make(`plugin-data:${projectId}`),
    request: { type: "plugin-data.purge", projectId },
  };
}

// Records can hold 64 KiB each, so one statement never holds the writer for long.
const BATCH_SIZE = 50;

/**
 * Reads only host tables, so disabled, broken and uninstalled plugins are covered too. Deleted
 * projects never return, and every plugin write checks the project in its own transaction.
 */
export const purgeDeletedProjects = Effect.fn("ProjectPluginData.purgeDeletedProjects")(function* (
  projectId: ProjectId | undefined,
  betweenBatches: Effect.Effect<void> = Effect.void,
) {
  const sql = yield* SqlClient.SqlClient;
  const today = yield* startOfToday;
  // Offline repair can open a database before the federation migrations run, or with some tables missing.
  const present = new Set(
    (yield* sql<{ name: string }>`SELECT name FROM sqlite_schema WHERE type = 'table'`).map(
      ({ name }) => name,
    ),
  );
  const projects = sql`SELECT project_id FROM projection_projects WHERE deleted_at IS NOT NULL
    AND ${projectId === undefined ? sql`1 = 1` : sql`project_id = ${projectId}`}`;
  // A thread can move, and its rows keep the project they were written under. The project it is in
  // now decides; the recorded one only counts for a thread the host does not know. A thread that is
  // still live owns its data even in a deleted project.
  const owned = (thread: Statement.Fragment, recorded: Statement.Fragment = sql`NULL`) =>
    sql`COALESCE(
      (SELECT CASE WHEN owner.deleted_at IS NULL THEN '' ELSE owner.project_id END
        FROM orchestration_v2_projection_threads AS owner WHERE owner.thread_id = ${thread}),
      ${recorded}
    ) IN (${projects})`;
  const ofProject = () => sql`project_id IN (${projects})`;
  const ofThread = (table: string) => owned(sql`${sql(`${table}.thread_id`)}`);
  const ofScope = (table: string) =>
    owned(sql`${sql(`${table}.thread_id`)}`, sql`${sql(`${table}.project_id`)}`);
  // Matched by delivery, so each delete looks up its own rows instead of reading every delivery.
  // A source that neither table can place stays.
  const delivered = () => {
    const places = ["plugin_context_history", "plugin_context_deliveries"]
      .filter((table) => present.has(table))
      .map(
        (table) => sql`EXISTS (SELECT 1 FROM ${sql(table)}
          WHERE ${sql(`${table}.delivery_id`)} = plugin_context_sources.delivery_id
            AND ${ofScope(table)})`,
      );
    return places.length === 0 ? sql`0` : sql.or(places);
  };
  const receipt = sql`CASE WHEN json_valid(receipt_json) THEN receipt_json END`;
  const tables: ReadonlyArray<{
    readonly name: string;
    readonly owner: (table: string) => Statement.Fragment;
    /** Rows whose owner cannot be read. They stay, and the log says so. */
    readonly unreadable?: Statement.Fragment;
    /** Runs in the transaction that deletes these rows. */
    readonly beforeDelete?: (rows: Statement.Fragment) => Effect.Effect<unknown, SqlError.SqlError>;
  }> = [
    { name: "plugin_project_records", owner: ofProject },
    { name: "plugin_project_commits", owner: ofProject },
    // Last of the three, because the others reference it.
    { name: "plugin_project_collections", owner: ofProject },
    {
      // Only the history still names the thread once its deliveries are purged.
      name: "plugin_context_sources",
      owner: delivered,
    },
    { name: "plugin_context_history", owner: ofScope },
    { name: "plugin_context_deliveries", owner: ofScope },
    { name: "plugin_context_native_sessions", owner: ofScope },
    { name: "plugin_context_source_tombstones", owner: ofScope },
    { name: "plugin_domain_aggregates", owner: ofThread },
    { name: "plugin_domain_events", owner: ofThread },
    { name: "plugin_domain_relations", owner: ofThread },
    { name: "plugin_domain_migrations", owner: ofThread },
    {
      name: "plugin_domain_commands",
      owner: () =>
        owned(
          sql`json_extract(${receipt}, '$.scope.threadId')`,
          sql`json_extract(${receipt}, '$.scope.projectId')`,
        ),
      unreadable: sql`NOT json_valid(receipt_json)`,
    },
    { name: "plugin_finalization_receipts", owner: ofThread },
    { name: "plugin_thread_policy_observations", owner: ofThread },
    { name: "plugin_thread_policy_work_keys", owner: () => owned(sql`parent_thread_id`) },
    {
      name: "plugin_thread_policy_approvals",
      owner: ofScope,
      beforeDelete: (rows) => queueUploadCleanup(sql, rows),
    },
    { name: "plugin_thread_policy_approval_receipts", owner: ofThread },
    { name: "orchestration_v2_thread_policy_commands", owner: ofThread },
    {
      name: "t3_feature_provider_dispatches",
      owner: ofScope,
      beforeDelete: (rows) => keepCallCount(sql, rows, today),
    },
    {
      name: "t3_feature_provider_dispatches",
      owner: () => sql`project_id = '' AND started_at < ${today}`,
    },
    {
      name: "orchestration_v2_effect_outbox",
      owner: (table) => sql`effect_type = 'plugin.task' AND status IN ('succeeded', 'cancelled')
        AND ${ofThread(table)}`,
    },
  ];
  let purged = 0;
  for (const { name, owner, unreadable = sql`0`, beforeDelete } of tables) {
    if (!present.has(name)) continue;
    const condition = owner(name);
    // One scan finds the rows: these keys start with the plugin, so a scan per batch would not scale.
    const found = yield* sql<{ id: number; unreadable: number }>`
      SELECT rowid AS id, ${unreadable} AS unreadable FROM ${sql(name)}
      WHERE ${unreadable} OR ${condition}
    `.pipe(NodeSqliteClient.readOnly);
    const rows = found.filter((row) => row.unreadable === 0);
    if (rows.length < found.length) {
      yield* Effect.logWarning("Skipped plugin rows whose project cannot be read", {
        table: name,
        rows: found.length - rows.length,
      });
    }
    for (let start = 0; start < rows.length; start += BATCH_SIZE) {
      const batch = rows.slice(start, start + BATCH_SIZE).map(({ id }) => id);
      // SQLite can reuse a freed rowid for another project's row, so each statement checks again.
      const selected = sql`${sql(`${name}.rowid`)} IN ${sql.in(batch)} AND ${condition}`;
      const remove = sql`DELETE FROM ${sql(name)} WHERE ${selected} RETURNING 1 AS purged`;
      const deleted = yield* beforeDelete === undefined
        ? remove
        : sql.withTransaction(Effect.andThen(beforeDelete(selected), remove));
      purged += deleted.length;
      yield* Effect.yieldNow;
      yield* betweenBatches;
    }
  }
  // A failed task's row keeps its thread's worktree from being cleaned up, so only its text goes.
  const cleared = yield* sql`
    UPDATE orchestration_v2_effect_outbox
    SET last_error = NULL, payload_json = CASE WHEN json_valid(payload_json)
      THEN json_set(payload_json, '$.task.payload', json('null')) ELSE '{}' END
    WHERE effect_type = 'plugin.task' AND status = 'failed'
      AND ${ofThread("orchestration_v2_effect_outbox")}
      AND (last_error IS NOT NULL OR CASE WHEN json_valid(payload_json)
        THEN json_type(payload_json, '$.task.payload') <> 'null' ELSE 1 END)
    RETURNING 1 AS cleared
  `;
  return purged + cleared.length;
});

/**
 * Deleting a project must not reset a plugin's daily limit, so each call that may have been sent
 * leaves a row with only what the limit reads. Its times stay exact: rounding could move it to
 * another day when the clock or time zone changes.
 */
const keepCallCount = (sql: SqlClient.SqlClient, calls: Statement.Fragment, today: string) =>
  sql`
    INSERT INTO t3_feature_provider_dispatches (dispatch_id, task_id, command_id, attempt_count,
      plugin_id, domain_id, environment_id, project_id, thread_id, instance_id, model,
      route_revision, started_at, finished_at, outcome)
    SELECT 'deleted-project:' || lower(hex(randomblob(16))), '', '', 0,
      plugin_id, '', '', '', '', '', '', '', started_at, finished_at, outcome
    FROM t3_feature_provider_dispatches
    WHERE ${calls} AND started_at >= ${today} AND ${mayHaveBeenSent(sql)}
  `;

/** An approval can hold the only link to its uploads, so their removal is queued before it goes. */
const queueUploadCleanup = Effect.fn("ProjectPluginData.queueUploadCleanup")(function* (
  sql: SqlClient.SqlClient,
  approvals: Statement.Fragment,
) {
  const now = DateTime.formatIso(yield* DateTime.now);
  const record = sql`CASE WHEN json_valid(record_json) THEN record_json ELSE '{}' END`;
  yield* sql`
    INSERT INTO orchestration_v2_effect_outbox (effect_id, command_id, thread_id, effect_type,
      payload_json, status, attempt_count, available_at, created_at, updated_at)
    SELECT 'effect:plugin-data.purge:uploads:' || MIN(proposal_id),
      'effect:plugin-data.purge:uploads:' || MIN(proposal_id), thread_id, 'attachment.cleanup',
      json_object('type', 'attachment.cleanup',
        'attachmentIds', json_group_array(DISTINCT json_extract(upload.value, '$.id'))),
      'pending', 0, ${now}, ${now}, ${now}
    FROM plugin_thread_policy_approvals,
      json_each(${record}, '$.payload.command.attachments') AS upload
    WHERE ${approvals}
      AND json_extract(${record}, '$.payload.command.type') = 'message.dispatch'
      AND json_type(upload.value, '$.id') = 'text'
    GROUP BY thread_id
    ON CONFLICT (effect_id) DO NOTHING
  `;
});
