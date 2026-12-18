import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Active evidence pages seek by id without sorting or visiting settled execution history.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_evidence_active_idx
    ON orchestration_v2_projection_runs(thread_id, run_id)
    WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_nodes_evidence_active_idx
    ON orchestration_v2_projection_nodes(thread_id, node_id)
    WHERE status IN ('pending', 'running', 'waiting')
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_subagents_evidence_active_idx
    ON orchestration_v2_projection_subagents(thread_id, subagent_id)
    WHERE status IN ('pending', 'running', 'waiting')
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runtime_requests_evidence_active_idx
    ON orchestration_v2_projection_runtime_requests(thread_id, runtime_request_id)
    WHERE status = 'pending'
  `;
});
