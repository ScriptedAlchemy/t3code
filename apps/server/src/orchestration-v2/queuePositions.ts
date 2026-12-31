// twoSteers.tla.ts model-checks these functions, so this file imports nothing at runtime.

// Positions are sort keys. A promoted run keeps its own in case its steer comes back, so nothing may
// number the queue from 1 again while a steer is out. Each run ordinal has room for a million moves
// and then for every steer of a turn, whose items are numbered from `run ordinal * 1_000_000`.
const QUEUE_GAP = 2_000_000;

/** The place behind everything sent so far. */
export const lastQueuePosition = (runOrdinal: number): number => runOrdinal * QUEUE_GAP;

/** The place of a steer that was never queued: behind the runs queued before it, in send order. */
export const steerQueuePosition = (afterRunOrdinal: number, itemOrdinal: number): number =>
  (afterRunOrdinal + 0.5) * QUEUE_GAP + (itemOrdinal % 1_000_000);
