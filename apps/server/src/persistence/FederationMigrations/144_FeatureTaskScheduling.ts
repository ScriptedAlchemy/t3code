import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE INDEX plugin_task_coalescing ON orchestration_v2_effect_outbox
    (thread_id, json_extract(payload_json, '$.pluginId'), json_extract(payload_json, '$.domainId'),
      json_extract(payload_json, '$.task.localId'), json_extract(payload_json, '$.task.version'),
      json_extract(payload_json, '$.task.coalescingKey'))
    WHERE effect_type = 'plugin.task' AND json_valid(payload_json)`;
  yield* sql`CREATE INDEX plugin_task_resource_capacity ON orchestration_v2_effect_outbox
    (status, json_extract(payload_json, '$.policy.resourceClass'))
    WHERE effect_type = 'plugin.task' AND json_valid(payload_json)`;
});
