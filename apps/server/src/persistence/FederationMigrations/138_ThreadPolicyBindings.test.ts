import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { federationManifest } from "../FederationMigrations.ts";
import { checkMigrations, runMigrations } from "../Migrations.ts";

const at = "2026-12-01T00:00:00.000Z";

it.effect("fills 138 on an install whose federation ledger already recorded later ids", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    // A build that shipped without 138 recorded 143 and later on top of 137.
    yield* sql`DELETE FROM federation_sql_migrations WHERE migration_id = 138`;
    yield* sql`DROP TABLE orchestration_v2_thread_policy_history`;
    for (const [id, deleted] of [
      ["thread-live", null],
      ["thread-deleted", at],
    ] as const) {
      yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (${id}, 'project-1', ${id}, 'codex', 'full-access', 'default', ${at}, ${at},
            NULL, ${deleted}, '{}')
        `;
    }

    const { pendingFederation } = yield* checkMigrations();
    assert.deepEqual(
      pendingFederation.map(([id, name]) => [id, name]),
      [[138, "ThreadPolicyBindings"]],
    );
    assert.deepEqual(yield* runMigrations(), [[138, "ThreadPolicyBindings"]]);

    const ledger = yield* sql<{ readonly id: number }>`
        SELECT migration_id AS id FROM federation_sql_migrations ORDER BY migration_id`;
    assert.deepEqual(
      ledger.map(({ id }) => id),
      federationManifest.map(([id]) => id),
    );
    const builtin = { pluginId: "t3.chat", localId: "chat", contractVersion: "1" };
    const threads = yield* sql<{ readonly id: string; readonly binding: string }>`
        SELECT thread_id AS id, json_extract(payload_json, '$.policyBinding') AS binding
        FROM orchestration_v2_projection_threads ORDER BY thread_id`;
    assert.deepEqual(
      threads.map(({ id, binding }) => [id, JSON.parse(binding)]),
      [
        ["thread-deleted", { kind: builtin, configVersion: 1, config: {}, revision: 1 }],
        ["thread-live", { kind: builtin, configVersion: 1, config: {}, revision: 1 }],
      ],
    );
    assert.deepEqual(
      yield* sql`SELECT thread_id, revision, selected_at FROM orchestration_v2_thread_policy_history`,
      [{ thread_id: "thread-live", revision: 1, selected_at: at }],
    );
    assert.deepEqual(yield* runMigrations(), []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
