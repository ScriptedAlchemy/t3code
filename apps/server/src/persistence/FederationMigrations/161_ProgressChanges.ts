import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Saved provider progress has no row in orchestration_events. This names the latest change of each
  // record it saved, under the event type the log would have used, so plugins can follow a step.
  yield* sql`CREATE TABLE orchestration_v2_progress_changes (
    sequence INTEGER PRIMARY KEY,
    thread_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    UNIQUE (entity_id, event_type)
  )`;
  yield* sql`CREATE INDEX orchestration_v2_progress_changes_thread_idx
    ON orchestration_v2_progress_changes(thread_id, sequence)`;
});
