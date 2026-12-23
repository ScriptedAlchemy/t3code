import type * as SqlClient from "effect/sql/SqlClient";

// Both callers join the run and its active attempt as `run` and `attempt`.
export const isBeforeProviderStart = (
  sql: SqlClient.SqlClient,
  { runningAttemptsAreEvidence }: { readonly runningAttemptsAreEvidence: boolean },
) => sql`
  json_extract(run.payload_json, '$.startedAt') IS NULL
  AND attempt.status = 'pending' AND attempt.provider_turn_id IS NULL
  AND json_extract(attempt.payload_json, '$.startedAt') IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_run_attempts AS previous
    WHERE previous.thread_id = run.thread_id AND previous.run_id = run.run_id
      AND (previous.provider_turn_id IS NOT NULL
        OR json_extract(previous.payload_json, '$.startedAt') IS NOT NULL
        ${runningAttemptsAreEvidence ? sql`OR previous.status = 'running'` : sql``})
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_provider_turns AS turn
    JOIN orchestration_v2_projection_run_attempts AS previous
      ON previous.attempt_id = turn.run_attempt_id
    WHERE previous.thread_id = run.thread_id AND previous.run_id = run.run_id
  )
`;

// Older shutdowns rewound an unacknowledged running prompt to the held queue.
// A replacement changes the message on the same run. Only its own history can
// establish whether this input crossed the handover boundary.
export const promptWasNeverSent = (sql: SqlClient.SqlClient) => sql`(
  SELECT COUNT(*) FILTER (WHERE event_type = 'run.created') = 1
    AND MIN(CASE
      WHEN NOT json_valid(event.payload_json) THEN 0
      WHEN json_extract(event.payload_json, '$.userMessageId') IS NULL THEN 0
      WHEN json_extract(event.payload_json, '$.userMessageId') <> json_extract(run.payload_json, '$.userMessageId') THEN NULL
      WHEN json_extract(event.payload_json, '$.status') IN ('queued', 'preparing', 'starting', 'cancelled') THEN 1
      ELSE 0 END) IS 1
  FROM orchestration_events AS event
  WHERE event.aggregate_kind = 'thread' AND event.application_event_version = 2
    AND event.stream_id = run.thread_id AND event.event_type IN ('run.created', 'run.updated')
    AND COALESCE(
      CASE WHEN json_valid(event.payload_json) THEN json_extract(event.payload_json, '$.id') END,
      CASE WHEN json_valid(event.metadata_json) THEN json_extract(event.metadata_json, '$.runId') END,
      run.run_id
    ) = run.run_id
)`;
