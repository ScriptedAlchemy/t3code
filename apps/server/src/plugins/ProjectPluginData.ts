import { CommandId, type ProjectId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { PendingOrchestrationEffectV2 } from "../orchestration-v2/EffectOutbox.ts";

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
 * Removes what every plugin stored for one deleted project, or for all of them. It reads only host
 * tables, so a plugin that is disabled, broken or uninstalled is covered too.
 *
 * Deleted projects never come back and their ids are never reused, and every plugin write checks
 * the project in its own transaction. Rows without a project or thread belong to the installation
 * and stay, as do the host's own per-thread fences, which hold no plugin content.
 */
export const purgeDeletedProjects = Effect.fn("ProjectPluginData.purgeDeletedProjects")(function* (
  projectId: ProjectId | undefined,
  betweenBatches: Effect.Effect<void> = Effect.void,
) {
  const sql = yield* SqlClient.SqlClient;
  const projects = sql`SELECT project_id FROM projection_projects WHERE deleted_at IS NOT NULL
    AND ${projectId === undefined ? sql`1 = 1` : sql`project_id = ${projectId}`}`;
  const threads = sql`SELECT thread_id FROM orchestration_v2_projection_threads
    WHERE project_id IN (${projects})`;
  const ofProject = sql`project_id IN (${projects})`;
  const ofThread = sql`thread_id IN (${threads})`;
  const owned = [
    ["plugin_project_records", ofProject],
    ["plugin_project_commits", ofProject],
    // Last of the three, because the others reference it.
    ["plugin_project_collections", ofProject],
    // Only the history still names the project once a thread's deliveries are purged.
    [
      "plugin_context_sources",
      sql`delivery_id IN (
        SELECT delivery_id FROM plugin_context_history WHERE ${ofProject}
        UNION SELECT delivery_id FROM plugin_context_deliveries WHERE ${ofProject}
      )`,
    ],
    ["plugin_context_history", ofProject],
    ["plugin_context_deliveries", ofProject],
    ["plugin_context_native_sessions", ofProject],
    ["plugin_context_source_tombstones", ofProject],
    ["plugin_domain_aggregates", ofThread],
    ["plugin_domain_events", ofThread],
    ["plugin_domain_relations", ofThread],
    ["plugin_domain_migrations", ofThread],
    [
      "plugin_domain_commands",
      sql`json_extract(receipt_json, '$.scope.threadId') IN (${threads})`,
    ],
    ["plugin_finalization_receipts", ofThread],
    ["plugin_thread_policy_observations", ofThread],
    ["plugin_thread_policy_work_keys", sql`parent_thread_id IN (${threads})`],
    ["plugin_thread_policy_approvals", ofProject],
    ["plugin_thread_policy_approval_receipts", ofThread],
    ["orchestration_v2_thread_policy_commands", ofThread],
    ["t3_feature_provider_dispatches", ofProject],
    [
      "orchestration_v2_effect_outbox",
      sql`effect_type = 'plugin.task' AND status IN ('succeeded', 'cancelled') AND ${ofThread}`,
    ],
  ] as const;
  // Offline repair can open a database before the federation migrations run.
  const present = new Set(
    (yield* sql<{ name: string }>`SELECT name FROM sqlite_schema WHERE type = 'table'`).map(
      ({ name }) => name,
    ),
  );
  let purged = 0;
  for (const [table, condition] of owned) {
    if (!present.has(table)) continue;
    // One scan finds the rows: these keys start with the plugin, so a scan per batch would not scale.
    const rows = yield* sql<{ id: number }>`
      SELECT rowid AS id FROM ${sql(table)} WHERE ${condition}
    `.pipe(NodeSqliteClient.readOnly);
    for (let start = 0; start < rows.length; start += BATCH_SIZE) {
      const batch = rows.slice(start, start + BATCH_SIZE).map(({ id }) => id);
      // SQLite can reuse a freed rowid for another project's row, so each statement checks again.
      const deleted = yield* sql`
        DELETE FROM ${sql(table)} WHERE rowid IN ${sql.in(batch)} AND ${condition}
        RETURNING 1 AS purged
      `;
      purged += deleted.length;
      yield* Effect.yieldNow;
      yield* betweenBatches;
    }
  }
  // A failed task's row keeps its thread's worktree from being cleaned up, so only its text goes.
  const cleared = yield* sql`
    UPDATE orchestration_v2_effect_outbox
    SET payload_json = json_set(payload_json, '$.task.payload', json('null')), last_error = NULL
    WHERE effect_type = 'plugin.task' AND status = 'failed' AND ${ofThread}
      AND (json_type(payload_json, '$.task.payload') <> 'null' OR last_error IS NOT NULL)
    RETURNING 1 AS cleared
  `;
  return purged + cleared.length;
});
