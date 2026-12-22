type ThreadStatus = "empty" | "cached" | "synchronizing" | "live" | "deleted";

/** Its details are complete, or T3 is catching up on them. Catching up is not an answer. */
export const isThreadConnected = (status: ThreadStatus) =>
  status === "live" || status === "synchronizing";

/**
 * Whether to show a request, wait until T3 knows more, or refuse it. A closed thread's retained
 * details start out "live", so before the request opens, a missing one may still arrive.
 */
export function decideRequest(input: {
  readonly thread: ThreadStatus;
  readonly failed: boolean;
  readonly request: "missing" | "pending" | "answered";
  /** Its viewer is opening. The details had the request, so live ones without it settle it. */
  readonly opened: boolean;
}): "show" | "wait" | "refuse" {
  // An answered request never becomes pending again, so even old details settle that.
  if (input.failed || input.thread === "deleted" || input.request === "answered") return "refuse";
  if (input.thread !== "live") return "wait";
  if (input.request === "pending") return "show";
  return input.opened ? "refuse" : "wait";
}
