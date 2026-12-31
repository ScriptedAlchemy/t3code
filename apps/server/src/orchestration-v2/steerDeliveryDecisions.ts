// steerDelivery.tla.ts model-checks these functions, so this file imports nothing at runtime.
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";

export type SteerSignal = "offer" | "refused" | "read" | "unknown" | "stop" | "archive" | "end";

/** The fields of a stored steer that decide what a signal does to it. */
export interface SteerFields {
  readonly type: OrchestrationV2TurnItem["type"];
  readonly status: OrchestrationV2TurnItem["status"];
  readonly inputIntent?: Extract<OrchestrationV2TurnItem, { type: "user_message" }>["inputIntent"];
  readonly steerUnsent?: boolean | undefined;
}

type Steer = Extract<OrchestrationV2TurnItem, { type: "user_message" }>;

export function isPendingSteer(item: OrchestrationV2TurnItem): item is Steer;
export function isPendingSteer(item: SteerFields): boolean;
export function isPendingSteer(item: SteerFields): boolean {
  return (
    item.type === "user_message" &&
    item.status === "pending" &&
    (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
  );
}

// Only an explicit refusal restores permission to send. A missing receipt, even on a clean
// turn end, says nothing about what the agent read. A terminal item never reopens.
export function decideSteer(
  item: SteerFields,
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
    case "stop":
      return "notice";
    case "archive":
      return "notice";
    case "unknown":
      return "notice";
  }
}

/**
 * The stored fields after a signal, and whether the user is told in the same write. Undefined
 * when nothing changes.
 */
export function settleSteer<Item extends SteerFields>(item: Item, signal: SteerSignal) {
  const { steerUnsent: _, ...current } = item;
  switch (decideSteer(item, signal)) {
    case "settled":
      return undefined;
    case "offer":
      return { item: current, notice: false };
    case "next":
      return item.steerUnsent
        ? undefined
        : { item: { ...current, steerUnsent: true }, notice: false };
    case "read":
      return {
        item: { ...current, steerUnsent: false, status: "completed" as const },
        notice: false,
      };
    case "notice":
      return { item: { ...current, status: "cancelled" as const }, notice: true };
  }
}

/** The failed request and the failed session can both report one steer, under this one id. */
export function unconfirmedSteerNoticeId(input: {
  readonly messageId: string;
  readonly now: unknown;
}) {
  return `turn-item:unconfirmed-steer:${input.messageId}`;
}

/**
 * Preparation can outlive the turn. Once its end can queue a waiting message, an old worker must
 * no longer be able to claim that same message.
 */
export function mayClaimSteer(
  run: { readonly active: boolean; readonly activeAttemptId: string | null },
  attemptId: string | null,
) {
  return run.active && run.activeAttemptId === attemptId;
}

/** What the end of the server process says about every steer it left open. */
export const PROCESS_LOSS_SIGNAL = "end" as "end" | undefined;

/** A replacement prompt the provider confirmed it dropped proves its steers unsent. */
export function closingSignal<Id extends string>(
  messageId: Id,
  signal: "end" | "stop" | "archive" | undefined,
  dropped: ReadonlyArray<Id> | undefined,
) {
  return dropped?.includes(messageId) ? ("refused" as const) : signal;
}

/**
 * Which outbox rows can still show what happened to a steer. A clean shutdown on an older server
 * cancelled a steer before its first claim, leaving the optimistic completion in the transcript.
 * User cancellations are never revived. `match` states the rule as SQL or over one row.
 */
export function recoverableSteerEffect<Condition>(match: {
  readonly statusIn: (statuses: ReadonlyArray<"pending" | "running" | "cancelled">) => Condition;
  readonly neverAttempted: () => Condition;
  readonly lastError: (error: string) => Condition;
  readonly both: (left: Condition, right: Condition) => Condition;
  readonly either: (left: Condition, right: Condition) => Condition;
}): Condition {
  return match.either(
    match.statusIn(["pending", "running"]),
    match.both(
      match.statusIn(["cancelled"]),
      match.both(
        match.neverAttempted(),
        match.lastError(
          "Cancelled because the server shut down before the provider work completed.",
        ),
      ),
    ),
  );
}

/**
 * Older servers completed a steer when they enqueued it. Only an unclaimed outbox row proves
 * that such a steer was never sent.
 */
export function legacySteerSignal(input: {
  readonly status: OrchestrationV2TurnItem["status"];
  readonly steerUnsent: boolean | undefined;
  readonly sameProviderTurn: boolean;
  /** Completed after it started, so something later than the enqueue completed it. */
  readonly completedLater: boolean;
  readonly attemptCount: number;
}): "refused" | "unknown" | undefined {
  if (
    input.status !== "completed" ||
    input.steerUnsent !== undefined ||
    !input.sameProviderTurn ||
    input.completedLater
  )
    return undefined;
  return input.attemptCount === 0 ? "refused" : "unknown";
}

/** What a failed steer call says. Undefined leaves the claim for a later receipt or turn end. */
export function steerFailureSignal(failure: {
  readonly unsent: boolean;
  readonly deliveryUnknown: boolean;
}): "refused" | "unknown" | undefined {
  if (failure.unsent) return "refused";
  return failure.deliveryUnknown ? "unknown" : undefined;
}

/** What a provider's steer event says about the stored steer. */
export function steerEventSignal(event: {
  readonly status: "pending" | "completed" | "cancelled";
  readonly declined?: boolean | undefined;
  readonly deliveryUnknown?: boolean | undefined;
}): "refused" | "unknown" | "stop" | "read" | undefined {
  if (event.status === "pending" && !event.declined && !event.deliveryUnknown) return undefined;
  if (event.deliveryUnknown) return "unknown";
  if (event.declined) return "refused";
  return event.status === "cancelled" ? "stop" : "read";
}

/** Only a Codex that records every read before its turn ends proves the rest were never read. */
export function codexDeclinesUnrecordedSteers(
  recordsSteersBeforeCompletion: boolean,
  status: string,
) {
  return recordsSteersBeforeCompletion && (status === "completed" || status === "failed");
}

/**
 * Whether a steer's follow-up may settle its stored item. A stale worker can finish while a
 * replacement prompt owns the steer; only an interruption or an ended run can settle that one.
 */
export function mayCloseSteerFollowUp(signal: "end" | "stop" | "archive", sourceActive: boolean) {
  return signal !== "end" || !sourceActive;
}

/** A superseded attempt's turn acknowledged different input. */
export function turnAcknowledgesPrompt(
  turn: { readonly runAttemptId: string | null },
  activeAttemptId: string,
) {
  return turn.runAttemptId === activeAttemptId;
}

/** A prompt the agent may already have. `possiblySent` comes from the run's event history. */
export function promptMayHaveBeenSent(status: string, possiblySent: boolean) {
  return status === "running" || possiblySent;
}

/** Only a failed preparation, or one stopped before the run started, can be retried. */
export function canRetryPreparedRun(input: {
  readonly status: string;
  readonly workspaceType: string;
  readonly started: boolean;
  readonly preparationStatus: string;
  readonly failed: boolean;
}) {
  return input.status === "interrupted"
    ? input.workspaceType === "worktree" &&
        !input.started &&
        input.preparationStatus === "interrupted"
    : input.failed;
}
