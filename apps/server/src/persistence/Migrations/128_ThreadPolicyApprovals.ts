import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE plugin_thread_policy_approvals (
      proposal_id TEXT PRIMARY KEY,
      environment_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      source_command_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      record_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'declined', 'expired', 'cancelled', 'stale')),
      requested_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      resolved_at TEXT,
      result_sequence INTEGER CHECK (result_sequence >= 0),
      UNIQUE (environment_id, project_id, thread_id, source_command_id)
    )
  `;
  yield* sql`
    CREATE INDEX plugin_thread_policy_approvals_scope
    ON plugin_thread_policy_approvals(environment_id, project_id, thread_id, requested_at DESC, proposal_id)
  `;
  yield* sql`
    CREATE INDEX plugin_thread_policy_approvals_source_command
    ON plugin_thread_policy_approvals(source_command_id)
  `;
  yield* sql`
    CREATE INDEX plugin_thread_policy_approvals_pending
    ON plugin_thread_policy_approvals(thread_id, expires_at) WHERE status = 'pending'
  `;
  yield* sql`
    CREATE TABLE plugin_thread_policy_approval_receipts (
      command_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      request_json TEXT NOT NULL,
      principal TEXT NOT NULL,
      result_json TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX plugin_thread_policy_approval_receipts_thread
    ON plugin_thread_policy_approval_receipts(thread_id)
  `;
});
