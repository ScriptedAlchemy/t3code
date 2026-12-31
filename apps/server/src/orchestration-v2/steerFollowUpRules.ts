// twoSteers.tla.ts model-checks these functions, so this file imports nothing at runtime.

/** The signal for a steer still waiting after its run, which decides whether it may run next. */
export function steerSettleSignal(source: {
  /** The thread was archived or deleted. */
  readonly closed: boolean;
  readonly stopped: boolean;
}) {
  return source.closed ? "archive" : source.stopped ? "stop" : "end";
}

/** Whether a failed steer effect hands its message to the follow-up instead of retrying. */
export function steerFollowsUp(
  error: {
    readonly turnCompleted?: boolean | undefined;
    readonly steerDeclined?: boolean | undefined;
  },
  lastAttempt: boolean,
) {
  return error.turnCompleted === true || error.steerDeclined === true || lastAttempt;
}

/**
 * What a run that fails during steer delivery says about its waiting steers. Its commit cancels
 * their effects, so nothing else would settle them.
 */
export function failedRunSteerSignal(cancelledEffectTypes: ReadonlyArray<string> | undefined) {
  return cancelledEffectTypes?.includes("provider-turn.steer") ? "end" : undefined;
}
