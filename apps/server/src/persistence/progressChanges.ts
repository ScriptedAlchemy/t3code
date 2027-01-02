import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { nameProgressChanges } from "../orchestration-v2/stepEvidence.ts";

// T3 saves a running turn's progress without an event. `orchestration_v2_progress_changes` names the
// latest change of each record it saved, for plugins. Only the event store reads and writes it.

interface Window {
  readonly afterSequence: number;
  readonly throughSequence: number;
}

/** The newest named change, of one thread or of all. An expression. */
export const latest = (sql: SqlClient.SqlClient, threadId?: ThreadId) =>
  sql`COALESCE((SELECT MAX(sequence) FROM orchestration_v2_progress_changes
    ${threadId === undefined ? sql`` : sql`WHERE thread_id = ${threadId}`}), 0)`;

/** Rows for one thread's change feed. */
export const ofThread = (
  sql: SqlClient.SqlClient,
  input: Window & { readonly threadId: ThreadId },
) => sql`SELECT sequence, 'thread', event_type, entity_id FROM orchestration_v2_progress_changes
  WHERE thread_id = ${input.threadId}
    AND sequence > ${input.afterSequence} AND sequence <= ${input.throughSequence}`;

/** Rows for a project's change feed, one more than a page so that it can tell there are more. */
export const ofProjects = (
  sql: SqlClient.SqlClient,
  input: Window & { readonly limit?: number },
) => sql`SELECT sequence, 'thread', thread_id, event_type, '{}', thread_id FROM (
  SELECT * FROM orchestration_v2_progress_changes
  WHERE sequence > ${input.afterSequence}
    AND sequence <= ${input.throughSequence}
  ${input.limit === undefined ? sql`` : sql`ORDER BY sequence LIMIT ${input.limit + 1}`})`;

/**
 * Records one save at the sequences reserved through `revision`. Returns every thread whose evidence
 * it changed. While no plugin reads evidence, `named` is false and each thread only gets one
 * mark, which a plugin added later sees as a change without a name.
 */
export const record = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  revision: number,
  saved: ReadonlyArray<OrchestrationV2StoredEvent>,
  named: boolean,
) {
  const names = saved.flatMap(({ event }) =>
    "id" in event.payload
      ? [{ thread_id: event.threadId, event_type: event.type, entity_id: event.payload.id }]
      : [],
  );
  if (names.length === 0) return [];
  const rows = nameProgressChanges(revision, names).map(({ name, sequence }) => ({
    ...name,
    sequence,
  }));
  const marks = [...new Set(names.map((name) => name.thread_id))].map((thread_id) => ({
    thread_id,
    sequence: revision,
    metadata_sequence: revision,
  }));
  const results = yield* sql.batch([
    sql`UPDATE sqlite_sequence SET seq = MAX(seq, ${revision}) WHERE name = 'orchestration_events'`,
    named
      ? sql`INSERT INTO orchestration_v2_progress_changes ${sql.insert([rows[0]!, ...rows.slice(1)])}
        ON CONFLICT(entity_id, event_type) DO UPDATE SET
          sequence = excluded.sequence, thread_id = excluded.thread_id`
      : sql`INSERT INTO orchestration_v2_execution_evidence_changes ${sql.insert([marks[0]!, ...marks.slice(1)])}
        ON CONFLICT(thread_id) DO UPDATE SET
          sequence = excluded.sequence, metadata_sequence = excluded.metadata_sequence`,
    sql`SELECT changed.thread_id, thread.project_id FROM (
        SELECT thread_id FROM orchestration_v2_progress_changes
        WHERE sequence BETWEEN ${revision - names.length} AND ${revision}
        UNION
        SELECT thread_id FROM orchestration_v2_execution_evidence_changes
        WHERE sequence = ${revision}
      ) AS changed
      LEFT JOIN orchestration_v2_projection_threads AS thread USING (thread_id)`,
  ]);
  return results[2] as ReadonlyArray<{ thread_id: ThreadId; project_id: ProjectId | null }>;
});

const PRUNE_BATCH_SIZE = 1_000;
/** The feed asks for a resync below the event log's floor, so these names are never read again. */
export const prune = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  throughSequence: number,
  betweenPages: Effect.Effect<void>,
) {
  for (;;) {
    const removed = yield* sql`DELETE FROM orchestration_v2_progress_changes
      WHERE sequence IN (
        SELECT sequence FROM orchestration_v2_progress_changes
        WHERE sequence <= ${throughSequence} ORDER BY sequence LIMIT ${PRUNE_BATCH_SIZE}
      ) RETURNING 1`;
    yield* betweenPages;
    if (removed.length < PRUNE_BATCH_SIZE) return;
  }
});

export const latestSequence = (sql: SqlClient.SqlClient) =>
  sql<{ readonly sequence: number }>`SELECT ${latest(sql)} AS sequence`.pipe(
    NodeSqliteClient.readOnly,
    Effect.map(([row]) => row?.sequence ?? 0),
  );
