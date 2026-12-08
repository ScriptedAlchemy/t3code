import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE plugin_context_deliveries (
      delivery_id TEXT PRIMARY KEY,
      request_key TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      request_json TEXT NOT NULL,
      plan_json TEXT NOT NULL,
      plan_digest TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'unsent', 'uncertain', 'dropped')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX plugin_context_delivery_request ON plugin_context_deliveries(request_key)`;
  yield* sql`CREATE INDEX plugin_context_delivery_scope ON plugin_context_deliveries(environment_id, project_id, thread_id, created_at)`;
});
