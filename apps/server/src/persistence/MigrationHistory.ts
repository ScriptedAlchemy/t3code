import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { federationMigrationEntries } from "./FederationMigrations.ts";
import Migration0134 from "./Migrations/134_RefreshLinkLabelSearchText.ts";
import { reconciledV2PreviewHistory } from "./reconcileV2PreviewMigration.ts";

export const federationMigrationManifest = federationMigrationEntries.map(
  ([id, name]) => [id, name] as const,
);

export const FEDERATION_TABLE = "federation_sql_migrations";

interface MigrationLedgerRow {
  readonly id: number;
  readonly name: string;
}

export interface MigrationHistory {
  readonly upstream: ReadonlyArray<MigrationLedgerRow>;
  readonly federation: ReadonlyArray<MigrationLedgerRow> | undefined;
}

export const isLegacyFederationHistory = ({ upstream }: MigrationHistory) =>
  upstream.some(({ id, name }) => id === 134 && name === "FeaturePluginState");

export const isHistoricalMigrationReceipt = (id: number, name: string | undefined) =>
  id === 41 && name === "ThreadSummaryTimeline";

// The fork diverged at migration 68. Its tables can survive a lost or truncated ledger.
export function incompatibleSchema(
  tables: ReadonlyArray<{ readonly name: string }>,
  history: MigrationHistory,
): string | undefined {
  for (const { name } of tables) {
    if (/^(project_knowledge_|project_code_checkpoint_|conversation_summar)/i.test(name))
      return "This database contains fork tables. Use the build that wrote it to export its data.";
    if (history.upstream.length === 0 && /^(orchestration_|projection_)/i.test(name))
      return "This database has an orchestration schema without a migration history.";
  }
  const hasState = tables.some(({ name }) => name.toLowerCase() === "plugin_feature_state");
  if (hasState !== (isLegacyFederationHistory(history) || Boolean(history.federation?.length))) {
    return "This database's federation schema and migration history disagree.";
  }
  return undefined;
}

function ledgerProblems(
  recorded: ReadonlyArray<MigrationLedgerRow>,
  manifest: ReadonlyArray<readonly [number, string]>,
  throughId?: number,
): string[] {
  const names = new Map(recorded.map(({ id, name }) => [id, name]));
  const known = new Set(manifest.map(([id]) => id));
  const problems = recorded
    .filter(({ id }) => !known.has(id) && (throughId === undefined || id <= throughId))
    .map(({ id, name }) => `${id}_${name} (unknown to this build)`);
  const upperBound = Math.min(throughId ?? Infinity, Math.max(0, ...names.keys()));
  for (const [id, name] of manifest) {
    if (id > upperBound) continue;
    const recordedName = names.get(id);
    if (recordedName === name || isHistoricalMigrationReceipt(id, recordedName)) continue;
    problems.push(`${id}_${name} (recorded: ${recordedName ?? "nothing"})`);
  }
  return problems;
}

export const hasPreview = ({ upstream }: MigrationHistory) =>
  upstream.some(({ id, name }) => (id === 53 || id === 54) && name === "OrchestrationV2");

const run = Migrator.make({});

const refreshLinkLabelSearchIfMissing = run({
  loader: Migrator.fromRecord({ "134_RefreshLinkLabelSearchText": Migration0134 }),
});

export function makeMigrationHistory(migrationManifest: ReadonlyArray<readonly [number, string]>) {
  const LAST_MIXED_MIGRATION = 155;
  const legacyManifest = [
    ...migrationManifest.filter(([id]) => id < 134),
    ...federationMigrationManifest.filter(([id]) => id <= LAST_MIXED_MIGRATION),
    [154, "RefreshLinkLabelSearchText"],
  ] as const;

  function migrationAdmissionProblems(history: MigrationHistory, throughId?: number): string[] {
    const { upstream, federation } = history;
    for (const ledger of [upstream, federation ?? []]) {
      const seen = new Set<number>();
      for (const { id } of ledger) {
        if (seen.has(id)) return [`duplicate migration id ${id}`];
        seen.add(id);
      }
    }
    if (isLegacyFederationHistory(history)) {
      if (federation !== undefined)
        return ["both legacy and separate federation migration histories"];
      return ledgerProblems(upstream, legacyManifest);
    }
    const reconciled = reconciledV2PreviewHistory(upstream);
    if (reconciled === null) return ["an unexpected V2 preview history"];
    const problems = ledgerProblems(reconciled, migrationManifest, throughId);
    if (federation !== undefined) {
      if (!upstream.some(({ id }) => id === 134)) {
        problems.push("federation history without upstream migration 134");
      }
      for (const problem of ledgerProblems(federation, federationMigrationManifest)) {
        problems.push(`federation: ${problem}`);
      }
    }
    return problems;
  }

  function migrationHistoryError(
    history: MigrationHistory,
    throughId?: number,
  ): Migrator.MigrationError | undefined {
    const problems = migrationAdmissionProblems(history, throughId);
    if (problems.length === 0) return undefined;
    return new Migrator.MigrationError({
      kind: "BadState",
      message: `This database's migration history is unsafe to migrate: ${problems.join(", ")}. Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
    });
  }

  const assertMigrationHistoryCanRun = Effect.fn("assertMigrationHistoryCanRun")(function* (
    throughId?: number,
  ) {
    const sql = yield* SqlClient.SqlClient;
    const tables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table'
  `;
    const read = (table: string) =>
      tables.some(({ name }) => name.toLowerCase() === table)
        ? sql<MigrationLedgerRow>`SELECT migration_id AS id, name FROM ${sql(table)} ORDER BY migration_id`
        : Effect.undefined;
    const history = {
      upstream: (yield* read("effect_sql_migrations")) ?? [],
      federation: yield* read(FEDERATION_TABLE),
    };
    const error = migrationHistoryError(history, throughId);
    if (error !== undefined) return yield* error;
    const message = incompatibleSchema(tables, history);
    if (message) return yield* new Migrator.MigrationError({ kind: "BadState", message });
    return history;
  });

  const needsMigration = (history: MigrationHistory) =>
    hasPreview(history) ||
    isLegacyFederationHistory(history) ||
    history.upstream.length < migrationManifest.length ||
    (history.federation?.length ?? 0) < federationMigrationManifest.length;

  const hasPendingMigrations = Effect.fn("hasPendingMigrations")(function* () {
    return needsMigration(yield* assertMigrationHistoryCanRun());
  });

  const separateFederationHistory = Effect.fn("separateFederationHistory")(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const history = yield* assertMigrationHistoryCanRun();
        if (!isLegacyFederationHistory(history)) return [];
        yield* run({ table: FEDERATION_TABLE, loader: Migrator.fromRecord({}) });
        yield* sql`
        INSERT INTO federation_sql_migrations (migration_id, name, created_at)
        SELECT migration_id, name, created_at FROM effect_sql_migrations
        WHERE migration_id >= 134 AND migration_id <> 154
      `;
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 134 AND migration_id <> 154`;
        yield* sql`UPDATE effect_sql_migrations SET migration_id = 134 WHERE migration_id = 154`;
        const executed = yield* refreshLinkLabelSearchIfMissing;
        yield* assertMigrationHistoryCanRun();
        return executed;
      }),
    );
  });

  return {
    migrationAdmissionProblems,
    migrationHistoryError,
    assertMigrationHistoryCanRun,
    hasPendingMigrations,
    needsMigration,
    separateFederationHistory,
  };
}
