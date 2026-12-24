import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Early builds recorded 139 before it converted policy bindings to public summaries.
  yield* sql`
    UPDATE orchestration_v2_projection_threads
    SET payload_json = json_remove(
      json_insert(payload_json, '$.policy', json_remove(json_extract(payload_json, '$.policyBinding'), '$.config')),
      '$.policyBinding'
    )
    WHERE json_valid(payload_json) AND json_type(payload_json, '$.policyBinding') = 'object'
  `;
});
