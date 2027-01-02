import { NodeId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { STEP_NODE_ITEM_TYPES } from "./threadHistoryPaging.ts";

/** ProjectionStore's own SQL for the step nodes it does not store. */
interface Rebuild {
  /** Ends in a WHERE clause over `item`, a turn item. */
  readonly rows: (
    threadId: ThreadId,
    filter: { readonly nodeIds: ReadonlyArray<NodeId> },
  ) => Statement.Fragment;
  readonly payload: Statement.Fragment;
}
const rebuilds = new WeakMap<SqlClient.SqlClient, Rebuild>();
export const provide = (sql: SqlClient.SqlClient, rebuild: Rebuild) => {
  rebuilds.set(sql, rebuild);
};

// Two items can name one node. T3's thread view takes the first in the timeline.
const firstOfItsNode = (sql: SqlClient.SqlClient) => sql`NOT EXISTS (
  SELECT 1 FROM orchestration_v2_projection_turn_items AS earlier
    INDEXED BY orchestration_v2_projection_turn_items_node_ordinal_idx
  WHERE earlier.node_id = item.node_id AND earlier.ordinal <= item.ordinal
    AND (earlier.ordinal, earlier.turn_item_id) < (item.ordinal, item.turn_item_id)
    AND earlier.thread_id = item.thread_id AND earlier.type IN ${sql.in(STEP_NODE_ITEM_TYPES)})`;

/** The nodes T3 rebuilds of these ids, one row each. */
export const rows = (sql: SqlClient.SqlClient, threadId: ThreadId, ids: ReadonlyArray<string>) => {
  const rebuild = rebuilds.get(sql);
  if (rebuild === undefined) throw new Error("No projection store provides step nodes.");
  const nodeIds = ids.map((id) => NodeId.make(id));
  return sql`SELECT node_id, thread_id, run_id, status, ${rebuild.payload} AS payload_json
    FROM (${rebuild.rows(threadId, { nodeIds })} AND ${firstOfItsNode(sql)})`;
};

/** Stored and rebuilt nodes of these ids, in place of the node table. */
export const withStored = (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  ids: ReadonlyArray<string>,
) => sql`(
  SELECT node_id, thread_id, payload_json FROM orchestration_v2_projection_nodes
  WHERE node_id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
  UNION ALL
  SELECT node_id, thread_id, payload_json FROM (${rows(sql, threadId, ids)})
)`;

/** Where a page of nodes ended: among the stored ones, or among the items of the rebuilt ones. */
export type NodePosition =
  | { readonly in: "stored"; readonly runId: string | null; readonly row: number }
  | { readonly in: "items"; readonly ordinal: number; readonly itemId: string };
interface Listed {
  readonly id: string;
  readonly runId: RunId | null;
  readonly characters: number;
  readonly position: NodePosition;
}
interface PageInput {
  readonly threadId: ThreadId;
  readonly runId?: RunId;
  readonly activeOnly: boolean;
  readonly after?: { readonly id: string; readonly position: NodePosition };
  readonly limit: number;
}

const storedPage = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, input: PageInput) {
  const { threadId, runId, activeOnly, limit, after } = input;
  const select = (where: Statement.Fragment, count: number) =>
    sql<{ id: string; runId: RunId | null; characters: number; row: number }>`
      SELECT node_id AS id, run_id AS "runId", length(payload_json) AS characters, rowid AS row
      FROM orchestration_v2_projection_nodes INDEXED BY ${
        activeOnly
          ? sql`orchestration_v2_projection_nodes_evidence_active_idx`
          : sql`orchestration_v2_projection_nodes_thread_run_idx`
      }
      WHERE thread_id = ${threadId} AND ${where}
      ORDER BY ${activeOnly ? sql`node_id` : sql`run_id, rowid`} LIMIT ${count}
    `;
  const ofRun = runId === undefined ? sql`TRUE` : sql`run_id = ${runId}`;
  const listed = (found: Effect.Success<ReturnType<typeof select>>) =>
    found.map(({ row, ...node }): Listed => ({
      ...node,
      position: { in: "stored", runId: node.runId, row },
    }));
  if (activeOnly)
    return listed(
      yield* select(
        sql`status IN ('pending', 'running', 'waiting') AND ${ofRun}
          ${after === undefined ? sql`` : sql`AND node_id > ${after.id}`}`,
        limit,
      ),
    );
  if (after?.position.in !== "stored") return listed(yield* select(ofRun, limit));
  const last = after.position;
  const sameRun = yield* select(sql`run_id IS ${last.runId} AND rowid > ${last.row}`, limit);
  if (runId !== undefined || sameRun.length === limit) return listed(sameRun);
  const laterRuns = last.runId === null ? sql`run_id IS NOT NULL` : sql`run_id > ${last.runId}`;
  return listed([...sameRun, ...(yield* select(laterRuns, limit - sameRun.length))]);
});

const rebuiltPage = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, input: PageInput) {
  const found: Array<Listed> = [];
  let after = input.after?.position.in === "items" ? input.after.position : undefined;
  while (found.length < input.limit) {
    const limit = input.limit - found.length;
    const planned = yield* sql<{ nodeId: string; itemId: string; ordinal: number }>`
      SELECT item.node_id AS "nodeId", item.turn_item_id AS "itemId", item.ordinal
      FROM orchestration_v2_projection_turn_items AS item INDEXED BY ${
        input.activeOnly
          ? sql`orchestration_v2_projection_turn_items_active_ordinal_idx`
          : input.runId === undefined
            ? sql`orchestration_v2_projection_turn_items_window_ordinal_idx`
            : sql`orchestration_v2_projection_turn_items_fold_run_idx`
      }
      WHERE item.thread_id = ${input.threadId}
        ${input.runId === undefined ? sql`` : sql`AND item.run_id = ${input.runId}`}
        ${input.activeOnly ? sql`AND item.status IN ('pending', 'running', 'waiting')` : sql`AND item.inline_work_output >= 0`}
        ${after === undefined ? sql`` : sql`AND (item.ordinal, item.turn_item_id) > (${after.ordinal}, ${after.itemId})`}
        AND item.node_id IS NOT NULL AND item.type IN ${sql.in(STEP_NODE_ITEM_TYPES)}
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_nodes WHERE node_id = item.node_id
        )
        AND ${firstOfItsNode(sql)}
      ORDER BY item.ordinal, item.turn_item_id LIMIT ${limit}
    `;
    const last = planned.at(-1);
    if (last === undefined) break;
    // The store's own rule has the last word on which of these are steps, and what they say.
    const nodeIds = planned.map((item) => item.nodeId);
    const nodes = new Map(
      (yield* sql<{ id: string; runId: RunId | null; characters: number }>`
        SELECT node_id AS id, run_id AS "runId", length(payload_json) AS characters
        FROM (${rows(sql, input.threadId, nodeIds)})
      `).map((node) => [node.id, node]),
    );
    for (const { nodeId, ...position } of planned) {
      const node = nodes.get(nodeId);
      if (node !== undefined) found.push({ ...node, position: { in: "items", ...position } });
    }
    after = { in: "items", ordinal: last.ordinal, itemId: last.itemId };
    if (planned.length < limit) break;
  }
  return found;
});

/**
 * A page of a thread's nodes: stored ones, then those T3 rebuilds. Each half follows an index, so a
 * page starts where the last one ended. No index holds all nodes of a thread by id.
 */
export const page = Effect.fn("stepNodes.page")(function* (
  sql: SqlClient.SqlClient,
  input: PageInput,
) {
  const stored = input.after?.position.in === "items" ? [] : yield* storedPage(sql, input);
  if (stored.length === input.limit) return stored;
  const limit = input.limit - stored.length;
  return [...stored, ...(yield* rebuiltPage(sql, { ...input, limit }))];
});
