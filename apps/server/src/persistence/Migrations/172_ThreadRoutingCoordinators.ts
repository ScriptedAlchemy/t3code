import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The durable run payload identifies the one accepted child. Ordinary runs cost no index rows.
  yield* sql`CREATE UNIQUE INDEX orchestration_v2_routing_coordinator_child
    ON orchestration_v2_projection_runs(json_extract(payload_json, '$.routingCoordinator.childRunId'))
    WHERE json_valid(payload_json) AND json_type(payload_json, '$.routingCoordinator') = 'object'`;
});
