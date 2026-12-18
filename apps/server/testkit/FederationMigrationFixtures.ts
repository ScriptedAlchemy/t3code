import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import { federationEntries, federationTable } from "../src/persistence/FederationMigrations.ts";
import { BUILD_MIGRATION_HEAD, runMigrations } from "../src/persistence/Migrations.ts";

const migrate = Migrator.make({});

export const migrateFederationThrough = Effect.fn("test.migrateFederationThrough")(function* (
  through: (typeof federationEntries)[number][0],
  upstreamThrough = BUILD_MIGRATION_HEAD,
) {
  yield* runMigrations({ toMigrationInclusive: upstreamThrough });
  const loader: Migrator.Loader<never> = Effect.succeed(
    federationEntries
      .filter(([id]) => id <= through)
      .map(([id, name, load]) => [id, name, Effect.promise(load)] as const),
  );
  yield* migrate({ table: federationTable, loader });
});

// The old shared ledger put the upstream link-label refresh at 154.
export const legacyThrough154 = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* migrateFederationThrough(153, 134);
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`UPDATE effect_sql_migrations SET migration_id = 154 WHERE migration_id = 134`;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at)
        SELECT migration_id, name, created_at FROM federation_sql_migrations`;
      yield* sql`DROP TABLE federation_sql_migrations`;
    }),
  );
});
