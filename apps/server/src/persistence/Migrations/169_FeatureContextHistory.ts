import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE plugin_context_native_sessions (
    provider_thread_id TEXT NOT NULL,
    environment_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    session_id TEXT NOT NULL UNIQUE,
    continuity_epoch INTEGER NOT NULL DEFAULT 0,
    native_thread_id TEXT,
    provider_session_id TEXT,
    status TEXT NOT NULL DEFAULT 'unknown',
    core_sequence INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(environment_id, project_id, thread_id, provider_thread_id)
  )`;
  yield* sql`CREATE INDEX plugin_context_native_thread ON plugin_context_native_sessions(thread_id, provider_thread_id)`;
  yield* sql`CREATE TABLE plugin_context_native_boundaries (boundary_id TEXT PRIMARY KEY)`;
  yield* sql`CREATE TABLE plugin_context_history (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    environment_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    plugin_id TEXT NOT NULL,
    contributor_id TEXT NOT NULL,
    delivery_id TEXT NOT NULL,
    native_session_id TEXT NOT NULL,
    continuity_epoch INTEGER NOT NULL,
    observation_json TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX plugin_context_history_owner
    ON plugin_context_history(environment_id, project_id, thread_id, plugin_id, sequence)`;
  yield* sql`CREATE INDEX plugin_context_history_receipt
    ON plugin_context_history(delivery_id, plugin_id, contributor_id, sequence)`;
  yield* sql`CREATE INDEX plugin_context_history_native
    ON plugin_context_history(environment_id, project_id, thread_id, plugin_id, native_session_id, continuity_epoch, sequence)`;
  yield* sql`CREATE TABLE plugin_context_sources (
    delivery_id TEXT NOT NULL,
    plugin_id TEXT NOT NULL,
    contributor_id TEXT NOT NULL,
    local_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    source_revision TEXT NOT NULL,
    erased INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(delivery_id, plugin_id, contributor_id, local_id)
  )`;
  yield* sql`CREATE INDEX plugin_context_sources_lookup
    ON plugin_context_sources(plugin_id, source_id, source_revision, delivery_id, contributor_id)`;
  yield* sql`CREATE TABLE plugin_context_source_tombstones (
    environment_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    plugin_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    PRIMARY KEY(environment_id, project_id, thread_id, plugin_id, source_id)
  )`;
  yield* sql`CREATE TABLE plugin_context_erased_threads (thread_id TEXT PRIMARY KEY)`;
  yield* sql`CREATE TABLE plugin_context_history_epoch (id INTEGER PRIMARY KEY CHECK(id = 1), epoch INTEGER NOT NULL)`;
  yield* sql`INSERT INTO plugin_context_history_epoch VALUES (1, 0)`;
  yield* sql`ALTER TABLE plugin_context_deliveries ADD COLUMN native_session_id TEXT`;
  yield* sql`ALTER TABLE plugin_context_deliveries ADD COLUMN continuity_epoch INTEGER NOT NULL DEFAULT 0`;

  yield* sql`INSERT INTO plugin_context_native_sessions(provider_thread_id, environment_id, project_id, thread_id, session_id)
    SELECT json_extract(request_json, '$.providerThreadId'), environment_id, project_id, thread_id, lower(hex(randomblob(16)))
    FROM plugin_context_deliveries GROUP BY environment_id, project_id, thread_id, json_extract(request_json, '$.providerThreadId')`;
  yield* sql`UPDATE plugin_context_deliveries SET native_session_id = (
    SELECT session_id FROM plugin_context_native_sessions
    WHERE provider_thread_id = json_extract(plugin_context_deliveries.request_json, '$.providerThreadId')
      AND environment_id = plugin_context_deliveries.environment_id AND project_id = plugin_context_deliveries.project_id
      AND thread_id = plugin_context_deliveries.thread_id)`;
  yield* sql`INSERT INTO plugin_context_sources(delivery_id, plugin_id, contributor_id, local_id, source_id, source_revision)
    SELECT d.delivery_id, json_extract(p.value, '$.pluginId'), json_extract(p.value, '$.contributorId'),
      json_extract(i.value, '$.localId'), json_extract(i.value, '$.sourceId'), json_extract(i.value, '$.sourceRevision')
    FROM plugin_context_deliveries d, json_each(d.plan_json) p, json_each(p.value, '$.items') i`;
  yield* sql`INSERT INTO plugin_context_history(environment_id, project_id, thread_id, plugin_id, contributor_id,
      delivery_id, native_session_id, continuity_epoch, observation_json)
    SELECT d.environment_id, d.project_id, d.thread_id, json_extract(p.value, '$.pluginId'),
      json_extract(p.value, '$.contributorId'), d.delivery_id, d.native_session_id, 0,
      json_object('kind', 'delivery', 'contentErased', json('false'),
        'nativeSession', json_object('id', d.native_session_id, 'continuityEpoch', 0, 'retention', 'unknown'),
        'receipt', json_object('deliveryId', d.delivery_id, 'planDigest', d.plan_digest,
          'phase', json_extract(d.request_json, '$.phase'), 'runId', json_extract(d.request_json, '$.runId'),
          'attemptId', json_extract(d.request_json, '$.attemptId'), 'messageId', json_extract(d.request_json, '$.messageId'),
          'providerThreadId', json_extract(d.request_json, '$.providerThreadId'),
          'status', CASE WHEN d.status = 'pending' THEN 'uncertain' ELSE d.status END,
          'releaseId', json_extract(p.value, '$.releaseId'), 'contributorId', json_extract(p.value, '$.contributorId'),
          'contributorVersion', json_extract(p.value, '$.contributorVersion'),
          'sources', json((SELECT json_group_array(json_object('localId', json_extract(i.value, '$.localId'),
            'sourceId', json_extract(i.value, '$.sourceId'), 'sourceRevision', json_extract(i.value, '$.sourceRevision')))
            FROM json_each(p.value, '$.items') i))))
    FROM plugin_context_deliveries d, json_each(d.plan_json) p ORDER BY d.created_at, d.delivery_id, p.key`;
  yield* sql`UPDATE plugin_context_history SET observation_json = json_set(observation_json,
    '$.nativeSession.nativeThreadId', (SELECT json_extract(request_json, '$.nativeThreadId')
      FROM plugin_context_deliveries d WHERE d.delivery_id = plugin_context_history.delivery_id),
    '$.receipt.nativeThreadId', (SELECT json_extract(request_json, '$.nativeThreadId')
      FROM plugin_context_deliveries d WHERE d.delivery_id = plugin_context_history.delivery_id))
    WHERE delivery_id IN (SELECT delivery_id FROM plugin_context_deliveries
      WHERE json_extract(request_json, '$.nativeThreadId') IS NOT NULL)`;
});
