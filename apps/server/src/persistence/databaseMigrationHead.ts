// @effect-diagnostics nodeBuiltinImport:off - read synchronously by the preflight subprocess and at startup.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import {
  incompatibleSchema,
  isLegacyFederationHistory,
  type MigrationHistory,
} from "./MigrationHistory.ts";
import { migrationAdmissionProblems, migrationManifest } from "./Migrations.ts";

export const BUILD_MIGRATION_HEAD = Math.max(...migrationManifest.map(([id]) => id));

const emptyHistory: MigrationHistory = { upstream: [], federation: undefined };

function readRecordedMigrations(databasePath: string): MigrationHistory | null | undefined {
  let db: NodeSqlite.DatabaseSync;
  try {
    db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  } catch {
    try {
      NodeFS.lstatSync(databasePath);
      return null;
    } catch (cause) {
      return (cause as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
    }
  }
  try {
    db.exec("BEGIN");
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => ({ name: String(row.name) }));
    const read = (table: "effect_sql_migrations" | "federation_sql_migrations") => {
      if (!tables.some(({ name }) => name.toLowerCase() === table)) return undefined;
      return db
        .prepare(`SELECT migration_id, name FROM ${table} ORDER BY migration_id`)
        .all()
        .map((row) => {
          if (typeof row.migration_id !== "number" || typeof row.name !== "string") {
            throw new TypeError("Invalid migration receipt");
          }
          return { id: row.migration_id, name: row.name };
        });
    };
    const recorded = {
      upstream: read("effect_sql_migrations") ?? [],
      federation: read("federation_sql_migrations"),
    };
    // Preserve the more specific receipt diagnostic when the ledger already identifies the fork.
    if (incompatibleSchema(tables, recorded) && migrationAdmissionProblems(recorded).length === 0)
      return null;
    return recorded;
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {
      // A read-only handle has nothing to flush; the result above already stands.
    }
  }
}

/** A missing or new database records none. A database that cannot be read has unknown history. */
export function recordedMigrations(databasePath: string) {
  const recorded = readRecordedMigrations(databasePath);
  return recorded === undefined ? emptyHistory : recorded;
}

export function recordedStartupMigrations(databasePath: string) {
  const recorded = readRecordedMigrations(databasePath);
  if (recorded !== undefined) return recorded;
  if (NodePath.basename(databasePath) === "statev2.sqlite") {
    return recordedMigrations(NodePath.join(NodePath.dirname(databasePath), "state.sqlite"));
  }
  return emptyHistory;
}

/** Highest migration the database holds once this build's startup migrations have run. A newer
 * build may have recorded more than this build knows. Undefined when the database is unreadable. */
export function databaseMigrationHead(databasePath: string): number | undefined {
  const recorded = recordedMigrations(databasePath);
  if (recorded === null || migrationAdmissionProblems(recorded, BUILD_MIGRATION_HEAD).length > 0)
    return undefined;
  return isLegacyFederationHistory(recorded)
    ? BUILD_MIGRATION_HEAD
    : Math.max(BUILD_MIGRATION_HEAD, ...recorded.upstream.map(({ id }) => id));
}
