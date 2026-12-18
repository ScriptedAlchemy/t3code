import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE plugin_project_collections (
    plugin_id TEXT NOT NULL,
    collection_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version > 0),
    minimum_reader_version INTEGER NOT NULL CHECK (minimum_reader_version > 0),
    migrations_json TEXT NOT NULL,
    PRIMARY KEY (plugin_id, collection_id, project_id)
  )`;
  yield* sql`CREATE TABLE plugin_project_records (
    plugin_id TEXT NOT NULL,
    collection_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    record_key TEXT NOT NULL,
    schema_version INTEGER NOT NULL CHECK (schema_version > 0),
    value_json TEXT NOT NULL,
    PRIMARY KEY (plugin_id, collection_id, project_id, record_key),
    FOREIGN KEY (plugin_id, collection_id, project_id)
      REFERENCES plugin_project_collections(plugin_id, collection_id, project_id)
  )`;
  yield* sql`CREATE TABLE plugin_project_commits (
    plugin_id TEXT NOT NULL,
    collection_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    owner_key TEXT NOT NULL,
    actor_session_id TEXT,
    mutation_id TEXT NOT NULL,
    command_id TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    revision INTEGER NOT NULL,
    PRIMARY KEY (plugin_id, collection_id, project_id, owner_key, mutation_id),
    FOREIGN KEY (plugin_id, collection_id, project_id)
      REFERENCES plugin_project_collections(plugin_id, collection_id, project_id)
  )`;
});
