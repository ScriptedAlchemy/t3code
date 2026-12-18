import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  legacyThrough154,
  migrateFederationThrough,
} from "../../../testkit/FederationMigrationFixtures.ts";
import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("151_ProviderThreadMetadata", (it) => {
  it.effect("repairs active provider pointers on a database migrated through 150", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-12-12T00:00:00.000Z";
      yield* migrateFederationThrough(150);
      const ledger = sql`SELECT migration_id, name FROM federation_sql_migrations
        ORDER BY migration_id DESC LIMIT 1`;
      assert.deepEqual(yield* ledger, [{ migration_id: 150, name: "ExecutionEvidenceOwners" }]);

      for (const [id, providerId, ownerId] of [
        ["direct", "direct-provider", "direct"],
        ["moved", "moved-provider", "direct"],
        ["node-owned", "node-provider", null],
      ] as const) {
        yield* sql`INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, payload_json)
          VALUES (${id}, 'project', 'Thread', 'fixture', 'approval-required', 'default',
            ${providerId}, ${now}, ${now}, ${JSON.stringify({ activeProviderThreadId: providerId })})`;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, evidence_owner_thread_id, provider, status, updated_at, payload_json)
          VALUES (${providerId}, ${ownerId}, ${ownerId ?? id}, 'fixture', 'idle', ${now}, '{}')`;
      }
      yield* sql`INSERT INTO orchestration_v2_execution_evidence_changes (thread_id, sequence)
        VALUES ('moved', 42)`;

      const migration = migrateFederationThrough(151);
      const rollback = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* migration;
            return yield* Effect.fail("rollback");
          }),
        )
        .pipe(Effect.flip);
      assert.equal(rollback, "rollback");
      assert.deepEqual(yield* ledger, [{ migration_id: 150, name: "ExecutionEvidenceOwners" }]);
      assert.deepEqual(
        yield* sql`SELECT active_provider_thread_id AS selected
          FROM orchestration_v2_projection_threads WHERE thread_id = 'moved'`,
        [{ selected: "moved-provider" }],
      );

      yield* migration;
      yield* migration;
      assert.deepEqual(yield* ledger, [{ migration_id: 151, name: "ProviderThreadMetadata" }]);
      assert.deepEqual(
        yield* sql`SELECT thread_id, active_provider_thread_id AS indexed,
          json_extract(payload_json, '$.activeProviderThreadId') AS serialized, updated_at
          FROM orchestration_v2_projection_threads ORDER BY thread_id`,
        [
          {
            thread_id: "direct",
            indexed: "direct-provider",
            serialized: "direct-provider",
            updated_at: now,
          },
          { thread_id: "moved", indexed: null, serialized: null, updated_at: now },
          { thread_id: "node-owned", indexed: null, serialized: null, updated_at: now },
        ],
      );
      assert.deepEqual(
        yield* sql`SELECT thread_id, sequence, metadata_sequence
          FROM orchestration_v2_execution_evidence_changes`,
        [{ thread_id: "moved", sequence: 42, metadata_sequence: null }],
      );
    }),
  );
});

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("retained provider metadata", (it) => {
  it.effect(
    "restores both owners' transfer revisions without promoting later execution-only activity",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* legacyThrough154;
        const now = "2026-12-12T00:00:00.000Z";
        for (const [id, pointer] of [
          ["a", "p"],
          ["b", "p"],
          ["c", null],
          ["late", "child"],
        ] as const) {
          yield* sql`INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, payload_json)
          VALUES (${id}, 'project', 'Thread', 'fixture', 'approval-required', 'default',
            ${pointer}, ${now}, ${now}, ${JSON.stringify({ activeProviderThreadId: pointer })})`;
        }
        yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
        (provider_thread_id, thread_id, evidence_owner_thread_id, provider, status, updated_at, payload_json)
        VALUES ('p', 'b', 'b', 'fixture', 'idle', ${now}, '{}'),
          ('child', NULL, 'late', 'fixture', 'idle', ${now}, '{}')`;
        for (const [sequence, owner] of [
          [10, "a"],
          [11, "b"],
        ] as const) {
          yield* sql`INSERT INTO orchestration_events
          (sequence, event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
            actor_kind, payload_json, metadata_json, application_event_version)
          VALUES (${sequence}, ${"transfer-" + sequence}, 'thread', 'c', ${sequence}, 'provider-thread.updated',
            ${now}, 'server', ${JSON.stringify({ id: "p", appThreadId: owner, status: "idle" })}, '{}', 2)`;
        }
        yield* sql`INSERT INTO orchestration_events
          (sequence, event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
            actor_kind, payload_json, metadata_json, application_event_version)
          VALUES (15, 'select', 'thread', 'late', 1, 'thread.created', ${now}, 'server',
            '{"id":"late","activeProviderThreadId":"child"}', '{}', 2),
            (16, 'unresolved', 'thread', 'c', 16, 'provider-thread.updated', ${now}, 'server',
            '{"id":"child","appThreadId":null,"ownerNodeId":"node"}', '{}', 2),
            (17, 'resolve', 'thread', 'c', 17, 'node.updated', ${now}, 'server',
            '{"id":"node","threadId":"late"}', '{}', 2),
            (18, 'queued', 'thread', 'c', 18, 'provider-thread.updated', ${now}, 'server',
            '{"id":"placeholder","appThreadId":"b","status":"not_loaded"}', '{}', 2)`;
        yield* sql`INSERT INTO orchestration_v2_execution_evidence_changes (thread_id, sequence)
        VALUES ('a', 13), ('b', 18), ('c', 14)`;
        yield* runMigrations();
        assert.deepEqual(
          yield* sql`SELECT migration_id, name FROM federation_sql_migrations WHERE migration_id >= 154`,
          [{ migration_id: 155, name: "RestoreProviderMetadataRevisions" }],
        );
        assert.deepEqual(
          yield* sql`SELECT name FROM effect_sql_migrations WHERE migration_id = 134`,
          [{ name: "RefreshLinkLabelSearchText" }],
        );
        assert.deepEqual(
          yield* sql`SELECT thread_id, sequence, metadata_sequence FROM orchestration_v2_execution_evidence_changes ORDER BY thread_id`,
          [
            { thread_id: "a", sequence: 13, metadata_sequence: 11 },
            { thread_id: "b", sequence: 18, metadata_sequence: 11 },
            { thread_id: "c", sequence: 14, metadata_sequence: null },
            { thread_id: "late", sequence: 17, metadata_sequence: 17 },
          ],
        );
        assert.deepEqual(
          yield* sql`SELECT active_provider_thread_id AS indexed,
        json_extract(payload_json, '$.activeProviderThreadId') AS serialized
        FROM orchestration_v2_projection_threads WHERE thread_id IN ('a', 'late') ORDER BY thread_id`,
          [
            { indexed: null, serialized: null },
            { indexed: null, serialized: null },
          ],
        );
      }),
  );
});
