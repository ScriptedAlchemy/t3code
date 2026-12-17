import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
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
