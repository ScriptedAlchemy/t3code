// storageCleanup.tla.ts model-checks these functions, so this file imports nothing at runtime.
import type { StorageCleanupSettings } from "@t3tools/contracts/settings";

/** What a manual cleanup run needs when the user confirms it, read again at that moment. */
export interface CleanupRunState {
  /** This connection may run cleanup, and the environment can. */
  readonly canRun: boolean;
  /** At least one rule would remove something. */
  readonly hasRules: boolean;
  /** A run this client started has not finished. */
  readonly running: boolean;
}

/** Whether "Delete now" may start a run: allowed, with a rule to apply, and none running. */
export const mayRunCleanup = (state: CleanupRunState) =>
  state.canRun && state.hasRules && !state.running;

/** Whether a new retention age deletes sooner than the saved one, which the user confirms first. */
export const retentionDeletesMore = (saved: number | null, next: number | null) =>
  next !== null && (saved === null || next < saved);

const KEEP_ORDER: ReadonlyArray<StorageCleanupSettings["worktreeKeepWhen"]> = [
  "any-local-files",
  "uncommitted-changes",
  "tracked-changes",
];

/**
 * Whether a change to the cleanup rules removes anything the saved rules keep: a delete rule
 * turned on, an age shortened, or worktrees kept for fewer kinds of local change.
 */
export function cleanupChangeDeletesMore(
  saved: StorageCleanupSettings,
  patch: Partial<StorageCleanupSettings>,
): boolean {
  return (
    (patch.worktreeOnDelete === true && !saved.worktreeOnDelete) ||
    (patch.worktreeOnMerge === true && !saved.worktreeOnMerge) ||
    (patch.worktreeUnchanged === true && !saved.worktreeUnchanged) ||
    ("worktreeAfterDays" in patch &&
      retentionDeletesMore(saved.worktreeAfterDays, patch.worktreeAfterDays ?? null)) ||
    ("worktreeSettledAfterDays" in patch &&
      retentionDeletesMore(
        saved.worktreeSettledAfterDays,
        patch.worktreeSettledAfterDays ?? null,
      )) ||
    ("browserArtifactsAfterDays" in patch &&
      retentionDeletesMore(
        saved.browserArtifactsAfterDays,
        patch.browserArtifactsAfterDays ?? null,
      )) ||
    ("logsAfterDays" in patch &&
      retentionDeletesMore(saved.logsAfterDays, patch.logsAfterDays ?? null)) ||
    (patch.worktreeKeepWhen !== undefined &&
      KEEP_ORDER.indexOf(patch.worktreeKeepWhen) > KEEP_ORDER.indexOf(saved.worktreeKeepWhen))
  );
}
