import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE plugin_domain_namespaces (
      plugin_id TEXT NOT NULL,
      domain_id TEXT NOT NULL,
      PRIMARY KEY (plugin_id, domain_id)
    )
  `;
  yield* sql`
    CREATE TABLE plugin_domain_task_definitions (
      plugin_id TEXT NOT NULL,
      domain_id TEXT NOT NULL,
      task_kind TEXT NOT NULL,
      task_version INTEGER NOT NULL,
      definition_json TEXT NOT NULL,
      PRIMARY KEY (plugin_id, domain_id, task_kind, task_version),
      FOREIGN KEY (plugin_id, domain_id) REFERENCES plugin_domain_namespaces(plugin_id, domain_id)
    )
  `;
  yield* sql`
    CREATE TABLE plugin_domain_aggregates (
      plugin_id TEXT NOT NULL,
      domain_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      state_version INTEGER NOT NULL CHECK (state_version > 0),
      revision INTEGER NOT NULL CHECK (revision > 0),
      snapshot_json TEXT NOT NULL,
      PRIMARY KEY (plugin_id, domain_id, thread_id),
      FOREIGN KEY (plugin_id, domain_id) REFERENCES plugin_domain_namespaces(plugin_id, domain_id)
    )
  `;
  yield* sql`
    CREATE TABLE plugin_domain_commands (
      plugin_id TEXT NOT NULL,
      domain_id TEXT NOT NULL,
      command_id TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      PRIMARY KEY (plugin_id, domain_id, command_id)
    )
  `;
  yield* sql`
    CREATE TABLE plugin_domain_events (
      cursor INTEGER PRIMARY KEY AUTOINCREMENT,
      plugin_id TEXT NOT NULL,
      domain_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      event_id TEXT NOT NULL UNIQUE,
      observation_json TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX plugin_domain_events_scope_cursor
    ON plugin_domain_events(plugin_id, domain_id, thread_id, cursor)
  `;
  yield* sql`
    CREATE TABLE plugin_domain_relations (
      plugin_id TEXT NOT NULL,
      domain_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      local_id TEXT NOT NULL,
      target_thread_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'cancelled')),
      PRIMARY KEY (plugin_id, domain_id, thread_id, local_id)
    )
  `;
  yield* sql`
    CREATE INDEX plugin_domain_relations_target
    ON plugin_domain_relations(target_thread_id, status)
  `;
  yield* sql`
    CREATE TABLE plugin_domain_core_revisions (
      thread_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL CHECK (revision > 0)
    )
  `;
});
