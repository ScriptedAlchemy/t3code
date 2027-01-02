import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

// Stored queue positions only order runs within one of these lanes; nothing keeps them comparable
// across lanes, so each lane is ordered by itself.
const LANES = ["completion", "notification", "message", "pullRequest"] as const;

function queueLane(
  message: Pick<OrchestrationV2ConversationMessage, "delegatedCompletion" | "notification">,
): (typeof LANES)[number] {
  if (message.delegatedCompletion !== undefined) return "completion";
  const source = message.notification?.source;
  if (source === undefined) return "message";
  return source.kind === "monitor" && source.pullRequest !== undefined
    ? "pullRequest"
    : "notification";
}

/** A delegated completion or wake notification, never moved by hand. */
export function isAutomaticCompletionRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
  run: OrchestrationV2Run,
): boolean {
  return projection.messages.some(
    (message) => message.id === run.userMessageId && queueLane(message) !== "message",
  );
}

const positionOf = (run: OrchestrationV2Run): number => run.queuePosition ?? run.ordinal;

const byQueuePosition = (left: OrchestrationV2Run, right: OrchestrationV2Run): number =>
  positionOf(left) - positionOf(right) || left.ordinal - right.ordinal;

/** Moves a run in front of `next` (`"first"` for the front, `undefined` for the end). Returns changed runs. */
export function moveQueuedRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
  moving: OrchestrationV2Run,
  next: OrchestrationV2Run | "first" | undefined,
): ReadonlyArray<OrchestrationV2Run> {
  const others = runs
    .filter((run) => run.id !== moving.id && (run.status === "queued" || run.queuePosition != null))
    .toSorted(byQueuePosition);
  const index =
    next === "first"
      ? 0
      : next === undefined
        ? others.length
        : others.findIndex((run) => run.id === next.id);
  // Right before `next`, so a steer that is out between `next` and the run ahead of it stays ahead.
  const target = next === "first" || next === undefined ? 0 : positionOf(next) - 1;
  let previous = 0;
  return others.toSpliced(index, 0, moving).flatMap((run) => {
    previous = Math.max(run === moving ? target : positionOf(run), previous + 1);
    return run.queuePosition === previous ? [] : [{ ...run, queuePosition: previous }];
  });
}

export function queuedRunsInDeliveryOrder(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
): ReadonlyArray<OrchestrationV2Run> {
  const queued = projection.runs.filter((run) => run.status === "queued");
  if (queued.length < 2) return queued;

  const queuedIds = new Set(queued.map((run) => run.userMessageId));
  const laneByMessageId = new Map<MessageId, (typeof LANES)[number]>();
  for (const message of projection.messages) {
    if (queuedIds.has(message.id)) laneByMessageId.set(message.id, queueLane(message));
  }
  queued.sort(byQueuePosition);
  const laneOf = (run: OrchestrationV2Run) => laneByMessageId.get(run.userMessageId) ?? "message";
  if (queued.every((run) => laneOf(run) === "message")) return queued;
  const lanes = LANES.filter((lane) => lane !== "pullRequest").map((lane) => ({
    runs: queued.filter((run) => laneOf(run) === lane),
    index: 0,
  }));
  // Each lane keeps its queue order and the lanes interleave by request time, so no kind can
  // hold another back while more of it keeps arriving.
  const ordered: Array<OrchestrationV2Run> = [];
  for (;;) {
    let next:
      | { readonly lane: (typeof lanes)[number]; readonly run: OrchestrationV2Run }
      | undefined;
    for (const lane of lanes) {
      const run = lane.runs[lane.index];
      if (
        run !== undefined &&
        (next === undefined ||
          DateTime.toEpochMillis(run.requestedAt) < DateTime.toEpochMillis(next.run.requestedAt))
      ) {
        next = { lane, run };
      }
    }
    // Pull request news can pile up behind a busy turn, so it waits for all other queued work.
    if (next === undefined) {
      return [...ordered, ...queued.filter((run) => laneOf(run) === "pullRequest")];
    }
    ordered.push(next.run);
    next.lane.index += 1;
  }
}
