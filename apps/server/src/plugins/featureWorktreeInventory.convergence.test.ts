import { assert, it } from "effect-rstest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { readProjectWorktrees, type WorktreeRow } from "./featureWorktreeInventory.ts";

const projectId = ProjectId.make("project-1");
const at = "2026-12-01T00:00:00.000Z";
const pagingIds = ["t-30", "t-10", "t-50", "t-20", "t-40"];

const insertThread = Effect.fn("insertThread")(function* (input: {
  readonly id: string;
  readonly project?: ProjectId;
  readonly archived?: boolean;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, archived_at, deleted_at, payload_json
    ) VALUES (
      ${input.id}, ${input.project ?? projectId}, ${input.id}, 'codex', 'full-access', 'default',
      ${at}, ${at}, ${input.archived ? at : null}, NULL,
      ${JSON.stringify({ worktreePath: `/w/${input.id}`, branch: input.id })}
    )
  `;
});

const scanAll = Effect.fn("scanAll")(function* (
  project: ProjectId,
  limit: number,
  afterThreadId?: ThreadId,
) {
  const rows: WorktreeRow[] = [];
  while (true) {
    const page = yield* readProjectWorktrees(project, {
      limit,
      ...(afterThreadId === undefined ? {} : { afterThreadId }),
    });
    rows.push(...page.rows);
    if (page.complete) return rows;
    const { nextThreadId } = page;
    assert.isDefined(nextThreadId);
    assert.isTrue(afterThreadId === undefined || nextThreadId > afterThreadId);
    afterThreadId = nextThreadId;
  }
});

const selectCurrentWorktrees = Effect.fn("selectCurrentWorktrees")(function* (project: ProjectId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly thread_id: string;
    readonly worktree_path: string | null;
    readonly branch: string | null;
    readonly archived_at: string | null;
  }>`
    SELECT thread_id, json_extract(payload_json, '$.worktreePath') AS worktree_path,
           json_extract(payload_json, '$.branch') AS branch, archived_at
    FROM orchestration_v2_projection_threads
    WHERE project_id = ${project} AND deleted_at IS NULL
    ORDER BY thread_id
  `;
  return rows.map((row) => ({
    threadId: ThreadId.make(row.thread_id),
    worktreePath: row.worktree_path,
    branch: row.branch,
    archived: row.archived_at !== null,
  }));
});

it.effect("converges on the current projection after offline edits and event pruning", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const id of ["t-04", "t-02", "t-05", "t-03", "t-01"]) yield* insertThread({ id });
    yield* insertThread({ id: "t-06", archived: true });
    yield* insertThread({ id: "t-07", project: ProjectId.make("project-2") });
    yield* sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
        actor_kind, payload_json, metadata_json, application_event_version
      )
      SELECT 'event:t-01:checkout', 'thread', thread_id, 0, 'thread.metadata-updated', ${at},
             'server', payload_json, '{"applicationEventVersion":2}', 2
      FROM orchestration_v2_projection_threads WHERE thread_id = 't-01'
    `;

    assert.deepStrictEqual(yield* scanAll(projectId, 2), yield* selectCurrentWorktrees(projectId));

    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = ${JSON.stringify({ worktreePath: "/w/t-01-moved", branch: "renamed" })}
      WHERE thread_id = 't-01'
    `;
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${at} WHERE thread_id = 't-02'`;
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${at} WHERE thread_id = 't-03'`;
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = 't-06'`;
    yield* insertThread({ id: "t-00" });
    const pruned = yield* sql`
      DELETE FROM orchestration_events WHERE event_id = 'event:t-01:checkout' RETURNING event_id
    `;
    assert.lengthOf(pruned, 1);

    const rescanned = yield* scanAll(projectId, 2);
    assert.deepStrictEqual(rescanned, yield* selectCurrentWorktrees(projectId));
    assert.strictEqual(new Set(rescanned.map((row) => row.threadId)).size, rescanned.length);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("resumes after a deleted cursor without returning a new thread before it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const id of pagingIds) yield* insertThread({ id });

    const { nextThreadId: cursor } = yield* readProjectWorktrees(projectId, { limit: 2 });
    assert.isDefined(cursor);
    assert.strictEqual(cursor, "t-20");
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${at} WHERE thread_id = ${cursor}`;
    yield* insertThread({ id: "t-15" });

    const rest = yield* scanAll(projectId, 2, cursor);
    assert.deepStrictEqual(
      rest.map((row) => row.threadId),
      ["t-30", "t-40", "t-50"],
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("returns a thread inserted after the cursor exactly once in the remaining pages", () =>
  Effect.gen(function* () {
    for (const id of pagingIds) yield* insertThread({ id });

    const { nextThreadId: cursor } = yield* readProjectWorktrees(projectId, { limit: 2 });
    assert.isDefined(cursor);
    assert.strictEqual(cursor, "t-20");
    yield* insertThread({ id: "t-25" });

    const rest = yield* scanAll(projectId, 2, cursor);
    assert.deepStrictEqual(
      rest.map((row) => row.threadId),
      ["t-25", "t-30", "t-40", "t-50"],
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
