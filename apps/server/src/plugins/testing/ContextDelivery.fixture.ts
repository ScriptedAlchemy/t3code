import type { FeatureContextRequest } from "@t3tools/plugin-api/feature-context";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Journal tests can move the same identifiers between scopes. Project the owner at the
// instant of the request, independently of any previously persisted delivery.
export const projectContextTurn = Effect.fn("test.projectContextTurn")(function* (
  request: FeatureContextRequest,
) {
  const sql = yield* SqlClient.SqlClient;
  const {
    scope: { projectId, threadId },
    runId,
    attemptId,
    providerThreadId,
  } = request;
  yield* sql`INSERT INTO projection_projects
    (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${projectId}, 'Project', '/work/project', '[]', '2026-12-18T00:00:00Z', '2026-12-18T00:00:00Z')
    ON CONFLICT(project_id) DO NOTHING`;
  yield* sql`INSERT INTO orchestration_v2_projection_threads
    (thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
     interaction_mode, created_at, updated_at, payload_json)
    VALUES (${threadId}, ${projectId}, 'Thread', 'fixture', 'fixture', 'full-access',
      'default', '2026-12-18T00:00:00Z', '2026-12-18T00:00:00Z', '{}')
    ON CONFLICT(thread_id) DO UPDATE SET project_id = excluded.project_id`;
  yield* sql`INSERT INTO orchestration_v2_projection_runs
    (run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, payload_json)
    VALUES (${runId}, ${threadId}, (SELECT COALESCE(MAX(ordinal), 0) + 1 FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId}), 'fixture', ${providerThreadId}, 'running', '2026-12-18T00:00:00Z',
      json_object('activeAttemptId', ${attemptId}))
    ON CONFLICT(run_id) DO UPDATE SET thread_id = excluded.thread_id, ordinal = excluded.ordinal
      WHERE thread_id <> excluded.thread_id`;
  yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
    (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
    VALUES (${attemptId}, ${threadId}, ${runId}, (SELECT COALESCE(MAX(attempt_ordinal), 0) + 1
      FROM orchestration_v2_projection_run_attempts WHERE run_id = ${runId}), ${`node:${attemptId}`},
      'fixture', ${providerThreadId}, 'running', '{}')
    ON CONFLICT(attempt_id) DO UPDATE SET thread_id = excluded.thread_id WHERE thread_id <> excluded.thread_id`;
  return request;
});
