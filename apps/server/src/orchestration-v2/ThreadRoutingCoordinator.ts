import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as ProjectionStore from "./ProjectionStore.ts";

const settlement = (event: OrchestrationV2DomainEvent) => {
  if (event.type === "run.policy-released")
    return { id: event.payload.runId, status: "cancelled" as const };
  if (event.type !== "run.updated") return undefined;
  switch (event.payload.status) {
    case "completed":
    case "failed":
    case "interrupted":
    case "cancelled":
      return { id: event.payload.id, status: event.payload.status };
    case "rolled_back":
      return { id: event.payload.id, status: "cancelled" as const };
    default:
      return undefined;
  }
};

/** Called inside every EventSink write transaction, before appending the child event. A crash
 * persists both terminal transitions or neither, with no plugin callback or wake to replay.
 */
export const addSettlements = Effect.fnUntraced(function* (
  input: ReadonlyArray<OrchestrationV2DomainEvent>,
  sql: SqlClient.SqlClient,
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  ids: IdAllocator.IdAllocatorV2["Service"],
) {
  // Stop plans under a thread lock, while child terminals can commit in a separate
  // provider transaction. Preserve the first committed terminal state on a later Stop.
  const alreadyTerminal = new Map<RunId, OrchestrationV2Run>();
  for (const event of input) {
    if (
      event.type !== "run.updated" ||
      !event.payload.routingCoordinator ||
      event.payload.status !== "interrupted"
    )
      continue;
    const current = yield* projections.getRun(event.threadId, event.payload.id);
    if (current?.routingCoordinator && current.completedAt !== null)
      alreadyTerminal.set(current.id, current);
  }
  const retained =
    alreadyTerminal.size === 0
      ? input
      : input.filter((event) => {
          const parent = event.runId === undefined ? undefined : alreadyTerminal.get(event.runId);
          if (!parent) return true;
          if (event.type === "run.updated") return event.payload.id !== parent.id;
          if (event.type === "run-attempt.updated")
            return event.payload.id !== parent.activeAttemptId;
          if (event.type === "node.updated") return event.payload.id !== parent.rootNodeId;
          return true;
        });
  const plannedParents = new Set(
    retained.flatMap((event) =>
      event.type === "run.updated" &&
      event.payload.routingCoordinator !== undefined &&
      settlement(event) !== undefined
        ? [event.payload.id]
        : [],
    ),
  );
  const events: OrchestrationV2DomainEvent[] = [];
  for (const event of retained) {
    const terminal = settlement(event);
    if (!terminal) continue;
    const candidates = yield* sql<{ run_id: RunId; thread_id: ThreadId }>`SELECT run_id, thread_id
      FROM orchestration_v2_projection_runs
      WHERE json_valid(payload_json) AND json_type(payload_json, '$.routingCoordinator') = 'object'
        AND json_extract(payload_json, '$.routingCoordinator.childRunId') = ${terminal.id}
        AND json_extract(payload_json, '$.routingCoordinator.childThreadId') = ${event.threadId}
        AND status = 'running'`;
    const candidate = candidates[0];
    if (!candidate || plannedParents.has(candidate.run_id)) continue;
    const parent = yield* projections.getRun(candidate.thread_id, candidate.run_id);
    if (
      !parent?.routingCoordinator ||
      parent.rootNodeId === null ||
      parent.activeAttemptId === null
    )
      continue;
    const source = yield* projections.getThreadRecords(parent.threadId, ["nodes", "attempts"], {
      nodeIds: [parent.rootNodeId],
      attemptIds: [parent.activeAttemptId],
    });
    const root = source.nodes[0];
    const attempt = source.attempts[0];
    if (!root || !attempt)
      return yield* Effect.die("Routing coordinator lost its recorded root or attempt.");
    const common = {
      threadId: parent.threadId,
      runId: parent.id,
      nodeId: root.id,
      occurredAt: event.occurredAt,
      providerInstanceId: parent.providerInstanceId,
    };
    const state = { status: terminal.status, completedAt: event.occurredAt };
    const eventId = () => ids.allocate.event({ threadId: parent.threadId });
    events.push(
      {
        ...common,
        id: yield* eventId(),
        type: "run-attempt.updated",
        payload: { ...attempt, ...state },
      },
      { ...common, id: yield* eventId(), type: "node.updated", payload: { ...root, ...state } },
      {
        ...common,
        id: yield* eventId(),
        type: "run.updated",
        payload: { ...parent, ...state } satisfies OrchestrationV2Run,
      },
    );
    plannedParents.add(parent.id);
  }
  return events.length === 0 ? retained : [...retained, ...events];
});
