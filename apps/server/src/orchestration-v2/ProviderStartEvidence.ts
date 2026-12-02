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
