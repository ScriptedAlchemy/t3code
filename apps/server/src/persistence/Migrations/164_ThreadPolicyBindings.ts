import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const builtin = JSON.stringify({
  kind: { pluginId: "t3.chat", localId: "chat", contractVersion: "1" },
  configVersion: 1,
  config: {},
  revision: 1,
});

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE orchestration_v2_projection_threads
    SET payload_json = json_set(payload_json, '$.policyBinding', json(${builtin}))
    WHERE json_valid(payload_json) AND json_type(payload_json, '$.policyBinding') IS NULL
  `;
  yield* sql`
    CREATE TABLE orchestration_v2_thread_policy_history (
      thread_id TEXT NOT NULL REFERENCES orchestration_v2_projection_threads(thread_id) ON DELETE CASCADE,
      revision INTEGER NOT NULL CHECK (revision > 0),
      binding_json TEXT NOT NULL,
      selected_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, revision)
    )
  `;
  yield* sql`
    INSERT INTO orchestration_v2_thread_policy_history (thread_id, revision, binding_json, selected_at)
    SELECT thread_id, json_extract(payload_json, '$.policyBinding.revision'),
      json_extract(payload_json, '$.policyBinding'), created_at
    FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL AND json_valid(payload_json)
  `;
});
