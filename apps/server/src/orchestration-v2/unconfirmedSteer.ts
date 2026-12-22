import { type OrchestrationV2TurnItem, type MessageId, TurnItemId } from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";

/**
 * Tells the user that the agent may have a steer that will not be sent again. The failed request
 * and the failed session can both report one steer, so the id comes from its message.
 */
export const unconfirmedSteerNotice = (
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
  title: "Steer delivery not confirmed",
  message: input.stopped
    ? `The agent did not confirm reading your steer before Stop. It may not have been delivered. Resend it if needed: "${input.text}"`
    : `The connection to the agent failed before it confirmed your steer, so it was not sent again. Resend it if the agent does not act on it: "${input.text}"`,
  startedAt: input.now,
  completedAt: input.now,
  updatedAt: input.now,
});
