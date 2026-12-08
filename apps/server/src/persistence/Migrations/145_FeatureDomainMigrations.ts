import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE plugin_domain_aggregates ADD COLUMN migration_base_version INTEGER`;
  yield* sql`CREATE TABLE plugin_domain_migrations (
    plugin_id TEXT NOT NULL,
    domain_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    migration_id TEXT NOT NULL,
    checksum TEXT NOT NULL,
    from_version INTEGER NOT NULL,
    to_version INTEGER NOT NULL,
    source_revision INTEGER NOT NULL,
    target_revision INTEGER NOT NULL,
    PRIMARY KEY (plugin_id, domain_id, thread_id, to_version),
    UNIQUE (plugin_id, domain_id, thread_id, migration_id),
    FOREIGN KEY (plugin_id, domain_id) REFERENCES plugin_domain_namespaces(plugin_id, domain_id)
  )`;
});
