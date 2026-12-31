// tla/stop-retry.tla.ts model-checks these functions, so this file imports nothing at runtime.

/** A thread's policy Stop: runs up to `stoppedRunOrdinal` do no policy work, unless exempt. */
export interface PolicyStopFence {
  readonly stoppedRunOrdinal: number;
  readonly exemptRunOrdinals: ReadonlyArray<number>;
}

export const policyFenceStops = (fence: PolicyStopFence, runOrdinal: number): boolean =>
  fence.stoppedRunOrdinal >= runOrdinal && !fence.exemptRunOrdinals.includes(runOrdinal);

/** Stop covers every run so far and ends every earlier exemption. */
export const stopPolicyFence = (
  fence: PolicyStopFence,
  latestRunOrdinal: number,
): PolicyStopFence => ({
  stoppedRunOrdinal: Math.max(fence.stoppedRunOrdinal, latestRunOrdinal),
  exemptRunOrdinals: [],
});

/**
 * The fence is one ordinal, so lowering it would also reopen a later run Stop reached.
 * When one of those started, only the retried run is exempted.
 */
export const reopenPolicyFence = (
  fence: PolicyStopFence,
  runOrdinal: number,
  startedRunOrdinals: ReadonlyArray<number>,
): PolicyStopFence => {
  if (fence.stoppedRunOrdinal < runOrdinal) return fence;
  const coversLaterStarted = startedRunOrdinals.some(
    (ordinal) => ordinal > runOrdinal && ordinal <= fence.stoppedRunOrdinal,
  );
  if (!coversLaterStarted) return { ...fence, stoppedRunOrdinal: runOrdinal - 1 };
  return fence.exemptRunOrdinals.includes(runOrdinal)
    ? fence
    : { ...fence, exemptRunOrdinals: [...fence.exemptRunOrdinals, runOrdinal] };
};
