/**
 * The decisions of a native rewind, which rewindToUserMessage in threadRewind.ts makes with these
 * and threadRewind.tla.ts models: one rewind per thread, nothing sent without a saved copy, and the
 * copy removed only when the server definitely refused.
 */

/** Whether a tap may start a rewind of a thread; a second one while it runs sends nothing. */
export function mayStartRewind(inFlight: ReadonlySet<string>, threadKey: string): boolean {
  return !inFlight.has(threadKey);
}

/** What follows the copy's save: the server is asked only once the whole message is persisted. */
export function afterRewindCopySave(saved: boolean): "dispatch" | "abort" {
  return saved ? "dispatch" : "abort";
}

/** How the rewind request was answered. */
export type RewindReply = "accepted" | "refused" | "lost" | "failed";

/**
 * A reply as the rewind reads it. A lost reply may have reached the server, so it counts as lost
 * even when its failure carries the server's own error; only a definite error is a refusal.
 */
export function rewindReply(input: {
  readonly succeeded: boolean;
  /** The transport failed or the server failed after commit, so the rewind may have happened. */
  readonly outcomeUnknown: boolean;
  /** Every reason is an error the server or this app returned. */
  readonly definite: boolean;
  /**
   * The server's own dispatch failed. It reports that alike before and after it commits, so it
   * does not prove the thread kept the message.
   */
  readonly serverDispatchFailed: boolean;
}): RewindReply {
  if (input.succeeded) return "accepted";
  if (input.outcomeUnknown) return "lost";
  if (input.serverDispatchFailed) return "failed";
  return input.definite ? "refused" : "failed";
}

/** Whether the saved copy stays: only a refusal proves the message is still in the thread. */
export function keepsRewindCopy(reply: RewindReply): boolean {
  return reply !== "refused";
}
