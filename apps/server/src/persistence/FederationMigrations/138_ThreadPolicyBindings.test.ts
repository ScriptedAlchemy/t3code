import { assert, it } from "@effect/vitest";
import { BUILTIN_CHAT_POLICY_BINDING } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("138_ThreadPolicyBindings", (it) => {
  it.effect(
    "backfills ordinary threads while preserving selected bindings and excluding tombstones from history",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toFederationMigrationInclusive: 137 });
        const selected = {
          kind: { pluginId: "fixture.workflow", localId: "review", contractVersion: "1" },
          configVersion: 2,
          config: { threshold: 7 },
          revision: 4,
        };
        for (const [id, payload, deletedAt] of [
          ["ordinary", { title: "Existing conversation" }, null],
          ["selected", { policyBinding: selected }, null],
          ["deleted", {}, "2026-11-30T00:00:00.000Z"],
        ] as const) {
          yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, deleted_at, payload_json
          ) VALUES (${id}, 'project', ${id}, 'codex', 'full-access', 'default',
            '2026-11-29T00:00:00.000Z', '2026-11-30T00:00:00.000Z', ${deletedAt}, ${JSON.stringify(payload)})
        `;
        }
        yield* runMigrations({ toFederationMigrationInclusive: 138 });
        const rows = yield* sql<{ thread_id: string; binding_json: string }>`
        SELECT thread_id, json_extract(payload_json, '$.policyBinding') AS binding_json
        FROM orchestration_v2_projection_threads ORDER BY thread_id
      `;
        assert.deepEqual(
          rows.map((row) => [row.thread_id, JSON.parse(row.binding_json)]),
          [
            ["deleted", BUILTIN_CHAT_POLICY_BINDING],
            ["ordinary", BUILTIN_CHAT_POLICY_BINDING],
            ["selected", selected],
          ],
        );
        assert.deepEqual(
          yield* sql`SELECT thread_id, revision, selected_at FROM orchestration_v2_thread_policy_history ORDER BY thread_id`,
          [
            { thread_id: "ordinary", revision: 1, selected_at: "2026-11-29T00:00:00.000Z" },
            { thread_id: "selected", revision: 4, selected_at: "2026-11-29T00:00:00.000Z" },
          ],
        );
        yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = 'selected'`;
        assert.deepEqual(yield* sql`SELECT thread_id FROM orchestration_v2_thread_policy_history`, [
          { thread_id: "ordinary" },
        ]);
      }),
  );
});
