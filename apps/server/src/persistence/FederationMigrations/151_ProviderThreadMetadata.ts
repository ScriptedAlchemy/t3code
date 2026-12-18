import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE orchestration_v2_execution_evidence_changes ADD COLUMN metadata_sequence INTEGER`;
  yield* sql`CREATE INDEX orchestration_v2_thread_metadata_sequence_idx
    ON orchestration_v2_execution_evidence_changes(metadata_sequence, thread_id)`;
  yield* sql`UPDATE orchestration_v2_projection_threads AS target
    SET active_provider_thread_id = NULL,
        payload_json = CASE WHEN json_valid(payload_json)
          THEN json_set(payload_json, '$.activeProviderThreadId', NULL) ELSE payload_json END
    WHERE active_provider_thread_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM orchestration_v2_projection_provider_threads AS provider
      WHERE provider.provider_thread_id = target.active_provider_thread_id
        AND provider.thread_id IS NOT target.thread_id
        AND (provider.owner_node_id IS NULL OR provider.evidence_owner_thread_id IS NOT NULL)
    )`;
});
