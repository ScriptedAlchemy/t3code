import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { BUILD_MIGRATION_HEAD, runMigrations } from "../Migrations.ts";

const owner = {
  pluginId: "example/thread-child-work",
  domainId: "review",
  kindLocalId: "review",
  kindContractVersion: "1",
  bindingRevision: 3,
  key: "review",
};

const legacyPolicyWork = (key: string, taskId: string, commandId: string) => ({
  parentThreadId: "parent",
  parentRunId: "parent-run",
  taskId,
  owner,
  key,
  commandId,
  queuedOrdinal: 0,
  origin: "create",
});

// appendAgentEvents stores the run itself as payload_json, not a wrapper around it.
const runCreatedPayload = (id: string, threadId: string, policyWork: object | null) => ({
  id,
  threadId,
  status: "running",
  userMessageId: `message:legacy:${id}`,
  ...(policyWork === null ? {} : { policyWork }),
});

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("141_ThreadPolicyWorkKeys", (it) => {
  it.effect(
    "backfills released key reservations from retained creation events and ignores ordinary runs",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD });
        const events = [
          ["legacy-initial", "child-a", legacyPolicyWork("initial", "task-a", "create-a")],
          ["legacy-follow-up", "child-b", legacyPolicyWork("follow-up", "task-b", "enqueue-b")],
          ["ordinary", "child-c", null],
        ] as const;
        for (const [id, threadId, policyWork] of events) {
          yield* sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
            command_id, actor_kind, payload_json, metadata_json
          ) VALUES (
            ${`event:${id}`}, 'thread', ${threadId}, 1, 'run.created', '2026-11-29T00:00:00.000Z',
            ${`command:${id}`}, 'user', ${JSON.stringify(runCreatedPayload(id, threadId, policyWork))}, '{}'
          )
        `;
        }
        yield* runMigrations();
        const rows = yield* sql<{
          parent_thread_id: string;
          task_id: string;
          binding_revision: number;
          key: string;
          child_thread_id: string;
          run_id: string;
        }>`
          SELECT parent_thread_id, task_id, binding_revision, key, child_thread_id, run_id
          FROM plugin_thread_policy_work_keys ORDER BY key
        `;
        assert.deepEqual(rows, [
          {
            parent_thread_id: "parent",
            task_id: "task-b",
            binding_revision: 3,
            key: "follow-up",
            child_thread_id: "child-b",
            run_id: "legacy-follow-up",
          },
          {
            parent_thread_id: "parent",
            task_id: "task-a",
            binding_revision: 3,
            key: "initial",
            child_thread_id: "child-a",
            run_id: "legacy-initial",
          },
        ]);
      }),
  );
});
