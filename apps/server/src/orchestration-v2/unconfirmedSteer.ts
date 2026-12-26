import { UNCONFIRMED_DELIVERY_TITLES } from "@t3tools/shared/orchestrationV2Timeline";
import { type MessageId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type * as DateTime from "effect/DateTime";

type Steer = Extract<OrchestrationV2TurnItem, { type: "user_message" }>;

export const isPendingSteer = (item: OrchestrationV2TurnItem): item is Steer =>
  item.type === "user_message" &&
  item.status === "pending" &&
  (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer");

export type SteerSignal = "offer" | "refused" | "read" | "unknown" | "stop" | "archive" | "end";

// Only an explicit refusal restores permission to send. A missing receipt, even on a clean
// turn end, says nothing about what the agent read. A terminal item never reopens.
export function decideSteer(
  item: Steer,
  signal: SteerSignal,
): "settled" | "offer" | "read" | "next" | "notice" {
  // Archive and deletion also cancel a refused steer already moved to the queue.
  if (
    signal === "archive" &&
    item.status === "pending" &&
    item.inputIntent === "queued_turn" &&
    item.steerUnsent
  )
    return "notice";
  if (!isPendingSteer(item)) return "settled";
  switch (signal) {
    case "offer":
      return item.steerUnsent ? "offer" : "notice";
    case "refused":
      return "next";
    case "read":
      return "read";
    case "end":
      return item.steerUnsent ? "next" : "notice";
    case "unknown":
    case "stop":
    case "archive":
      return "notice";
  }
}

export function steerUpdates(
  item: Steer,
  signal: SteerSignal,
  now: DateTime.Utc,
): ReadonlyArray<OrchestrationV2TurnItem> {
  const { steerUnsent: _, ...current } = item;
  switch (decideSteer(item, signal)) {
    case "settled":
      return [];
    case "offer":
      return [{ ...current, updatedAt: now }];
    case "next":
      return item.steerUnsent ? [] : [{ ...current, steerUnsent: true, updatedAt: now }];
    case "read":
      return [
        { ...current, steerUnsent: false, status: "completed", completedAt: now, updatedAt: now },
      ];
    case "notice":
      return [
        { ...current, status: "cancelled", completedAt: now, updatedAt: now },
        unconfirmedSteerNotice({
          ...current,
          now,
          ...(signal === "stop" ? { stopped: true } : {}),
        }),
      ];
  }
}

/**
 * Tells the user that the agent may have a steer that will not be sent again. The failed request
 * and the failed session can both report one steer, so the id comes from its message.
 */
const unconfirmedSteerNotice = (
  input: Pick<
    OrchestrationV2TurnItem,
    "threadId" | "runId" | "nodeId" | "providerThreadId" | "providerTurnId"
  > & {
    readonly messageId: MessageId;
    readonly text: string;
    readonly now: DateTime.Utc;
    /** Stop reached the steer before the agent read it. */
    readonly stopped?: true;
  },
): OrchestrationV2TurnItem => ({
  id: TurnItemId.make(`turn-item:unconfirmed-steer:${input.messageId}`),
  threadId: input.threadId,
  runId: input.runId,
  nodeId: input.nodeId,
  providerThreadId: input.providerThreadId ?? null,
  providerTurnId: input.providerTurnId ?? null,
  nativeItemRef: null,
  parentItemId: null,
  // EventSink allocates the real position, after the run's existing items.
  ordinal: 0,
  type: "system_notice",
  status: "completed",
  title: UNCONFIRMED_DELIVERY_TITLES.steer,
  // The action comes first, because a collapsed notice shows only its first line.
  message: input.stopped
    ? `Resend your steer if you still need it. The agent did not confirm reading it before Stop, so it may not have been delivered: "${input.text}"`
    : `Resend your steer if you still need it. The agent did not confirm reading it, so it was not sent again: "${input.text}"`,
  startedAt: input.now,
  completedAt: input.now,
  updatedAt: input.now,
});
