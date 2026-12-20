import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE plugin_thread_policy_continuation_definitions (
      plugin_id TEXT NOT NULL,
      kind_id TEXT NOT NULL,
      contract_version TEXT NOT NULL,
      config_version INTEGER NOT NULL,
      declaration_json TEXT NOT NULL,
      PRIMARY KEY (plugin_id, kind_id, contract_version, config_version)
    )
  `;
  yield* sql`
    CREATE TABLE plugin_thread_policy_observations (
      observation_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      binding_revision INTEGER NOT NULL,
      run_id TEXT NOT NULL,
      run_ordinal INTEGER NOT NULL,
      phase TEXT NOT NULL CHECK (phase = 'run-terminal'),
      source_event_id TEXT NOT NULL,
      source_sequence INTEGER NOT NULL,
      command_id TEXT NOT NULL UNIQUE,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'processed', 'cancelled', 'failed')),
      attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
      available_at TEXT NOT NULL,
      lease_owner TEXT,
      lease_token TEXT,
      lease_expires_at TEXT,
      followup_run_id TEXT UNIQUE,
      receipt_json TEXT,
      last_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      UNIQUE (thread_id, binding_revision, run_id, phase)
    )
  `;
  yield* sql`
    CREATE INDEX plugin_thread_policy_observations_ready
    ON plugin_thread_policy_observations(status, available_at, lease_expires_at)
  `;
  yield* sql`
    CREATE INDEX plugin_thread_policy_observations_thread
    ON plugin_thread_policy_observations(thread_id, status, run_id)
  `;
  yield* sql`
    CREATE TABLE plugin_thread_policy_stop_fences (
      thread_id TEXT PRIMARY KEY,
      stopped_run_ordinal INTEGER NOT NULL CHECK (stopped_run_ordinal >= 0)
    )
  `;
});
