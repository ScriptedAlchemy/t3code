import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE INDEX idx_orchestration_events_thread_project_evidence
    ON orchestration_events(stream_id, sequence)
    WHERE aggregate_kind = 'thread' AND application_event_version = 2
      AND event_type IN ('thread.created', 'thread.metadata-updated')`;
  yield* sql`CREATE INDEX idx_orchestration_events_thread_pr_evidence
    ON orchestration_events(stream_id, sequence)
    WHERE aggregate_kind = 'thread' AND application_event_version = 2
      AND event_type IN ('thread.created', 'thread.metadata-updated', 'thread.deleted',
        'thread.pull-request-link-updated', 'thread.pull-request-synced')`;
});
