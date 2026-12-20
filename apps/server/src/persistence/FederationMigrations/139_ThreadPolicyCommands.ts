import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE orchestration_v2_projection_threads
    SET payload_json = json_remove(
      json_set(payload_json, '$.policy', json_remove(json_extract(payload_json, '$.policyBinding'), '$.config')),
      '$.policyBinding'
    )
    WHERE json_valid(payload_json) AND json_type(payload_json, '$.policyBinding') = 'object'
  `;
  yield* sql`
    CREATE TABLE orchestration_v2_thread_policy_commands (
      command_id TEXT PRIMARY KEY REFERENCES orchestration_command_receipts(command_id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL REFERENCES orchestration_v2_projection_threads(thread_id) ON DELETE CASCADE,
      request_json TEXT NOT NULL,
      outcome_json TEXT NOT NULL
    )
  `;
});
