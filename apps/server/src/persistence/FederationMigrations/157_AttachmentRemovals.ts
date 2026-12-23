import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // File ids are never reused, so a claim stays after its file is gone.
  yield* sql`CREATE TABLE orchestration_v2_attachment_removals (
    attachment_id TEXT PRIMARY KEY,
    claimed_at TEXT NOT NULL
  )`;
  // Few messages carry files. The index holds their file lists, so looking for a use never reads
  // a message. A malformed one is listed too, because it may name a file.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_messages_files_idx
    ON orchestration_v2_projection_messages(
      thread_id,
      run_id,
      (CASE WHEN json_valid(payload_json) THEN payload_json -> '$.attachments' ELSE payload_json END)
    )
    WHERE CASE WHEN json_valid(payload_json)
      THEN json_array_length(payload_json, '$.attachments') ELSE 1 END > 0
  `;
});
