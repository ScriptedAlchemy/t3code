import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { federationManifest, federationTable } from "../FederationMigrations.ts";
import { BUILD_MIGRATION_HEAD, runMigrations } from "../Migrations.ts";

const memory = NodeSqliteClient.layer({ filename: ":memory:" });
const at = "2026-12-18T00:00:00.000Z";

interface IndexSpec {
  readonly name: string;
  readonly table: string;
  readonly columns: ReadonlyArray<string>;
  readonly where: string;
}

// The six indexes declared by migrations 148 and 149, in the exact column order they declare.
const EVIDENCE_INDEXES: ReadonlyArray<IndexSpec> = [
  {
    name: "idx_orchestration_events_thread_project_evidence",
    table: "orchestration_events",
    columns: ["stream_id", "sequence"],
    where:
      "aggregate_kind = 'thread' AND application_event_version = 2 AND event_type IN ('thread.created', 'thread.metadata-updated')",
  },
  {
    name: "idx_orchestration_events_thread_pr_evidence",
    table: "orchestration_events",
    columns: ["stream_id", "sequence"],
    where:
      "aggregate_kind = 'thread' AND application_event_version = 2 AND event_type IN ('thread.created', 'thread.metadata-updated', 'thread.deleted', 'thread.pull-request-link-updated', 'thread.pull-request-synced')",
  },
  {
    name: "orchestration_v2_projection_runs_evidence_active_idx",
    table: "orchestration_v2_projection_runs",
    columns: ["thread_id", "run_id"],
    where: "status IN ('queued', 'preparing', 'starting', 'running', 'waiting')",
  },
  {
    name: "orchestration_v2_projection_nodes_evidence_active_idx",
    table: "orchestration_v2_projection_nodes",
    columns: ["thread_id", "node_id"],
    where: "status IN ('pending', 'running', 'waiting')",
  },
  {
    name: "orchestration_v2_projection_subagents_evidence_active_idx",
    table: "orchestration_v2_projection_subagents",
    columns: ["thread_id", "subagent_id"],
    where: "status IN ('pending', 'running', 'waiting')",
  },
  {
    name: "orchestration_v2_projection_runtime_requests_evidence_active_idx",
    table: "orchestration_v2_projection_runtime_requests",
    columns: ["thread_id", "runtime_request_id"],
    where: "status = 'pending'",
  },
];

const normalizeSql = (sql: string) => sql.replace(/\s+/g, " ").trim();
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Core schema first, then the federation ledger stopped by a trigger immediately before 148.
 * The trigger aborts the ledger insert inside the migrator transaction; entries through 147
 * stay committed because the production runner commits each federation entry separately.
 */
const migrateToFederation147 = Effect.fn("migrateToFederation147")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD });
  yield* sql`CREATE TABLE federation_sql_migrations (
    migration_id INTEGER PRIMARY KEY, name TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP
  )`;
  yield* sql.unsafe(
    `CREATE TRIGGER stop_before_148 BEFORE INSERT ON federation_sql_migrations
      WHEN NEW.migration_id = 148 BEGIN SELECT RAISE(ABORT, 'stop before 148'); END`,
  );
  const exit = yield* Effect.exit(runMigrations());
  assert.isTrue(Exit.isFailure(exit));
  yield* sql`DROP TRIGGER stop_before_148`;

  const ledger = yield* sql<{ readonly migration_id: number }>`
    SELECT migration_id FROM federation_sql_migrations ORDER BY migration_id`;
  assert.deepEqual(
    ledger.map((row) => row.migration_id),
    federationManifest.filter(([id]) => id < 148).map(([id]) => id),
  );
  const early = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'index'
      AND ${sql.in(
        "name",
        EVIDENCE_INDEXES.map(({ name }) => name),
      )}
  `;
  assert.deepEqual(early, []);
});

/** Runs exactly 148 and 149 through the real Effect migrator against the shared federation ledger. */
const run148And149 = Effect.fn("run148And149")(function* () {
  return yield* Migrator.make({})({
    table: federationTable,
    loader: Effect.succeed([
      [
        148,
        "ThreadProjectEvidenceIndex",
        Effect.promise(() => import("./148_ThreadProjectEvidenceIndex.ts")),
      ],
      [
        149,
        "ExecutionEvidenceIndexes",
        Effect.promise(() => import("./149_ExecutionEvidenceIndexes.ts")),
      ],
    ]),
  });
});

const setupAt149 = Effect.fn("setupAt149")(function* () {
  yield* migrateToFederation147();
  const applied = yield* run148And149();
  assert.deepEqual(
    applied.map(([id, name]) => [id, name]),
    [
      [148, "ThreadProjectEvidenceIndex"],
      [149, "ExecutionEvidenceIndexes"],
    ],
  );
});

const indexList = (table: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.unsafe<{
      readonly seq: number;
      readonly name: string;
      readonly unique: number;
      readonly origin: string;
      readonly partial: number;
    }>(`SELECT seq, name, "unique", origin, partial FROM pragma_index_list('${table}')`);
  });

const indexInfo = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.unsafe<{
      readonly seqno: number;
      readonly cid: number;
      readonly name: string | null;
    }>(`SELECT seqno, cid, name FROM pragma_index_info('${name}') ORDER BY seqno`);
  });

it.effect(
  "148 and 149 declare every partial evidence index with the exact columns and predicates",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setupAt149();

      for (const spec of EVIDENCE_INDEXES) {
        const master = yield* sql<{
          readonly type: string;
          readonly name: string;
          readonly tbl_name: string;
          readonly sql: string;
        }>`
          SELECT type, name, tbl_name, sql FROM sqlite_master
          WHERE type = 'index' AND name = ${spec.name}`;
        assert.lengthOf(master, 1, `${spec.name} must exist in sqlite_master`);
        const row = master[0]!;
        assert.equal(row.tbl_name, spec.table);
        assert.match(
          normalizeSql(row.sql ?? ""),
          new RegExp(`CREATE INDEX ${escapeRegExp(spec.name)}`),
        );
        assert.match(
          normalizeSql(row.sql ?? ""),
          new RegExp(`ON ${escapeRegExp(spec.table)}\\s*\\(${spec.columns.join(", ")}\\)`),
        );
        assert.match(normalizeSql(row.sql ?? ""), new RegExp(escapeRegExp(spec.where)));

        const list = yield* indexList(spec.table);
        const listed = list.find((entry) => entry.name === spec.name);
        assert.isDefined(listed, `${spec.name} must appear in PRAGMA index_list`);
        assert.equal(listed!.unique, 0, `${spec.name} is a non-unique index`);
        assert.equal(listed!.origin, "c");
        assert.equal(listed!.partial, 1, `${spec.name} must be a partial index`);

        const info = yield* indexInfo(spec.name);
        assert.deepEqual(
          info.map((entry) => entry.name ?? ""),
          [...spec.columns],
          `${spec.name} column order`,
        );
      }

      // Each index is registered exactly once.
      const count = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM sqlite_master
        WHERE type = 'index' AND ${sql.in(
          "name",
          EVIDENCE_INDEXES.map(({ name }) => name),
        )}`;
      assert.equal(count[0]?.count, EVIDENCE_INDEXES.length);
    }).pipe(Effect.provide(memory)),
);

/** Bulk representative fixture: many active and settled rows across many threads. */
const seedPlanFixture = Effect.fn("seedPlanFixture")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = 24;
  const perThread = 64;
  const eventTypes = [
    "thread.created",
    "thread.metadata-updated",
    "thread.deleted",
    "thread.pull-request-link-updated",
    "thread.pull-request-synced",
    "message.updated",
  ] as const;
  const runStatuses = [
    "queued",
    "preparing",
    "starting",
    "running",
    "waiting",
    "completed",
    "failed",
  ] as const;
  const nodeStatuses = ["pending", "running", "waiting", "completed"] as const;

  const eventRows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < threads * perThread; i++) {
    const threadIndex = i % threads;
    const isProject = i % 7 === 0;
    const type = eventTypes[i % eventTypes.length];
    eventRows.push({
      event_id: `ev-${i}`,
      aggregate_kind: isProject ? "project" : "thread",
      stream_id: isProject ? `project-${i % 6}` : `thread-${threadIndex}`,
      stream_version: i,
      event_type: type,
      occurred_at: at,
      actor_kind: "server",
      payload_json: JSON.stringify({ projectId: `project-${threadIndex % 6}` }),
      metadata_json: "{}",
      application_event_version: isProject ? 1 : 2,
    });
  }
  for (let i = 0; i < 24; i++) {
    eventRows.push({
      event_id: `project-ev-${i}`,
      aggregate_kind: "project",
      stream_id: `project-${i % 6}`,
      stream_version: 10_000 + i,
      event_type: "project.created",
      occurred_at: at,
      actor_kind: "server",
      payload_json: "{}",
      metadata_json: "{}",
      application_event_version: 1,
    });
  }
  for (let i = 0; i < eventRows.length; i += 200) {
    const chunk = eventRows.slice(i, i + 200) as [
      Record<string, unknown>,
      ...Array<Record<string, unknown>>,
    ];
    yield* sql`INSERT INTO orchestration_events ${sql.insert(chunk)}`;
  }

  const runRows: Array<Record<string, unknown>> = [];
  const nodeRows: Array<Record<string, unknown>> = [];
  const subagentRows: Array<Record<string, unknown>> = [];
  const requestRows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < threads * perThread; i++) {
    const thread = `thread-${i % threads}`;
    runRows.push({
      run_id: `run-${i}`,
      thread_id: thread,
      ordinal: i,
      provider: "codex",
      status: runStatuses[i % runStatuses.length],
      requested_at: at,
      payload_json: "{}",
    });
    nodeRows.push({
      node_id: `node-${i}`,
      thread_id: thread,
      root_node_id: `root-${i}`,
      kind: "node",
      status: nodeStatuses[i % nodeStatuses.length],
      payload_json: "{}",
    });
    subagentRows.push({
      subagent_id: `sub-${i}`,
      thread_id: thread,
      parent_node_id: `parent-${i}`,
      provider: "codex",
      origin: "native",
      status: nodeStatuses[i % nodeStatuses.length],
      updated_at: at,
      payload_json: "{}",
    });
    requestRows.push({
      runtime_request_id: `request-${i}`,
      thread_id: thread,
      node_id: `node-${i}`,
      kind: "approval",
      status: i % 2 === 0 ? "pending" : "resolved",
      created_at: at,
      payload_json: "{}",
    });
  }
  const chunks = <T>(rows: ReadonlyArray<T>): Array<[T, ...Array<T>]> => {
    const result: Array<[T, ...Array<T>]> = [];
    for (let i = 0; i < rows.length; i += 200) {
      const chunk = rows.slice(i, i + 200);
      result.push(chunk as [T, ...Array<T>]);
    }
    return result;
  };
  for (const chunk of chunks(runRows)) {
    yield* sql`INSERT INTO orchestration_v2_projection_runs ${sql.insert(chunk)}`;
  }
  for (const chunk of chunks(nodeRows)) {
    yield* sql`INSERT INTO orchestration_v2_projection_nodes ${sql.insert(chunk)}`;
  }
  for (const chunk of chunks(subagentRows)) {
    yield* sql`INSERT INTO orchestration_v2_projection_subagents ${sql.insert(chunk)}`;
  }
  for (const chunk of chunks(requestRows)) {
    yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests ${sql.insert(chunk)}`;
  }

  // The invalidation-change table is created by federation 150 and indexed by 150/151.
  yield* sql`INSERT INTO orchestration_v2_execution_evidence_changes
    (thread_id, sequence, metadata_sequence)
    VALUES ('thread-1', 1500, 1400), ('thread-2', 1450, 1300)`;
});

const explain = (query: string, params: ReadonlyArray<unknown> = []) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${query}`,
      params,
    );
    return rows.map((row) => row.detail).join("\n");
  });

const assertUsesIndex = (plan: string, indexName: string) => {
  assert.match(
    plan,
    new RegExp(`USING (?:COVERING )?INDEX ${escapeRegExp(indexName)}\\b`),
    `expected ${indexName} in plan:\n${plan}`,
  );
};

it.effect("evidence revision and project-change lookups seek through the 148 and 149 indexes", () =>
  Effect.gen(function* () {
    yield* setupAt149();
    // The full evidenceRevisionSql / readProjectChanges shapes also reference federation 150/151.
    yield* runMigrations();
    yield* seedPlanFixture();

    // evidenceRevisionSql: linked-pr branch (explicit INDEXED BY, migration 148)
    const linkedPr = `
        SELECT MAX(sequence) FROM orchestration_events
          INDEXED BY idx_orchestration_events_thread_pr_evidence
        WHERE aggregate_kind = 'thread' AND application_event_version = 2 AND stream_id = ?
          AND event_type IN ('thread.created', 'thread.metadata-updated', 'thread.deleted',
            'thread.pull-request-link-updated', 'thread.pull-request-synced')`;
    const linkedPrPlan = yield* explain(linkedPr, ["thread-1"]);
    assertUsesIndex(linkedPrPlan, "idx_orchestration_events_thread_pr_evidence");
    assert.notMatch(linkedPrPlan, /SCAN orchestration_events\b/);

    // evidenceRevisionSql: thread branch event stream (covering agent-stream index)
    const threadStream = `
        SELECT MAX(sequence) FROM orchestration_events
        WHERE aggregate_kind = 'thread' AND application_event_version = 2 AND stream_id = ?`;
    const threadPlan = yield* explain(threadStream, ["thread-1"]);
    assert.match(threadPlan, /USING COVERING INDEX idx_orchestration_events_agent_stream_sequence/);
    assert.notMatch(threadPlan, /SCAN orchestration_events\b/);

    // evidenceRevisionSql: project branch
    const projectStream = `
        SELECT MAX(sequence) FROM orchestration_events
        WHERE aggregate_kind = 'project' AND stream_id = ?`;
    const projectPlan = yield* explain(projectStream, ["project-1"]);
    assert.match(projectPlan, /USING COVERING INDEX idx_orch_events_stream_sequence/);
    assert.notMatch(projectPlan, /SCAN orchestration_events\b/);

    // evidenceRevisionSql: execution branch, copied with every COALESCE branch
    const executionRevision = `
        SELECT MAX(
          COALESCE((SELECT MAX(sequence) FROM orchestration_events
            WHERE aggregate_kind = 'project' AND stream_id = ?), 0),
          COALESCE((SELECT MAX(sequence) FROM orchestration_events
            WHERE aggregate_kind = 'thread' AND application_event_version = 2 AND stream_id = ?), 0),
          COALESCE((SELECT last_sequence FROM orchestration_v2_projection_metadata
            WHERE projection_name = 'event-log-pruned-through'), 0),
          COALESCE((SELECT MAX(sequence, COALESCE(metadata_sequence, 0))
            FROM orchestration_v2_execution_evidence_changes WHERE thread_id = ?), 0),
          COALESCE((SELECT last_sequence FROM orchestration_v2_projection_metadata
            WHERE projection_name = 'execution-evidence-covered-after'), 0)
        ) AS sequence`;
    const executionPlan = yield* explain(executionRevision, ["project-1", "thread-1", "thread-1"]);
    assert.match(
      executionPlan,
      /SEARCH orchestration_v2_execution_evidence_changes USING INDEX sqlite_autoindex_orchestration_v2_execution_evidence_changes_1/,
    );
    assert.notMatch(executionPlan, /SCAN orchestration_events\b/);

    // evidenceRevisionSql: thread branch adds the metadata_sequence floor
    const threadRevision = `
        SELECT MAX(
          COALESCE((SELECT MAX(sequence) FROM orchestration_events
            WHERE aggregate_kind = 'project' AND stream_id = ?), 0),
          COALESCE((SELECT MAX(sequence) FROM orchestration_events
            WHERE aggregate_kind = 'thread' AND application_event_version = 2 AND stream_id = ?), 0),
          COALESCE((SELECT last_sequence FROM orchestration_v2_projection_metadata
            WHERE projection_name = 'event-log-pruned-through'), 0),
          COALESCE((SELECT metadata_sequence FROM orchestration_v2_execution_evidence_changes
            WHERE thread_id = ?), 0)
        ) AS sequence`;
    const threadRevisionPlan = yield* explain(threadRevision, [
      "project-1",
      "thread-1",
      "thread-1",
    ]);
    assert.match(
      threadRevisionPlan,
      /SEARCH orchestration_v2_execution_evidence_changes USING INDEX sqlite_autoindex_orchestration_v2_execution_evidence_changes_1/,
    );
    assert.notMatch(threadRevisionPlan, /SCAN orchestration_events\b/);

    // readProjectChanges window: high-water index (pre-existing helper the query calls)
    const changeWindow = `
        SELECT sequence, aggregate_kind, stream_id, event_type, payload_json
        FROM orchestration_events INDEXED BY idx_orchestration_events_application_high_water
        WHERE sequence > ? AND sequence <= ?
          AND (aggregate_kind = 'project' OR (application_event_version = 2 AND aggregate_kind = 'thread'))
        ORDER BY sequence ASC LIMIT 66`;
    const windowPlan = yield* explain(changeWindow, [0, 1600]);
    assertUsesIndex(windowPlan, "idx_orchestration_events_application_high_water");
    assert.notMatch(windowPlan, /SCAN orchestration_events\b/);

    // readProjectChanges previous-owner scalar subquery: migration 148 project index
    const previousOwner = `
        SELECT json_extract(previous.payload_json, '$.projectId')
        FROM orchestration_events AS previous
          INDEXED BY idx_orchestration_events_thread_project_evidence
        WHERE previous.aggregate_kind = 'thread' AND previous.application_event_version = 2
          AND previous.event_type IN ('thread.created', 'thread.metadata-updated')
          AND previous.stream_id = ? AND previous.sequence < ? AND previous.sequence > 0
        ORDER BY previous.sequence DESC LIMIT 1`;
    const ownerPlan = yield* explain(previousOwner, ["thread-1", 1500]);
    assertUsesIndex(ownerPlan, "idx_orchestration_events_thread_project_evidence");
    assert.notMatch(ownerPlan, /SCAN previous\b/);

    // readProjectChanges invalidation joins use the 150/151 change indexes
    const sequenceJoin = `
        SELECT source.sequence
        FROM orchestration_events AS source
        CROSS JOIN orchestration_v2_execution_evidence_changes AS changed
          INDEXED BY orchestration_v2_execution_evidence_changes_sequence_idx
          ON changed.sequence = source.sequence`;
    const sequenceJoinPlan = yield* explain(sequenceJoin);
    assertUsesIndex(sequenceJoinPlan, "orchestration_v2_execution_evidence_changes_sequence_idx");

    const metadataJoin = `
        SELECT source.sequence
        FROM orchestration_events AS source
        CROSS JOIN orchestration_v2_execution_evidence_changes AS changed
          INDEXED BY orchestration_v2_thread_metadata_sequence_idx
          ON changed.metadata_sequence = source.sequence`;
    const metadataJoinPlan = yield* explain(metadataJoin);
    assertUsesIndex(metadataJoinPlan, "orchestration_v2_thread_metadata_sequence_idx");

    // The complete readProjectChanges CTE shape (execution-invalidation page), copied with
    // representative bindings: the window, the invalidation join and the previous-owner lookup
    // must all seek, so the page never full-scans orchestration_events.
    const fullProjectChanges = `
        WITH window AS MATERIALIZED (
          SELECT sequence, aggregate_kind, stream_id, event_type, payload_json
          FROM orchestration_events INDEXED BY idx_orchestration_events_application_high_water
          WHERE sequence > ? AND sequence <= ?
            AND (aggregate_kind = 'project' OR (application_event_version = 2 AND aggregate_kind = 'thread'))
          ORDER BY sequence ASC LIMIT 52
        ), candidates AS (
          SELECT sequence, aggregate_kind, stream_id, event_type, payload_json,
            CASE WHEN aggregate_kind = 'project' THEN '' ELSE stream_id END AS sort_key
          FROM window
          UNION ALL
          SELECT source.sequence, 'thread', changed.thread_id,
            'execution-evidence.invalidated', '{}', changed.thread_id
          FROM window AS source
          CROSS JOIN orchestration_v2_execution_evidence_changes AS changed
            INDEXED BY orchestration_v2_execution_evidence_changes_sequence_idx
            ON changed.sequence = source.sequence
          WHERE source.aggregate_kind <> 'thread' OR source.stream_id <> changed.thread_id
        ), page AS MATERIALIZED (
          SELECT * FROM candidates ORDER BY sequence ASC, sort_key ASC LIMIT 51
        ), owners AS (
          SELECT e.sequence, e.aggregate_kind AS subject, e.stream_id AS "streamId",
            e.sort_key AS "sortKey", e.event_type AS "eventType",
            CASE WHEN e.event_type IN ('thread.created', 'thread.metadata-updated', 'thread.deleted')
              THEN json_extract(e.payload_json, '$.projectId') ELSE NULL END AS "projectId",
            CASE WHEN e.event_type = 'thread.metadata-updated' THEN (
              SELECT json_extract(previous.payload_json, '$.projectId')
              FROM orchestration_events AS previous
                INDEXED BY idx_orchestration_events_thread_project_evidence
              WHERE previous.aggregate_kind = 'thread' AND previous.application_event_version = 2
                AND previous.event_type IN ('thread.created', 'thread.metadata-updated')
                AND previous.stream_id = e.stream_id AND previous.sequence < e.sequence
                AND previous.sequence > 0
              ORDER BY previous.sequence DESC LIMIT 1
            ) ELSE NULL END AS "previousProjectId",
            t.project_id AS "currentProjectId", t.deleted_at IS NOT NULL AS deleted
          FROM page AS e LEFT JOIN orchestration_v2_projection_threads AS t
            ON e.aggregate_kind = 'thread' AND t.thread_id = e.stream_id
        )
        SELECT * FROM owners ORDER BY sequence ASC, "sortKey" ASC`;
    const fullChangesPlan = yield* explain(fullProjectChanges, [0, 1600]);
    assertUsesIndex(fullChangesPlan, "idx_orchestration_events_application_high_water");
    assertUsesIndex(fullChangesPlan, "idx_orchestration_events_thread_project_evidence");
    assertUsesIndex(fullChangesPlan, "orchestration_v2_execution_evidence_changes_sequence_idx");
    // Every event-table access in the CTE must be an index search; the only SCAN lines allowed
    // scan materialized CTEs named window/source/candidates/page, never the base table.
    assert.notMatch(fullChangesPlan, /SCAN orchestration_events/);

    // Migration 149 indexes: the active evidence-record shapes the host reads
    const activeRunQuery = `
        SELECT run_id AS id, run_id AS "runId", length(payload_json) AS characters
        FROM orchestration_v2_projection_runs
        WHERE thread_id = ? AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        ORDER BY run_id ASC LIMIT 50`;
    const runPlan = yield* explain(activeRunQuery, ["thread-1"]);
    assertUsesIndex(runPlan, "orchestration_v2_projection_runs_evidence_active_idx");
    assert.notMatch(runPlan, /SCAN orchestration_v2_projection_runs\b/);

    const activeNodeQuery = `
        SELECT node_id AS id, run_id AS "runId", length(payload_json) AS characters
        FROM orchestration_v2_projection_nodes
        WHERE thread_id = ? AND status IN ('pending', 'running', 'waiting')
        ORDER BY node_id ASC LIMIT 50`;
    const nodePlan = yield* explain(activeNodeQuery, ["thread-1"]);
    assertUsesIndex(nodePlan, "orchestration_v2_projection_nodes_evidence_active_idx");
    assert.notMatch(nodePlan, /SCAN orchestration_v2_projection_nodes\b/);

    const activeSubagentQuery = `
        SELECT subagent_id AS id, run_id AS "runId", length(payload_json) AS characters
        FROM orchestration_v2_projection_subagents
        WHERE thread_id = ? AND status IN ('pending', 'running', 'waiting')
        ORDER BY subagent_id ASC LIMIT 50`;
    const subagentPlan = yield* explain(activeSubagentQuery, ["thread-1"]);
    assertUsesIndex(subagentPlan, "orchestration_v2_projection_subagents_evidence_active_idx");
    assert.notMatch(subagentPlan, /SCAN orchestration_v2_projection_subagents\b/);

    const activeRequestQuery = `
        SELECT runtime_request_id AS id, NULL AS "runId", length(payload_json) AS characters
        FROM orchestration_v2_projection_runtime_requests
        WHERE thread_id = ? AND status = 'pending'
        ORDER BY runtime_request_id ASC LIMIT 50`;
    const requestPlan = yield* explain(activeRequestQuery, ["thread-1"]);
    assert.match(
      requestPlan,
      /USING (?:COVERING )?INDEX orchestration_v2_projection_runtime_requests_evidence_active_idx/,
    );
    assert.notMatch(requestPlan, /SCAN orchestration_v2_projection_runtime_requests\b/);
  }).pipe(Effect.provide(memory)),
);

const expectRejectedUnique = <A>(effect: Effect.Effect<A, SqlError.SqlError>, column: string) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(effect);
    assert.equal(error._tag, "SqlError");
    const message: string =
      (error.reason as { readonly cause?: { readonly message?: string } } | undefined)?.cause
        ?.message ?? "";
    assert.match(message, /UNIQUE constraint failed:/);
    assert.include(message, column);
  });

it.effect(
  "unique constraints still reject duplicates while the non-unique evidence indexes accept repeats",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* setupAt149();
      const at = "2026-12-18T00:00:00.000Z";

      yield* sql`INSERT INTO orchestration_events
        (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          actor_kind, payload_json, metadata_json, application_event_version)
        VALUES ('dup-event', 'thread', 'thread-unique', 1, 'thread.created', ${at},
          'server', '{}', '{}', 2)`;
      yield* expectRejectedUnique(
        sql`INSERT INTO orchestration_events
          (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
            actor_kind, payload_json, metadata_json, application_event_version)
          VALUES ('dup-event', 'thread', 'thread-unique', 2, 'thread.created', ${at},
            'server', '{}', '{}', 2)`,
        "event_id",
      );

      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('run-unique', 'thread-unique', 1, 'codex', 'running', ${at}, '{}')`;
      // Primary key rejects a repeated run id.
      yield* expectRejectedUnique(
        sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
          VALUES ('run-unique', 'thread-other', 2, 'codex', 'queued', ${at}, '{}')`,
        "run_id",
      );
      // The pre-existing unique (thread_id, ordinal) index still rejects the same ordinal.
      yield* expectRejectedUnique(
        sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
          VALUES ('run-second', 'thread-unique', 1, 'codex', 'queued', ${at}, '{}')`,
        "ordinal",
      );

      yield* sql`INSERT INTO orchestration_v2_projection_nodes
        (node_id, thread_id, root_node_id, kind, status, payload_json)
        VALUES ('node-unique', 'thread-unique', 'root', 'node', 'running', '{}')`;
      yield* expectRejectedUnique(
        sql`INSERT INTO orchestration_v2_projection_nodes
          (node_id, thread_id, root_node_id, kind, status, payload_json)
          VALUES ('node-unique', 'thread-other', 'root', 'node', 'completed', '{}')`,
        "node_id",
      );

      yield* sql`INSERT INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json)
        VALUES ('sub-unique', 'thread-unique', 'parent', 'codex', 'native', 'running', ${at}, '{}')`;
      yield* expectRejectedUnique(
        sql`INSERT INTO orchestration_v2_projection_subagents
          (subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json)
          VALUES ('sub-unique', 'thread-other', 'parent', 'codex', 'native', 'completed', ${at}, '{}')`,
        "subagent_id",
      );

      yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES ('request-unique', 'thread-unique', 'node-unique', 'approval', 'pending', ${at}, '{}')`;
      yield* expectRejectedUnique(
        sql`INSERT INTO orchestration_v2_projection_runtime_requests
          (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
          VALUES ('request-unique', 'thread-other', 'node-other', 'approval', 'resolved', ${at}, '{}')`,
        "runtime_request_id",
      );

      // The new non-unique partial indexes accept many active rows sharing a thread prefix.
      for (let i = 0; i < 6; i++) {
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
          VALUES (${`active-run-${i}`}, 'thread-active', ${100 + i}, 'codex', 'running', ${at}, '{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_nodes
          (node_id, thread_id, root_node_id, kind, status, payload_json)
          VALUES (${`active-node-${i}`}, 'thread-active', 'root', 'node', 'running', '{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_subagents
          (subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json)
          VALUES (${`active-sub-${i}`}, 'thread-active', 'parent', 'codex', 'native', 'running', ${at}, '{}')`;
        yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
          (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
          VALUES (${`active-request-${i}`}, 'thread-active', 'active-node-0', 'approval', 'pending', ${at}, '{}')`;
      }
      const activeRuns = yield* sql<{ readonly run_id: string }>`
        SELECT run_id FROM orchestration_v2_projection_runs
          INDEXED BY orchestration_v2_projection_runs_evidence_active_idx
        WHERE thread_id = 'thread-active'
          AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        ORDER BY run_id`;
      assert.equal(activeRuns.length, 6);
      const activeRequests = yield* sql<{ readonly runtime_request_id: string }>`
        SELECT runtime_request_id FROM orchestration_v2_projection_runtime_requests
          INDEXED BY orchestration_v2_projection_runtime_requests_evidence_active_idx
        WHERE thread_id = 'thread-active' AND status = 'pending'`;
      assert.equal(activeRequests.length, 6);

      // Settled rows are stored but excluded from the partial indexes.
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('settled-run', 'thread-active', 200, 'codex', 'completed', ${at}, '{}')`;
      const activeOnly = yield* sql<{ readonly run_id: string }>`
        SELECT run_id FROM orchestration_v2_projection_runs
          INDEXED BY orchestration_v2_projection_runs_evidence_active_idx
        WHERE thread_id = 'thread-active'
          AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')`;
      assert.equal(activeOnly.length, 6);
    }).pipe(Effect.provide(memory)),
);

it.effect("rerunning the 148/149 migrator is a no-op and leaves sqlite_master unchanged", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* setupAt149();

    const snapshot = () =>
      sql<{
        readonly type: string;
        readonly name: string;
        readonly tbl_name: string;
        readonly sql: string | null;
      }>`
        SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name`;
    const before = yield* snapshot();
    const applied = yield* run148And149();
    assert.deepEqual(applied, []);
    const after = yield* snapshot();
    assert.deepEqual(after, before);

    const ledger = yield* sql<{ readonly migration_id: number }>`
      SELECT migration_id FROM federation_sql_migrations WHERE migration_id IN (148, 149) ORDER BY migration_id`;
    assert.deepEqual(
      ledger.map((row) => row.migration_id),
      [148, 149],
    );
    for (const spec of EVIDENCE_INDEXES) {
      const rows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'index' AND name = ${spec.name}`;
      assert.equal(rows[0]?.count, 1);
    }
  }).pipe(Effect.provide(memory)),
);

it.effect("evidence rows present before 148 and 149 keep every value after migrating", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Stop at the ledger entry just before 148, then seed a realistic pre-evidence database.
    yield* migrateToFederation147();
    const at = "2026-12-18T00:00:00.000Z";

    yield* sql`INSERT INTO orchestration_events
      (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
        actor_kind, payload_json, metadata_json, application_event_version)
      VALUES
        ('keep-event-1', 'thread', 'thread-keep', 1, 'thread.created', ${at}, 'server',
          '{"projectId":"project-keep","note":"café ✓"}', '{"trace":"a"}', 2),
        ('keep-event-2', 'thread', 'thread-keep', 2, 'thread.metadata-updated', ${at}, 'server',
          '{"projectId":"project-keep"}', '{}', 2),
        ('keep-event-3', 'project', 'project-keep', 1, 'project.created', ${at}, 'server',
          '{"name":"Keep"}', '{}', 1)`;
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json)
      VALUES ('thread-keep', 'project-keep', 'Kept thread', 'codex', 'full-access', 'default',
        ${at}, ${at}, '{"id":"thread-keep"}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES ('keep-run', 'thread-keep', 7, 'codex', 'running', ${at}, '{"run":true}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_nodes
      (node_id, thread_id, root_node_id, kind, status, payload_json)
      VALUES ('keep-node', 'thread-keep', 'keep-root', 'node', 'running', '{"node":true}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_subagents
      (subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json)
      VALUES ('keep-sub', 'thread-keep', 'keep-node', 'codex', 'native', 'running', ${at}, '{"sub":true}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
      (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
      VALUES ('keep-request', 'thread-keep', 'keep-node', 'approval', 'pending', ${at}, '{"req":true}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_metadata
      (projection_name, schema_version, last_sequence, updated_at)
      VALUES ('preservation-marker', 7, 42, ${at})`;

    const eventsBefore = yield* sql<Record<string, unknown>>`
      SELECT sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
        application_event_version, payload_json, metadata_json
      FROM orchestration_events ORDER BY sequence`;
    const runsBefore = yield* sql<Record<string, unknown>>`
      SELECT run_id, thread_id, ordinal, status, payload_json FROM orchestration_v2_projection_runs ORDER BY run_id`;
    const nodesBefore = yield* sql<Record<string, unknown>>`
      SELECT node_id, thread_id, root_node_id, kind, status, payload_json FROM orchestration_v2_projection_nodes ORDER BY node_id`;
    const subsBefore = yield* sql<Record<string, unknown>>`
      SELECT subagent_id, thread_id, parent_node_id, provider, origin, status, payload_json
      FROM orchestration_v2_projection_subagents ORDER BY subagent_id`;
    const requestsBefore = yield* sql<Record<string, unknown>>`
      SELECT runtime_request_id, thread_id, node_id, kind, status, payload_json
      FROM orchestration_v2_projection_runtime_requests ORDER BY runtime_request_id`;
    const metadataBefore = yield* sql<Record<string, unknown>>`
      SELECT projection_name, schema_version, last_sequence FROM orchestration_v2_projection_metadata ORDER BY projection_name`;
    const countsBefore = yield* sql<{
      readonly events: number;
      readonly runs: number;
      readonly nodes: number;
      readonly subs: number;
      readonly requests: number;
    }>`
      SELECT
        (SELECT COUNT(*) FROM orchestration_events) AS events,
        (SELECT COUNT(*) FROM orchestration_v2_projection_runs) AS runs,
        (SELECT COUNT(*) FROM orchestration_v2_projection_nodes) AS nodes,
        (SELECT COUNT(*) FROM orchestration_v2_projection_subagents) AS subs,
        (SELECT COUNT(*) FROM orchestration_v2_projection_runtime_requests) AS requests`;

    yield* run148And149();

    const eventsAfter = yield* sql<Record<string, unknown>>`
      SELECT sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
        application_event_version, payload_json, metadata_json
      FROM orchestration_events ORDER BY sequence`;
    const runsAfter = yield* sql<Record<string, unknown>>`
      SELECT run_id, thread_id, ordinal, status, payload_json FROM orchestration_v2_projection_runs ORDER BY run_id`;
    const nodesAfter = yield* sql<Record<string, unknown>>`
      SELECT node_id, thread_id, root_node_id, kind, status, payload_json FROM orchestration_v2_projection_nodes ORDER BY node_id`;
    const subsAfter = yield* sql<Record<string, unknown>>`
      SELECT subagent_id, thread_id, parent_node_id, provider, origin, status, payload_json
      FROM orchestration_v2_projection_subagents ORDER BY subagent_id`;
    const requestsAfter = yield* sql<Record<string, unknown>>`
      SELECT runtime_request_id, thread_id, node_id, kind, status, payload_json
      FROM orchestration_v2_projection_runtime_requests ORDER BY runtime_request_id`;
    const metadataAfter = yield* sql<Record<string, unknown>>`
      SELECT projection_name, schema_version, last_sequence FROM orchestration_v2_projection_metadata ORDER BY projection_name`;
    const countsAfter = yield* sql<{
      readonly events: number;
      readonly runs: number;
      readonly nodes: number;
      readonly subs: number;
      readonly requests: number;
    }>`
      SELECT
        (SELECT COUNT(*) FROM orchestration_events) AS events,
        (SELECT COUNT(*) FROM orchestration_v2_projection_runs) AS runs,
        (SELECT COUNT(*) FROM orchestration_v2_projection_nodes) AS nodes,
        (SELECT COUNT(*) FROM orchestration_v2_projection_subagents) AS subs,
        (SELECT COUNT(*) FROM orchestration_v2_projection_runtime_requests) AS requests`;

    assert.deepEqual(eventsAfter, eventsBefore);
    assert.deepEqual(runsAfter, runsBefore);
    assert.deepEqual(nodesAfter, nodesBefore);
    assert.deepEqual(subsAfter, subsBefore);
    assert.deepEqual(requestsAfter, requestsBefore);
    assert.deepEqual(metadataAfter, metadataBefore);
    assert.deepEqual(countsAfter, countsBefore);
    assert.equal(eventsAfter.length, 3);
  }).pipe(Effect.provide(memory)),
);
