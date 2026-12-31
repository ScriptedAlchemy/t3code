// tla/secret-ref-upgrade.tla.ts model-checks these functions, so this file imports nothing at runtime.

/** How long a saved answer or approval stays usable. */
export const SECRET_REF_TTL_MS = 24 * 60 * 60 * 1000;

export const secretRefExpired = (savedAt: number, now: number) => now - savedAt > SECRET_REF_TTL_MS;

/** One use: a value leaves the store before it is handed out, or it is not handed out. */
export const consumedValueMayBeHandedOut = (removed: boolean) => removed;

/**
 * A file already at a ref's path is a retry of its own delivery unless something other than the
 * value is still stored under the ref: a legacy vault approval could leave a file and its marker
 * after a crash.
 */
export const existingFileIsWithheld = (ref: {
  readonly stored: boolean;
  readonly holdsValue: boolean;
}) => ref.stored && !ref.holdsValue;

/**
 * Whether the sweep leaves an entry. An approval lives in this process's memory, so none saved
 * before it started can still be used.
 */
export function sweepKeepsEntry(entry: {
  readonly kind: "value" | "approval";
  readonly expired: boolean;
  /** The sweep that runs as the server starts. */
  readonly starting: boolean;
}) {
  if (entry.expired) return false;
  return entry.kind === "value" || !entry.starting;
}

/**
 * Older approvals can lack card IDs. Remove their files before dropping the marker so a crash or a
 * failed removal cannot turn one into an ordinary file retry.
 */
export const sweepRemovesFileFirst = (entry: {
  readonly holdsValue: boolean;
  readonly deliveredEarlier: boolean;
}) => !entry.holdsValue && !entry.deliveredEarlier;

export const sweepMayDropEntry = (fileRemoved: boolean) => fileRemoved;
