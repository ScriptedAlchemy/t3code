import policyWorkKeys from "./FederationMigrations/141_ThreadPolicyWorkKeys.ts";
import policyContinuations from "./FederationMigrations/140_ThreadPolicyContinuations.ts";
import policyCommands from "./FederationMigrations/139_ThreadPolicyCommands.ts";
import policyBindings from "./FederationMigrations/138_ThreadPolicyBindings.ts";
import contextDeliveries from "./FederationMigrations/137_FeatureContextDeliveries.ts";
import finalizations from "./FederationMigrations/136_FeatureFinalizationContributions.ts";
import domainTransactions from "./FederationMigrations/135_FeatureDomainTransactions.ts";
import featureState from "./FederationMigrations/134_FeaturePluginState.ts";
import { federationEntries, federationManifest } from "./FederationMigrations.ts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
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

import { BUILD_MIGRATION_HEAD, migrationManifest, runMigrations } from "./Migrations.ts";

const v2Migrations = [...migrationManifest.filter(([id]) => id >= 55), ...federationManifest];
const newerMigrationId = BUILD_MIGRATION_HEAD + 1;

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

describe("runMigrations", () => {
  it.effect.each([false, true])(
    "preserves mixed-ledger data and receipts (refresh recorded: %s)",
    (refresh) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: refresh ? 134 : 133 });
        if (refresh)
          yield* sql`UPDATE effect_sql_migrations SET migration_id=154, created_at='old-refresh' WHERE migration_id=134`;
        yield* featureState;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id,name,created_at) VALUES (134,'FeaturePluginState','old-state')`;
        yield* sql`INSERT INTO plugin_feature_state (namespace,plugin_id,schema_version,value_json) VALUES ('example','test',1,'{}')`;
        yield* runMigrations();
        assert.deepStrictEqual(yield* history, migrationManifest);
        assert.deepStrictEqual(
          yield* sql`SELECT created_at FROM federation_sql_migrations WHERE migration_id=134`,
          [{ created_at: "old-state" }],
        );
        if (refresh)
          assert.deepStrictEqual(
            yield* sql`SELECT created_at FROM effect_sql_migrations WHERE migration_id=134`,
            [{ created_at: "old-refresh" }],
          );
        assert.deepStrictEqual(yield* sql`SELECT value_json FROM plugin_feature_state`, [
          { value_json: "{}" },
        ]);
        assert.deepStrictEqual(yield* runMigrations(), []);
        yield* sql`UPDATE federation_sql_migrations SET name='Unknown' WHERE migration_id=134`;
        assert.include((yield* Effect.flip(runMigrations())).message, "134_Unknown");
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("retains legacy domain command receipts across the upstream 135 collision", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 134 });
      yield* sql`UPDATE effect_sql_migrations SET migration_id=154 WHERE migration_id=134`;
      yield* featureState;
      yield* domainTransactions;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id,name) VALUES (134,'FeaturePluginState'),(135,'FeatureDomainTransactions')`;
      yield* sql`INSERT INTO plugin_domain_commands VALUES ('example','domain','command','{"ok":true}')`;
      yield* runMigrations();
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM federation_sql_migrations WHERE migration_id=135`,
        [{ name: "FeatureDomainTransactions" }],
      );
      assert.deepStrictEqual(yield* sql`SELECT receipt_json FROM plugin_domain_commands`, [
        { receipt_json: '{"ok":true}' },
      ]);
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("preserves legacy federation receipts across overlapping upstream migrations", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 134 });
      yield* sql`UPDATE effect_sql_migrations SET migration_id=154 WHERE migration_id=134`;
      yield* featureState;
      yield* domainTransactions;
      yield* finalizations;
      yield* contextDeliveries;
      yield* policyBindings;
      yield* policyCommands;
      yield* policyContinuations;
      yield* policyWorkKeys;
      yield* sql`INSERT INTO plugin_thread_policy_work_keys VALUES
        ('thread','task','plugin','domain','kind','1',1,'key','child','run')`;
      yield* sql`INSERT INTO plugin_thread_policy_stop_fences VALUES ('thread',7)`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
        VALUES ('thread','project','Thread','codex','full-access','default','created','updated','{}')`;
      yield* sql`INSERT INTO orchestration_command_receipts
        (command_id,aggregate_kind,aggregate_id,command_type,accepted_at,result_sequence,status)
        VALUES ('rebind','thread','thread','thread.policy.rebind','created',1,'accepted')`;
      yield* sql`INSERT INTO orchestration_v2_thread_policy_commands
        VALUES ('rebind','thread','{"expectedBindingRevision":1}','{"status":"committed"}')`;
      yield* sql`INSERT INTO plugin_context_deliveries VALUES
        ('delivery','request','environment','project','thread','{"providerThreadId":"provider-thread"}','[]','digest','accepted','created','updated')`;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id,name) VALUES
        (134,'FeaturePluginState'),(135,'FeatureDomainTransactions'),(136,'FeatureFinalizationContributions'),
        (137,'FeatureContextDeliveries'),(138,'ThreadPolicyBindings'),
        (139,'ThreadPolicyCommands'),(140,'ThreadPolicyContinuations'),(141,'ThreadPolicyWorkKeys')`;
      yield* sql`INSERT INTO plugin_finalization_definitions VALUES ('plugin','score',1,'release','{}',1)`;
      yield* sql`INSERT INTO plugin_finalization_receipts VALUES
        ('plugin','score',1,'thread','run','terminal','task','{}')`;
      for (const [id, name, load] of federationEntries) {
        if (id < 142 || id > 148) continue;
        yield* (yield* Effect.promise(load)).default;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${id}, ${name})`;
      }
      yield* runMigrations();
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM federation_sql_migrations WHERE migration_id=136`,
        [{ name: "FeatureFinalizationContributions" }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM federation_sql_migrations WHERE migration_id=139`,
        [{ name: "ThreadPolicyCommands" }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM federation_sql_migrations WHERE migration_id=140`,
        [{ name: "ThreadPolicyContinuations" }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM federation_sql_migrations WHERE migration_id=141`,
        [{ name: "ThreadPolicyWorkKeys" }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM federation_sql_migrations WHERE migration_id=146`,
        [{ name: "ThreadRoutingCoordinators" }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM federation_sql_migrations WHERE migration_id=147`,
        [{ name: "FeatureProjectCollections" }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM effect_sql_migrations WHERE migration_id=147`,
        [{ name: "WorkflowStepThreadIndex" }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM federation_sql_migrations WHERE migration_id=148`,
        [{ name: "ThreadProjectEvidenceIndex" }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM effect_sql_migrations WHERE migration_id=148`,
        [{ name: "HomeWidgets" }],
      );
      const addCoordinator = (runId: string, ordinal: number) => sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
        VALUES (${runId},'thread',${ordinal},'codex','running','created','{"routingCoordinator":{"childRunId":"child"}}')`;
      yield* addCoordinator("first", 1);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(addCoordinator("duplicate", 2))));
      assert.deepStrictEqual(
        yield* sql`SELECT child_thread_id,run_id FROM plugin_thread_policy_work_keys WHERE key='key'`,
        [{ child_thread_id: "child", run_id: "run" }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT stopped_run_ordinal FROM plugin_thread_policy_stop_fences WHERE thread_id='thread'`,
        [{ stopped_run_ordinal: 7 }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT request_json,outcome_json FROM orchestration_v2_thread_policy_commands WHERE command_id='rebind'`,
        [{ request_json: '{"expectedBindingRevision":1}', outcome_json: '{"status":"committed"}' }],
      );
      assert.deepStrictEqual(yield* sql`SELECT status FROM plugin_context_deliveries`, [
        { status: "accepted" },
      ]);
      assert.deepStrictEqual(yield* sql`SELECT task_id FROM plugin_finalization_receipts`, [
        { task_id: "task" },
      ]);
      assert.deepStrictEqual(yield* runMigrations(), []);
      yield* sql`DROP INDEX idx_orchestration_events_thread_pr_evidence`;
      assert.include((yield* Effect.flip(runMigrations())).message, "project evidence indexes");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rolls back the ledger split when the missing search refresh fails", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 133 });
      yield* featureState;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id,name) VALUES (134,'FeaturePluginState')`;
      yield* sql`DROP TABLE orchestration_v2_projection_messages`;
      const before = yield* history;
      assert.isTrue(Exit.isFailure(yield* Effect.exit(runMigrations())));
      assert.deepStrictEqual(yield* history, before);
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM sqlite_master WHERE name='federation_sql_migrations'`,
        [],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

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
        steps.map((step) => step && { current: step.current, total: step.total }),
        v2Migrations.map((_, index) => ({ current: index + 1, total: v2Migrations.length })),
      );
      assert.isTrue(steps.some((step) => step?.long));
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
          [...migrationManifest.filter(([id]) => id > 84), ...federationManifest],
        );
      }).pipe(Effect.provide(database));

      yield* Effect.gen(function* () {
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(yield* history, migrationManifest);
      }).pipe(Effect.provide(database));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects unknown migrations but permits a lower partial target", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      const failure = yield* Effect.flip(runMigrations());
      assert.equal(failure._tag, "MigrationError");
      assert.include(failure.message, `${newerMigrationId}_NewerV2Migration`);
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
it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "Migrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      migrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
