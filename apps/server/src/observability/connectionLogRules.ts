// A TLA-ts model checks these functions, so this file imports nothing at runtime.
// A client that is refused retries, so one cause can refuse hundreds of upgrades an hour. Each kind
// of refusal is written when it first happens and then at most once a minute with its count, so a
// retry loop cannot push every other line out of a small file.

/** How long repeats of one kind of refusal are counted before they are written together. */
export const REFUSAL_WINDOW_MS = 60_000;

/** Per kind of refusal: when its current window began and how many repeats it holds unwritten. */
export type RefusalCounts = ReadonlyMap<string, { readonly since: number; readonly held: number }>;

export interface RefusalLine {
  readonly key: string;
  /** How many refusals this line stands for. */
  readonly count: number;
}

/** One refusal: written now when it is the first of its kind in a minute, otherwise counted. */
export function countRefusal(
  counts: RefusalCounts,
  key: string,
  now: number,
): { readonly counts: RefusalCounts; readonly line: RefusalLine | null } {
  const next = new Map(counts);
  const current = counts.get(key);
  if (current === undefined) {
    next.set(key, { since: now, held: 0 });
    return { counts: next, line: { key, count: 1 } };
  }
  if (now - current.since < REFUSAL_WINDOW_MS) {
    next.set(key, { since: current.since, held: current.held + 1 });
    return { counts: next, line: null };
  }
  next.set(key, { since: now, held: 0 });
  return { counts: next, line: { key, count: current.held + 1 } };
}

/**
 * The repeats whose minute has ended, or all of them when the server stops, so a client that gave
 * up after a burst still has its count written.
 */
export function flushRefusals(
  counts: RefusalCounts,
  now: number,
  all = false,
): { readonly counts: RefusalCounts; readonly lines: ReadonlyArray<RefusalLine> } {
  const next = new Map<string, { readonly since: number; readonly held: number }>();
  const lines: RefusalLine[] = [];
  for (const [key, entry] of counts) {
    if (!all && now - entry.since < REFUSAL_WINDOW_MS) {
      next.set(key, entry);
      continue;
    }
    if (entry.held > 0) lines.push({ key, count: entry.held });
  }
  return { counts: next, lines };
}
