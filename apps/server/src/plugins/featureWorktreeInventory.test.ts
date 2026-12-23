import { ProjectId, ThreadId } from "@t3tools/contracts";
import type { FeatureProjectWorktreeQuery } from "@t3tools/plugin-api/feature-project-workers";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { readProjectWorktrees } from "./featureWorktreeInventory.ts";

const projectId = ProjectId.make("project-1");
const at = "2026-12-01T00:00:00.000Z";

const insertThread = (input: {
  readonly id: string;
  readonly project?: string;
  readonly payload?: string;
  readonly archived?: boolean;
  readonly deleted?: boolean;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, archived_at, deleted_at, payload_json
      ) VALUES (
        ${input.id}, ${input.project ?? projectId}, ${input.id}, 'codex', 'full-access', 'default',
        ${at}, ${at}, ${input.archived ? at : null}, ${input.deleted ? at : null},
        ${input.payload ?? JSON.stringify({ worktreePath: `/w/${input.id}`, branch: input.id })}
      )
    `;
  });

it.effect("pages a project's checkouts by thread id until complete", () =>
  Effect.gen(function* () {
    for (const id of ["t-05", "t-01", "t-04", "t-02", "t-03"]) yield* insertThread({ id });

    const filtered = yield* readProjectWorktrees(projectId, { limit: 2 }, (path) =>
      Effect.succeed(path === "/w/t-02" || path === "/w/t-04"),
    );
    assert.deepStrictEqual(filtered.rows, [
      {
        threadId: ThreadId.make("t-01"),
        archived: false,
        worktreePath: null,
        branch: null,
        checkoutUnavailable: true,
      },
      { threadId: ThreadId.make("t-02"), archived: false, worktreePath: "/w/t-02", branch: "t-02" },
    ]);
    assert.strictEqual(filtered.complete, false);
    assert.strictEqual(filtered.nextThreadId, "t-02");

    const first = yield* readProjectWorktrees(projectId, { limit: 2 });
    assert.deepStrictEqual(first, {
      rows: [
        {
          threadId: ThreadId.make("t-01"),
          worktreePath: "/w/t-01",
          branch: "t-01",
          archived: false,
        },
        {
          threadId: ThreadId.make("t-02"),
          worktreePath: "/w/t-02",
          branch: "t-02",
          archived: false,
        },
      ],
      complete: false,
      nextThreadId: ThreadId.make("t-02"),
    });
    const second = yield* readProjectWorktrees(projectId, {
      afterThreadId: first.nextThreadId!,
      limit: 2,
    });
    assert.deepStrictEqual(
      second.rows.map((row) => row.threadId),
      ["t-03", "t-04"],
    );
    assert.strictEqual(second.nextThreadId, "t-04");
    const last = yield* readProjectWorktrees(projectId, {
      afterThreadId: second.nextThreadId!,
      limit: 2,
    });
    assert.deepStrictEqual(last, {
      rows: [
        {
          threadId: ThreadId.make("t-05"),
          worktreePath: "/w/t-05",
          branch: "t-05",
          archived: false,
        },
      ],
      complete: true,
    });

    // An exactly full final page is reported complete, not followed by an empty page.
    const exact = yield* readProjectWorktrees(projectId, { limit: 5 });
    assert.strictEqual(exact.rows.length, 5);
    assert.strictEqual(exact.complete, true);
    assert.isUndefined(exact.nextThreadId);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("defaults to 32 rows per page", () =>
  Effect.gen(function* () {
    for (let index = 0; index < 33; index++)
      yield* insertThread({ id: `t-${String(index).padStart(2, "0")}` });

    const first = yield* readProjectWorktrees(projectId, {});
    assert.strictEqual(first.rows.length, 32);
    assert.strictEqual(first.nextThreadId, "t-31");
    const rest = yield* readProjectWorktrees(projectId, { afterThreadId: first.nextThreadId! });
    assert.deepStrictEqual(
      rest.rows.map((row) => row.threadId),
      ["t-32"],
    );
    assert.strictEqual(rest.complete, true);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("excludes deleted threads and other projects and reports archived threads", () =>
  Effect.gen(function* () {
    yield* insertThread({ id: "active" });
    yield* insertThread({ id: "archived", archived: true });
    yield* insertThread({ id: "deleted", deleted: true });
    yield* insertThread({ id: "deleted-archived", archived: true, deleted: true });
    yield* insertThread({ id: "foreign", project: "project-2" });

    const page = yield* readProjectWorktrees(projectId, {});
    assert.deepStrictEqual(page, {
      rows: [
        {
          threadId: ThreadId.make("active"),
          worktreePath: "/w/active",
          branch: "active",
          archived: false,
        },
        {
          threadId: ThreadId.make("archived"),
          worktreePath: "/w/archived",
          branch: "archived",
          archived: true,
        },
      ],
      complete: true,
    });
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("reports malformed checkout fields as null without failing the page", () =>
  Effect.gen(function* () {
    yield* insertThread({ id: "a-no-checkout", payload: JSON.stringify({ title: "x" }) });
    yield* insertThread({
      id: "b-null-checkout",
      payload: JSON.stringify({ worktreePath: null, branch: null }),
    });
    yield* insertThread({
      id: "c-wrong-types",
      payload: JSON.stringify({ worktreePath: 7, branch: { name: "main" } }),
    });
    yield* insertThread({ id: "d-not-json", payload: "{not json" });
    yield* insertThread({ id: "e-valid" });

    const page = yield* readProjectWorktrees(projectId, {});
    assert.deepStrictEqual(
      page.rows.map(({ threadId, worktreePath, branch }) => [threadId, worktreePath, branch]),
      [
        ["a-no-checkout", null, null],
        ["b-null-checkout", null, null],
        ["c-wrong-types", null, null],
        ["d-not-json", null, null],
        ["e-valid", "/w/e-valid", "e-valid"],
      ],
    );
    assert.strictEqual(page.complete, true);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("refuses an invalid query as invalid input", () =>
  Effect.gen(function* () {
    yield* insertThread({ id: "t-01" });
    const invalid: ReadonlyArray<unknown> = [
      { limit: 0 },
      { limit: 65 },
      { limit: 1.5 },
      { limit: "2" },
      { afterThreadId: "" },
      { afterThreadId: 3 },
    ];
    for (const query of invalid) {
      const error = yield* readProjectWorktrees(
        projectId,
        query as FeatureProjectWorktreeQuery,
      ).pipe(Effect.flip);
      assert.strictEqual(error.reason, "invalid-input");
    }
    const max = yield* readProjectWorktrees(projectId, { limit: 64 });
    assert.strictEqual(max.rows.length, 1);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("reports a storage failure as storage", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP TABLE orchestration_v2_projection_threads`;
    const error = yield* readProjectWorktrees(projectId, {}).pipe(Effect.flip);
    assert.strictEqual(error.reason, "storage");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
