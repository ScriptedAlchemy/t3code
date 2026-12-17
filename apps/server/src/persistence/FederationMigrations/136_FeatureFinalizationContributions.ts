import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE plugin_finalization_definitions (
      plugin_id TEXT NOT NULL,
      local_id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version > 0),
      release_id TEXT NOT NULL,
      definition_json TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      PRIMARY KEY (plugin_id, local_id, version)
    )
  `;
  yield* sql`
    CREATE TABLE plugin_finalization_receipts (
      plugin_id TEXT NOT NULL,
      local_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      phase TEXT NOT NULL CHECK (phase IN ('terminal', 'checkpoint-ready')),
      task_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (plugin_id, local_id, version, thread_id, run_id, phase),
      FOREIGN KEY (plugin_id, local_id, version)
        REFERENCES plugin_finalization_definitions(plugin_id, local_id, version)
    )
  `;
});
