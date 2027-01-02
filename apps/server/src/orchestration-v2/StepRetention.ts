import { OrchestrationV2TurnItemJson } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type { OrchestrationEventStore } from "../persistence/OrchestrationEventStore.ts";
import {
  DEFERRED_COMMAND_MESSAGE_CONDITION,
  JAVASCRIPT_TRIM_WHITESPACE,
} from "./deferredCommandMessage.ts";
import { ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION } from "./ProjectionStore.ts";
import { DEFERRED_WORK_ITEM_TYPES } from "./threadHistoryPaging.ts";
import { expireToolItemOutput } from "./toolItemStorage.ts";

// A subagent's answer is stored in its parent, so its own steps age out first.
const SUBAGENT_IDLE_DAYS = 2;
const THREAD_IDLE_DAYS = 30;
// Agents still look up output from just before a compaction for some hours after it.
const COMPACTED_OUTPUT_DAYS = 2;

const THREAD_PAGE_SIZE = 500;
// Bounds how long one statement holds the writer; see PURGE_BATCH_SIZE in ProjectionMaintenance.
const STEP_BATCH_SIZE = 50;
// Each of these rows can hold megabytes, and a page is parsed in one go.
const OUTPUT_PAGE_SIZE = 10;
// Smaller rows save less than the write costs.
const MIN_EXPIRED_ITEM_BYTES = 4 * 1024;

const decodeItem = Schema.decodeUnknownOption(Schema.fromJsonString(OrchestrationV2TurnItemJson));
const encodeItem = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2TurnItemJson));

/** Names the row that holds the newest compaction whose earlier output is already gone. */
export const expiredOutputMark = (threadId: string) => `expired-output:${threadId}`;

/** CTE of threads whose history a live run fork, or a fork of it, still shows, or a pending merge-back reads. */
export const shownThreads = (sql: SqlClient.SqlClient) => sql`shown(thread_id) AS (
    SELECT CASE WHEN json_valid(payload_json)
      THEN json_extract(payload_json, '$.forkedFrom.threadId') END
    FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL
      AND (CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.forkedFrom.type') END) = 'run'
    UNION
    SELECT transfer.source_thread_id
    FROM orchestration_v2_projection_context_transfers AS transfer
    JOIN orchestration_v2_projection_threads AS target
      ON target.thread_id = transfer.target_thread_id
    WHERE transfer.type = 'merge_back' AND transfer.status = 'pending'
      AND target.deleted_at IS NULL
    UNION
    SELECT CASE WHEN json_valid(fork.payload_json)
      THEN CASE WHEN json_extract(fork.payload_json, '$.forkedFrom.type') = 'run'
        THEN json_extract(fork.payload_json, '$.forkedFrom.threadId') END
      -- A damaged fork row no longer names its source, but the transfer that made the fork does.
      ELSE (
        SELECT transfer.source_thread_id
        FROM orchestration_v2_projection_context_transfers AS transfer
        WHERE transfer.type = 'fork' AND transfer.target_thread_id = fork.thread_id
      ) END
    FROM shown
    JOIN orchestration_v2_projection_threads AS fork ON fork.thread_id = shown.thread_id
  )`;

/**
 * Deletes tool calls, their output and reasoning that nobody reads anymore. Messages, answers,
 * failed steps, checkpoints and anything the timeline shows inline stay.
 */
export const makeStepRetention = (
  sql: SqlClient.SqlClient,
  invalidate: OrchestrationEventStore["Service"]["invalidateRetainedSteps"],
) => {
  const stepTypes = sql.in(DEFERRED_WORK_ITEM_TYPES);
  // Both rules check this again in their write, since a pass runs for hours beside new forks.
  const protectedThread = sql`(
    -- Restoring files checks a side chat's steps to learn whether it touched them.
    -- A damaged row may be a side chat.
    CASE WHEN json_valid(thread.payload_json)
      THEN json_extract(thread.payload_json, '$.lineage.sideChat') IS 1 ELSE 1 END
    OR thread.thread_id IN (
      WITH RECURSIVE ${shownThreads(sql)}
      SELECT thread_id FROM shown WHERE thread_id IS NOT NULL
    )
    OR EXISTS (
      SELECT 1 FROM orchestration_v2_projection_context_transfers AS transfer
      WHERE transfer.source_thread_id = thread.thread_id AND transfer.type = 'merge_back'
        AND NOT json_valid(transfer.payload_json)
    )
    -- The next prompt sends an unsent handoff, which names tool calls the agent can look up here.
    -- A merge-back names those of its source. A finished turn ends the wait, sent or not, unless
    -- it was a slash command, which leaves the handoff for the turn after it.
    OR EXISTS (
      SELECT 1 FROM orchestration_v2_projection_context_handoffs AS handoff
      CROSS JOIN orchestration_v2_projection_runs AS target
        ON target.run_id = handoff.target_run_id
      JOIN orchestration_v2_projection_threads AS receiver
        ON receiver.thread_id = handoff.thread_id AND receiver.deleted_at IS NULL
      WHERE (
          (handoff.thread_id = thread.thread_id AND handoff.strategy <> 'fork_delta_summary')
          OR handoff.context_handoff_id IN (
            SELECT CASE WHEN json_valid(transfer.payload_json)
              THEN json_extract(transfer.payload_json, '$.resolution.contextHandoffId') END
            FROM orchestration_v2_projection_context_transfers AS transfer
            WHERE transfer.source_thread_id = thread.thread_id AND transfer.type = 'merge_back'
          )
        )
        AND handoff.status = 'ready'
        AND CASE WHEN json_valid(handoff.payload_json) THEN
          json_type(handoff.payload_json, '$.history') = 'object'
          AND COALESCE(json_extract(handoff.payload_json, '$.delivery.status'), 'pending') = 'pending'
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs AS finished
            WHERE finished.thread_id = target.thread_id AND finished.ordinal >= target.ordinal
              AND finished.status = 'completed'
              AND CASE WHEN json_valid(finished.payload_json) THEN NOT EXISTS (
                -- Match isSlashCommandMessage. Only a slash in the first word denotes a path.
                SELECT 1 FROM (
                  SELECT CASE
                    WHEN NOT json_valid(prompt.payload_json) THEN NULL
                    WHEN ${sql.literal(DEFERRED_COMMAND_MESSAGE_CONDITION)}
                      THEN substr(trim(json_extract(prompt.payload_json, '$.text'), ${JAVASCRIPT_TRIM_WHITESPACE}), 2)
                    ELSE '' END AS tail
                  FROM orchestration_v2_projection_messages AS prompt
                  WHERE prompt.message_id = json_extract(finished.payload_json, '$.userMessageId')
                )
                WHERE tail IS NULL OR (
                  tail GLOB ${`[^${JAVASCRIPT_TRIM_WHITESPACE}/]*`}
                  AND (instr(tail, '/') = 0 OR substr(tail, 1, instr(tail, '/')) GLOB ${`*[${JAVASCRIPT_TRIM_WHITESPACE}]*`})
                )
              ) END
          )
        ELSE 1 END
    )
  )`;
  // A provider's own subagent works in turns without a run.
  const working = sql`(
    EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs AS run
      WHERE run.thread_id = thread.thread_id
        AND run.status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
    )
    OR EXISTS (
      SELECT 1 FROM orchestration_v2_projection_nodes AS root
        INDEXED BY orchestration_v2_projection_nodes_live_idx
      WHERE root.thread_id = thread.thread_id AND root.kind = 'root_turn' AND root.run_id IS NULL
        AND root.status IN ('pending', 'starting', 'running', 'waiting')
    )
  )`;

  // Deleting a thread frees the recording that a preview_recording_stop result names.
  const unread = sql`status IN ('completed', 'interrupted', 'cancelled')
    AND inline_work_output = 0
    AND NOT (type = 'dynamic_tool'
      AND CASE WHEN json_valid(payload_json)
        THEN COALESCE(json_extract(payload_json, '$.toolName'), '') LIKE '%preview_recording_stop'
        ELSE 1 END)`;

  const deleteIdleSteps = Effect.fnUntraced(function* (
    now: DateTime.Utc,
    betweenPages: Effect.Effect<void>,
  ) {
    const idleSince = (days: number) => DateTime.formatIso(DateTime.subtract(now, { days }));
    let deleted = 0;
    for (let cursor = 0; ;) {
      const threads = yield* sql<{
        readonly row_id: number;
        readonly thread_id: string;
        readonly updated_at: string;
        readonly idle: number;
      }>`
        SELECT thread.rowid AS row_id, thread.thread_id, thread.updated_at,
          thread.deleted_at IS NULL
            AND thread.updated_at <= CASE
              WHEN CASE WHEN json_valid(thread.payload_json)
                THEN json_extract(thread.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                  OR (json_type(thread.payload_json, '$.delegatedFrom') = 'object'
                    AND json_type(thread.payload_json, '$.takenOver') IS NOT 'object') END
              THEN ${idleSince(SUBAGENT_IDLE_DAYS)} ELSE ${idleSince(THREAD_IDLE_DAYS)}
            END
            AND NOT ${protectedThread} AND NOT ${working}
            -- Most idle threads were emptied by an earlier pass; do not open a write for them.
            AND EXISTS (
              SELECT 1 FROM orchestration_v2_projection_turn_items
                INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
              WHERE thread_id = thread.thread_id AND type IN ${stepTypes} AND ${unread}
            ) AS idle
        FROM orchestration_v2_projection_threads AS thread
        WHERE thread.rowid > ${cursor}
        ORDER BY thread.rowid LIMIT ${THREAD_PAGE_SIZE}
      `.pipe(NodeSqliteClient.readOnly);
      yield* betweenPages;
      for (const thread of threads) {
        if (thread.idle !== 1) continue;
        for (;;) {
          const removed = yield* sql.withTransaction(
            Effect.gen(function* () {
              const rows = yield* sql<{ readonly id: string; readonly node_id: string | null }>`
                DELETE FROM orchestration_v2_projection_turn_items
                WHERE rowid IN (
                  SELECT rowid FROM orchestration_v2_projection_turn_items
                    INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
                  WHERE thread_id = ${thread.thread_id} AND type IN ${stepTypes} AND ${unread}
                  LIMIT ${STEP_BATCH_SIZE}
                )
                  -- The thread may have woken or been forked since it was read.
                  AND EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_threads AS thread
                    WHERE thread.thread_id = ${thread.thread_id}
                      AND thread.updated_at = ${thread.updated_at}
                      AND NOT ${protectedThread} AND NOT ${working}
                  )
                RETURNING turn_item_id AS id, node_id
              `;
              if (rows.length === 0) return 0;
              yield* sql`
                DELETE FROM orchestration_v2_turn_item_positions
                WHERE thread_id = ${thread.thread_id}
                  AND turn_item_id IN ${sql.in(rows.map((row) => row.id))}
              `;
              yield* sql`
                DELETE FROM orchestration_v2_projection_nodes
                WHERE node_id IN ${sql.in(rows.flatMap((row) => row.node_id ?? []))}
                  AND kind IN ('tool_call', 'reasoning')
              `;
              yield* invalidate(thread.thread_id);
              return rows.length;
            }),
          );
          deleted += removed;
          yield* Effect.yieldNow;
          yield* betweenPages;
          if (removed < STEP_BATCH_SIZE) break;
        }
      }
      const last = threads.at(-1);
      if (last === undefined || threads.length < THREAD_PAGE_SIZE) return deleted;
      cursor = last.row_id;
    }
  });

  const expireCompactedOutput = Effect.fnUntraced(function* (
    now: DateTime.Utc,
    betweenPages: Effect.Effect<void>,
  ) {
    const cutoff = DateTime.formatIso(DateTime.subtract(now, { days: COMPACTED_OUTPUT_DAYS }));
    const oldCompaction = sql`
      compaction.type = 'compaction' AND compaction.status = 'completed'
      AND compaction.updated_at <= ${cutoff}
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs AS run
        WHERE run.run_id = compaction.run_id AND run.status = 'rolled_back'
      )`;
    // A scheduled task or another provider compacts only its own conversation.
    const compactedPast = sql`EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items AS compaction
        INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
      WHERE compaction.thread_id = item.thread_id AND ${oldCompaction}
        AND compaction.provider_thread_id IS item.provider_thread_id
        AND compaction.ordinal > item.ordinal
        -- A command can start before a compaction and print its result after it.
        AND compaction.updated_at >= item.updated_at
    )`;
    const threads = yield* sql<{
      readonly thread_id: string;
      readonly after: number;
      readonly before: number;
    }>`
      SELECT * FROM (
        SELECT thread.thread_id,
          COALESCE((
            SELECT last_sequence FROM orchestration_v2_projection_metadata
            WHERE projection_name = ${expiredOutputMark("")} || thread.thread_id
          ), -1) AS after,
          (
            SELECT MAX(compaction.ordinal) FROM orchestration_v2_projection_turn_items AS compaction
              INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
            WHERE compaction.thread_id = thread.thread_id AND ${oldCompaction}
          ) AS before
        FROM orchestration_v2_projection_threads AS thread
        WHERE thread.deleted_at IS NULL AND NOT ${protectedThread}
      ) WHERE before > after
    `.pipe(NodeSqliteClient.readOnly);
    let expired = 0;
    for (const { thread_id: threadId, after, before } of threads) {
      yield* betweenPages;
      const mark = (ordinal: number) => sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES (
          ${expiredOutputMark(threadId)}, ${ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
          ${ordinal}, ${DateTime.formatIso(now)}
        )
        ON CONFLICT (projection_name) DO UPDATE SET
          last_sequence = excluded.last_sequence, updated_at = excluded.updated_at
      `;
      for (let cursor = after; ;) {
        const rows = yield* sql<{
          readonly row_id: number;
          readonly ordinal: number;
          readonly payload_json: string;
        }>`
          SELECT rowid AS row_id, ordinal, payload_json
          FROM orchestration_v2_projection_turn_items AS item
            INDEXED BY orchestration_v2_projection_turn_items_window_ordinal_idx
          WHERE thread_id = ${threadId} AND ordinal > ${cursor} AND ordinal < ${before}
            AND inline_work_output >= 0
            AND type IN ('command_execution', 'dynamic_tool')
            AND octet_length(payload_json) > ${MIN_EXPIRED_ITEM_BYTES} AND ${unread}
            AND ${compactedPast}
          ORDER BY ordinal LIMIT ${OUTPUT_PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        const updates = rows.flatMap((row) => {
          const item = decodeItem(row.payload_json);
          if (item._tag === "None") return [];
          if (item.value.type !== "command_execution" && item.value.type !== "dynamic_tool")
            return [];
          const payload = encodeItem(expireToolItemOutput(item.value));
          if (payload === row.payload_json) return [];
          return [
            sql`
            UPDATE orchestration_v2_projection_turn_items AS item SET payload_json = ${payload}
            WHERE item.rowid = ${row.row_id} AND item.thread_id = ${threadId}
              AND item.payload_json = ${row.payload_json} AND ${compactedPast}
              AND EXISTS (
                SELECT 1 FROM orchestration_v2_projection_threads AS thread
                WHERE thread.thread_id = item.thread_id AND NOT ${protectedThread}
              )
            RETURNING 1
          `,
          ];
        });
        const done = rows.length < OUTPUT_PAGE_SIZE;
        cursor = rows.at(-1)?.ordinal ?? cursor;
        expired += yield* sql.withTransaction(
          Effect.gen(function* () {
            const results = yield* sql.batch([...updates, mark(done ? before : cursor)]);
            const count = results.slice(0, updates.length).filter((rows) => rows.length > 0).length;
            if (count > 0) yield* invalidate(threadId);
            return count;
          }),
        );
        yield* Effect.yieldNow;
        yield* betweenPages;
        if (done) break;
      }
    }
    return expired;
  });

  return { deleteIdleSteps, expireCompactedOutput };
};
