import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE t3_feature_provider_dispatches (
      dispatch_id TEXT PRIMARY KEY NOT NULL,
      task_id TEXT NOT NULL,
      command_id TEXT NOT NULL,
      attempt_count INTEGER NOT NULL,
      plugin_id TEXT NOT NULL,
      domain_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      model TEXT NOT NULL,
      route_revision TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      outcome TEXT NOT NULL CHECK (outcome IN ('unknown', 'returned', 'failed', 'interrupted')),
      usage_json TEXT CHECK (usage_json IS NULL OR json_valid(usage_json))
    )
  `;
  yield* sql`
    CREATE INDEX t3_feature_provider_dispatches_task_idx
    ON t3_feature_provider_dispatches (task_id, command_id)
  `;
});
