import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import * as Ref from "effect/Ref";
import * as Logger from "effect/Logger";
import * as Console from "effect/Console";
import * as NodeUtil from "node:util";
import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

import { federationMigrationEntries } from "./FederationMigrations.ts";
import { federationMigrationManifest, migrationManifest, runMigrations } from "./Migrations.ts";
import refreshSearch from "./Migrations/134_RefreshLinkLabelSearchText.ts";

const v2Migrations = [
  ...migrationManifest.filter(([id]) => id >= 55),
  ...federationMigrationManifest,
];
const newerMigrationId = Math.max(...migrationManifest.map(([id]) => id)) + 1;

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

const seedLegacyStack = Effect.fn("seedLegacyStack")(function* (head: number) {
  yield* runMigrations({ toMigrationInclusive: 133 });
  const entries = [
    ...federationMigrationEntries,
    [154, "RefreshLinkLabelSearchText", refreshSearch] as const,
  ];
  yield* Migrator.make({})({
    loader: Migrator.fromRecord(
      Object.fromEntries(
        entries
          .filter(([id]) => id <= head)
          .map(([id, name, migration]) => [`${id}_${name}`, migration]),
      ),
    ),
  });
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO plugin_feature_state (namespace, plugin_id) VALUES ('saved', 'plugin')`;
  yield* sql`UPDATE effect_sql_migrations SET created_at = '2026-12-12' WHERE migration_id >= 134`;
});

describe("runMigrations", () => {
  it.effect("refuses to start when another migration took a V2 id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'FutureMainMigration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 54 }), []);
      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: FutureMainMigration)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "installs federation on an upstream database without replacing its search receipt",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 133 });
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (134, 'RefreshLinkLabelSearchText')`;
        const before = yield* history;
        yield* runMigrations();
        assert.deepStrictEqual(yield* history, before);
        assert.deepStrictEqual(
          yield* sql`SELECT name FROM federation_sql_migrations WHERE migration_id = 134`,
          [{ name: "FeaturePluginState" }],
        );
        yield* sql`INSERT INTO plugin_feature_state (namespace, plugin_id) VALUES ('saved', 'plugin')`;
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(yield* sql`SELECT namespace FROM plugin_feature_state`, [
          { namespace: "saved" },
        ]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("stops before federation if SQLite refuses the upstream receipt", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 133 });
      yield* sql`CREATE TRIGGER stop_insert BEFORE INSERT ON effect_sql_migrations
        WHEN NEW.migration_id = 134 BEGIN SELECT RAISE(ABORT, 'stop'); END`;
      const before = yield* history;
      const failure = yield* Effect.flip(runMigrations());
      assert.strictEqual(failure._tag, "MigrationError");
      assert.deepStrictEqual(yield* history, before);
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM sqlite_master WHERE name = 'federation_sql_migrations'`,
        [],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([153, 154, 155])(
    "separates the old stack through %i without replaying receipts",
    (head) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedLegacyStack(head);
        const executed = yield* runMigrations();
        assert.deepStrictEqual(executed, [
          ...(head < 154 ? [[134, "RefreshLinkLabelSearchText"] as const] : []),
          ...federationMigrationManifest.filter(([id]) => id > head),
        ]);
        assert.deepStrictEqual(yield* history, migrationManifest);
        assert.deepStrictEqual(
          yield* sql`SELECT migration_id, name FROM federation_sql_migrations
          WHERE created_at = '2026-12-12' ORDER BY migration_id`,
          federationMigrationManifest
            .filter(([id]) => id <= head)
            .map(([migration_id, name]) => ({ migration_id, name })),
        );
        if (head >= 154) {
          assert.deepStrictEqual(
            yield* sql`SELECT created_at FROM effect_sql_migrations WHERE migration_id = 134`,
            [{ created_at: "2026-12-12" }],
          );
        }
        assert.deepStrictEqual(yield* sql`SELECT namespace FROM plugin_feature_state`, [
          { namespace: "saved" },
        ]);
        yield* sql`PRAGMA query_only = ON`;
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([
    "DELETE FROM effect_sql_migrations WHERE migration_id = 154",
    "UPDATE effect_sql_migrations SET name = 'OtherSearch' WHERE migration_id = 154",
    "INSERT INTO effect_sql_migrations (migration_id, name) VALUES (156, 'FutureMigration')",
  ])("leaves an invalid legacy stack untouched after %s", (damage) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedLegacyStack(155);
      yield* sql.unsafe(damage);
      const before = yield* history;
      const failure = yield* Effect.flip(runMigrations());
      assert.strictEqual("kind" in failure && failure.kind, "BadState");
      assert.deepStrictEqual(yield* history, before);
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM sqlite_master WHERE name = 'federation_sql_migrations'`,
        [],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rolls the receipt move back if a missing search refresh fails", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedLegacyStack(134);
      yield* sql`INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        VALUES ('message', 'thread', 'user', 0, '2026-12-12', '2026-12-12', ${JSON.stringify({ text: String.raw`See [v1\.2](https://example.org)` })})`;
      yield* sql`CREATE TRIGGER fail_refresh BEFORE UPDATE OF search_text ON orchestration_v2_projection_messages
        BEGIN SELECT RAISE(ABORT, 'interrupt refresh'); END`;
      const before = yield* history;
      const failure = yield* Effect.flip(runMigrations());
      assert.strictEqual(failure._tag, "MigrationError");
      assert.deepStrictEqual(yield* history, before);
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM sqlite_master WHERE name = 'federation_sql_migrations'`,
        [],
      );
      yield* sql`DROP TRIGGER fail_refresh`;
      yield* runMigrations();
      assert.deepStrictEqual(
        yield* sql`SELECT search_text FROM orchestration_v2_projection_messages`,
        [{ search_text: "See v1.2" }],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects a missing pre-V2 receipt before writing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 52 });
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 10`;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "10_ProjectionThreadsRuntimeMode (recorded: nothing)");
      assert.deepStrictEqual(yield* history, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects a renamed pre-V2 receipt before writing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 52 });
      yield* sql`
        UPDATE effect_sql_migrations
        SET name = 'UnknownIdentity'
        WHERE migration_id = 11
      `;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(
        String(exit),
        "11_OrchestrationThreadCreatedRuntimeMode (recorded: UnknownIdentity)",
      );
      assert.deepStrictEqual(yield* history, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("accepts the historical site-local summary receipt in slot 41", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 40 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (41, 'ThreadSummaryTimeline')
      `;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 41 }), []);
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM effect_sql_migrations WHERE migration_id = 41`,
        [{ name: "ThreadSummaryTimeline" }],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database at exactly 54, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const loggedSteps: Array<Progress | null> = [];
      let output = "";
      const pretty = Logger.consolePretty({ mode: "tty", colors: false });
      const logger = Logger.make((options) => {
        pretty.log(options);
        if (String(options.message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
          steps.push(Ref.getUnsafe(current));
          loggedSteps.push(databaseMigrationProgress(output.slice(-4_000)));
        }
      });
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args) => {
              output += `${NodeUtil.format(...args)}\n`;
            },
          }),
        ),
        v2Migrations,
      );
      assert.deepStrictEqual(
        steps,
        v2Migrations.map((_, index) => ({ current: index + 1, total: v2Migrations.length })),
      );
      assert.deepStrictEqual(loggedSteps, steps);
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
        [],
      );
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("resumes a file-backed migration after a failure rolled back the unfinished step", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-migration-resume-" });
      const database = NodeSqliteClient.layer({ filename: path.join(directory, "statev2.sqlite") });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 81 });
        yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

        const current = yield* Ref.make<Progress | null>(null);
        const exit = yield* Effect.exit(
          runMigrations().pipe(
            Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          ),
        );
        assert.isTrue(Exit.isFailure(exit));
        assert.isNull(yield* Ref.get(current));
      }).pipe(Effect.provide(database));

      yield* Effect.gen(function* () {
        assert.deepStrictEqual(
          yield* history,
          migrationManifest.filter(([id]) => id <= 84),
        );
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DROP TABLE orchestration_v2_projection_turn_item_counts`;
        assert.deepStrictEqual(
          yield* runMigrations(),
          v2Migrations.filter(([id]) => id > 84),
        );
      }).pipe(Effect.provide(database));

      yield* Effect.gen(function* () {
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(yield* history, migrationManifest);
      }).pipe(Effect.provide(database));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses an unknown future migration before writing", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), `${newerMigrationId}_NewerV2Migration (unknown to this build)`);
      assert.deepStrictEqual(yield* history, before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("strips image bytes stored before #49136 from tool rows with a viewedImagePath", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 131 });
      const data = "iVBORw0KGgo".padEnd(4096, "A");
      const payload = {
        id: "item-read",
        threadId: "thread-1",
        type: "dynamic_tool",
        status: "completed",
        toolName: "Read",
        viewedImagePath: "/repo/shot.png",
        input: { file_path: "/repo/shot.png" },
        output: {
          content: [{ type: "image", source: { type: "base64", data, media_type: "image/png" } }],
          structuredContent: { type: "image", file: { type: "image/png", sizeBytes: 3072 } },
        },
      };
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES (
          'item-read', 'thread-1', 1, 'dynamic_tool', 'completed',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify(payload)}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
          application_event_version
        )
        VALUES (
          'event-read', 'thread', 'thread-1', 0, 'turn-item.updated', '2026-12-01T00:00:00.000Z',
          NULL, NULL, NULL, 'provider', ${JSON.stringify(payload)}, '{}', 2
        )
      `;

      yield* runMigrations();

      const [row] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = 'item-read'
      `;
      const source = JSON.parse(row!.payload_json).output.content[0].source;
      assert.isUndefined(source.data);
      assert.strictEqual(source.sizeBytes, 3072);
      const [event] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE event_id = 'event-read'
      `;
      assert.deepStrictEqual(JSON.parse(event!.payload_json), JSON.parse(row!.payload_json));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

// The npm launcher reads the highest migration id from these file names.
it.effect.each([
  ["Migrations", migrationManifest],
  ["FederationMigrations", federationMigrationManifest],
] as const)("registers every migration file in %s", ([directory, manifest]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, directory);
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      manifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
