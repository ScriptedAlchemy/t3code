// @effect-diagnostics nodeBuiltinImport:off - read synchronously by the preflight subprocess and at startup.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { incompatibleSchema, migrationAdmissionProblems, migrationManifest } from "./Migrations.ts";

export const BUILD_MIGRATION_HEAD = Math.max(...migrationManifest.map(([id]) => id));

function readRecordedMigrations(
  databasePath: string,
): ReadonlyArray<{ readonly id: number; readonly name: string }> | null | undefined {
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
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => ({ name: String(row.name) }));
    const recorded = tables.some(({ name }) => name.toLowerCase() === "effect_sql_migrations")
      ? db
          .prepare("SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id")
          .all()
          .map((row) => ({ id: Number(row.migration_id), name: String(row.name) }))
      : [];
    // Preserve the more specific receipt diagnostic when the ledger already identifies the fork.
    if (
      incompatibleSchema(tables, recorded.length > 0) &&
      migrationAdmissionProblems(recorded).length === 0
    )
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
  return recorded === undefined ? [] : recorded;
}

export function recordedStartupMigrations(databasePath: string) {
  const recorded = readRecordedMigrations(databasePath);
  if (recorded !== undefined) return recorded;
  if (NodePath.basename(databasePath) === "statev2.sqlite") {
    return recordedMigrations(NodePath.join(NodePath.dirname(databasePath), "state.sqlite"));
  }
  return [];
}

/** Highest migration the database holds once this build's startup migrations have run. A newer
 * build may have recorded more than this build knows. Undefined when the database is unreadable. */
export function databaseMigrationHead(databasePath: string): number | undefined {
  const recorded = recordedMigrations(databasePath);
  return recorded === null
    ? undefined
    : Math.max(BUILD_MIGRATION_HEAD, ...recorded.map(({ id }) => id));
}
