// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import type * as NodeWorkerThreads from "node:worker_threads";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { runServicePreflight } from "../cloud/servicePreflight.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "../cloud/serviceProtocol.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { migrationManifest, runMigrations } from "./Migrations.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const workerData = vi.hoisted((): Array<unknown> => []);

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  class RecordedWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args);
      workerData.push(args[1]?.workerData);
    }
  }
  return { ...actual, Worker: RecordedWorker };
});

it.effect("upgrades an existing database on a read-write worker connection", () => {
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-sqlite-upgrade-"));
  const dbPath = NodePath.join(tempDir, "state.sqlite");

  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL;`;
      yield* runMigrations({ toMigrationInclusive: 81 });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
    const startedBefore = workerData.length;

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        rows.map((row) => [row.migration_id, row.name] as const),
        migrationManifest,
      );
    }).pipe(
      Effect.provide(
        SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer)),
      ),
    );
    assert.deepInclude(workerData.slice(startedBefore), {
      filename: dbPath,
      readOnly: false,
      requireWal: false,
      allowExtension: false,
      prepareCacheSize: 200,
    });
  }).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
  );
});

const ownT3Home = Effect.fn(function* () {
  const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
  // An empty home, so no boot service installed on this machine is read.
  const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  yield* ServerOwnership.acquireServerOwnership(serverRuntimeStatePath).pipe(
    Effect.provide(ProcessRunner.layer),
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.Environment, {}),
  );
});

const migrateTo = (toMigrationInclusive?: number) =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    yield* runMigrations({ toMigrationInclusive }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
    );
  });

const latestRecordedMigrationId = Effect.gen(function* () {
  const { dbPath } = yield* ServerConfig.ServerConfig;
  const rows = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly id: number }>`
      SELECT MAX(migration_id) AS id FROM effect_sql_migrations
    `;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
  return rows[0]?.id;
});

const layerT3Home = ServerConfig.layerTest(process.cwd(), { prefix: "t3-sqlite-cli-" });

it.layer(NodeServices.layer)("fork database admission", (it) => {
  it.effect.each([
    "UPDATE federation_sql_migrations SET name = 'Wrong' WHERE migration_id = 135",
    "DELETE FROM federation_sql_migrations WHERE migration_id = 135",
    "INSERT INTO federation_sql_migrations (migration_id, name) VALUES (154, 'RefreshLinkLabelSearchText')",
    "DROP TABLE federation_sql_migrations",
    "UPDATE effect_sql_migrations SET name = 'FeaturePluginState' WHERE migration_id = 134",
  ])("rejects conflicting federation receipts before writing after %s", (damage) =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      yield* migrateTo();
      const db = new NodeSqlite.DatabaseSync(dbPath);
      try {
        db.exec(damage);
      } finally {
        db.close();
      }
      const original = NodeFS.readFileSync(dbPath);
      assert.equal(
        runServicePreflight({ databasePath: dbPath, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL })
          .status,
        "blocked",
      );
      yield* Effect.flip(Effect.void.pipe(Effect.provide(SqlitePersistence.layerConfig)));
      assert.deepEqual(NodeFS.readFileSync(dbPath), original);
      assert.isFalse(NodeFS.existsSync(dbPath + "-wal"));
    }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect("blocks a populated profile whose migration ledger was lost", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      yield* migrateTo(54);
      const database = new NodeSqlite.DatabaseSync(dbPath);
      try {
        database.exec("DROP TABLE effect_sql_migrations");
      } finally {
        database.close();
      }
      const original = NodeFS.readFileSync(dbPath);
      assert.equal(
        runServicePreflight({
          databasePath: dbPath,
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        }).status,
        "blocked",
      );
      const failure = yield* Effect.flip(
        Effect.void.pipe(Effect.provide(SqlitePersistence.layerConfig)),
      );
      assert.include(String(failure), "orchestration schema without a migration history");
      assert.deepEqual(NodeFS.readFileSync(dbPath), original);
    }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect.each(["truncated", "no-ledger", "duplicate-first", "duplicate-last"] as const)(
    "refuses damaged %s history before changing the database",
    (scenario) =>
      Effect.gen(function* () {
        const { dbPath } = yield* ServerConfig.ServerConfig;
        if (scenario !== "no-ledger") yield* migrateTo(67);
        const db = new NodeSqlite.DatabaseSync(dbPath);
        try {
          if (scenario === "truncated" || scenario === "no-ledger") {
            db.exec(
              "CREATE TABLE project_knowledge_facts(id TEXT PRIMARY KEY); INSERT INTO project_knowledge_facts VALUES ('kept')",
            );
          } else {
            db.exec(
              "ALTER TABLE effect_sql_migrations RENAME TO old; CREATE TABLE effect_sql_migrations AS SELECT * FROM old WHERE 0",
            );
            const conflict =
              "INSERT INTO effect_sql_migrations (migration_id, name) VALUES (66, 'OtherProduct')";
            if (scenario === "duplicate-first") db.exec(conflict);
            db.exec("INSERT INTO effect_sql_migrations SELECT * FROM old; DROP TABLE old");
            if (scenario === "duplicate-last") db.exec(conflict);
          }
        } finally {
          db.close();
        }
        const original = NodeFS.readFileSync(dbPath);
        assert.equal(
          runServicePreflight({ databasePath: dbPath, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL })
            .status,
          "blocked",
        );
        const failure = yield* Effect.flip(
          Effect.void.pipe(Effect.provide(SqlitePersistence.layerConfig)),
        );
        assert.include(
          String(failure),
          scenario.startsWith("duplicate") ? "duplicate migration id" : "fork tables",
        );
        assert.deepEqual(NodeFS.readFileSync(dbPath), original);
        assert.isFalse(NodeFS.existsSync(dbPath + "-wal"));
      }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect.each(["state.sqlite", "statev2.sqlite"])(
    "preserves the incompatible fork file %s across preflight and startup",
    (filename) =>
      Effect.gen(function* () {
        const { dbPath } = yield* ServerConfig.ServerConfig;
        const forkPath = NodePath.join(NodePath.dirname(dbPath), filename);
        yield* runMigrations({ toMigrationInclusive: 67 }).pipe(
          Effect.provide(NodeSqliteClient.layer({ filename: forkPath })),
        );
        const fork = new NodeSqlite.DatabaseSync(forkPath);
        try {
          // The ledgers share IDs 1–67 at the fork and federation reference pins.
          fork.exec(`
            CREATE TABLE project_knowledge_commands (
              command_id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL,
              fact_id TEXT, request_digest TEXT NOT NULL, search_json TEXT
            ) WITHOUT ROWID;
            INSERT INTO project_knowledge_commands VALUES ('command-1', 'project-1', 'fact-1', 'digest', NULL);
            INSERT INTO effect_sql_migrations (migration_id, name) VALUES (68, 'ProjectKnowledge');
          `);
        } finally {
          fork.close();
        }
        const original = NodeFS.readFileSync(forkPath);
        const preflight = runServicePreflight({
          databasePath: dbPath,
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        });
        assert.equal(preflight.status, "blocked");
        if (preflight.status === "blocked") {
          assert.include(preflight.reason, "68_ShellStopRequestIndex (recorded: ProjectKnowledge)");
        }

        for (let attempt = 0; attempt < 2; attempt++) {
          const failure = yield* Effect.flip(
            Effect.void.pipe(Effect.provide(SqlitePersistence.layerConfig)),
          );
          assert.include(String(failure), "68_ShellStopRequestIndex (recorded: ProjectKnowledge)");
          assert.deepEqual(NodeFS.readFileSync(forkPath), original);
          assert.equal(NodeFS.existsSync(dbPath), forkPath === dbPath);
        }
      }).pipe(Effect.provide(layerT3Home)),
  );
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("layerCliConfig", (it) => {
  const head = Math.max(...migrationManifest.map(([id]) => id));
  it.effect.each([head - 1, head])(
    "does not migrate a T3 home a running server owns at upstream %i",
    (recorded) =>
      Effect.gen(function* () {
        yield* migrateTo(recorded);
        yield* ownT3Home();

        const opened = yield* Effect.void.pipe(
          Effect.provide(SqlitePersistence.layerCliConfig),
          Effect.result,
        );

        assert.equal(yield* latestRecordedMigrationId, recorded);
        assert.equal(opened._tag, "Failure");
        if (opened._tag === "Failure") {
          assert.instanceOf(opened.failure, SqlitePersistence.ServerOwnsDatabaseError);
        }
      }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );

  it.effect("opens a current T3 home while a running server owns it", () =>
    Effect.gen(function* () {
      yield* migrateTo();
      yield* ownT3Home();

      yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerCliConfig));
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );
});
