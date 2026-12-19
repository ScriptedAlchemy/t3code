import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE orchestration_v2_projection_provider_threads
    ADD COLUMN evidence_owner_thread_id TEXT`;
  yield* sql`UPDATE orchestration_v2_projection_provider_threads
    SET evidence_owner_thread_id = COALESCE(thread_id, (
      SELECT thread_id FROM orchestration_v2_projection_nodes
      WHERE node_id = orchestration_v2_projection_provider_threads.owner_node_id
    ))`;
  yield* sql`CREATE INDEX orchestration_v2_projection_provider_threads_evidence_owner_idx
    ON orchestration_v2_projection_provider_threads(evidence_owner_thread_id, provider_thread_id)`;
  yield* sql`CREATE INDEX orchestration_v2_projection_provider_threads_evidence_active_idx
    ON orchestration_v2_projection_provider_threads(evidence_owner_thread_id, provider_thread_id)
    WHERE status = 'active' OR CASE WHEN json_valid(payload_json)
      THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0 ELSE 0 END`;

  // Coalesced invalidations retain departed owners without copying execution records or their history.
  yield* sql`CREATE TABLE orchestration_v2_execution_evidence_changes (
    thread_id TEXT PRIMARY KEY,
    sequence INTEGER NOT NULL
  )`;
  yield* sql`CREATE INDEX orchestration_v2_execution_evidence_changes_sequence_idx
    ON orchestration_v2_execution_evidence_changes(sequence, thread_id)`;
  yield* sql`INSERT INTO orchestration_v2_projection_metadata
    (projection_name, schema_version, last_sequence, updated_at)
    VALUES ('execution-evidence-covered-after', 1, MAX(
      COALESCE((SELECT MAX(sequence) FROM orchestration_events
        WHERE aggregate_kind = 'project' OR (aggregate_kind = 'thread' AND application_event_version = 2)), 0),
      COALESCE((SELECT last_sequence FROM orchestration_v2_projection_metadata
        WHERE projection_name = 'event-log-pruned-through'), 0)
    ), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;
  yield* sql`INSERT INTO orchestration_v2_execution_evidence_changes (thread_id, sequence)
    SELECT DISTINCT evidence_owner_thread_id, (
      SELECT last_sequence FROM orchestration_v2_projection_metadata
      WHERE projection_name = 'execution-evidence-covered-after'
    ) FROM orchestration_v2_projection_provider_threads
    WHERE evidence_owner_thread_id IS NOT NULL`;
});
