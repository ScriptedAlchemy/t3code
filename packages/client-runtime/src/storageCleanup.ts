import type {
  ServerSettings,
  StorageCleanupSettings,
  WorktreeCleanupRules,
} from "@t3tools/contracts/settings";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { msg } from "gt-i18n";

/** The environment's own cleanup rules: its storage settings with its worktree rules applied. */
export function environmentCleanupRules(settings: ServerSettings): StorageCleanupSettings {
  return { ...settings.storageCleanup, ...resolveWorktreeCleanup(settings, null) };
}

const removesWorktrees = (rules: WorktreeCleanupRules) =>
  rules.worktreeAfterDays !== null ||
  rules.worktreeSettledAfterDays !== null ||
  rules.worktreeOnMerge ||
  rules.worktreeOnDelete ||
  rules.worktreeUnchanged;

/** Whether any rule on this environment, a project's own included, would remove something. */
export function hasCleanupRules(settings: ServerSettings): boolean {
  return (
    settings.storageCleanup.browserArtifactsAfterDays !== null ||
    settings.storageCleanup.logsAfterDays !== null ||
    removesWorktrees(resolveWorktreeCleanup(settings, null)) ||
    Object.values(settings.projectSettingsOverrides).some(
      (override) =>
        override.worktreeCleanup?.mode === "custom" &&
        removesWorktrees(override.worktreeCleanup.rules),
    )
  );
}

/** The settings path an administrator locks for each rule, as web's rows name them. */
export const cleanupLockPaths = (key: keyof StorageCleanupSettings) =>
  key === "browserArtifactsAfterDays" || key === "logsAfterDays"
    ? [`storageCleanup.${key}`]
    : ["worktreeCleanup", `storageCleanup.${key}`];

/** What both native clients say about storage cleanup, in web's words. */
export const STORAGE_COPY = {
  artifacts: msg("Artifacts and logs"),
  cleanup: msg("Cleanup"),
  lastRun: msg("Last run"),
  browserArtifacts: msg("Delete old browser artifacts"),
  browserArtifactsDetail: msg(
    "Delete saved browser captures after this many days. Older capture links will no longer open.",
  ),
  logs: msg("Delete old rotated logs"),
  logsDetail: msg("Delete inactive rotated log files after this many days. Current logs are kept."),
  onDelete: msg("Delete worktrees with deleted threads"),
  onDeleteDetail: msg(
    "Remove unused worktrees when active or archived threads are deleted. Worktrees with local changes are kept.",
  ),
  onMerge: msg("Delete merged worktrees"),
  onMergeDetail: msg(
    "Remove worktrees whose pull request is merged and whose commits are included in the default branch.",
  ),
  afterDays: msg("Delete inactive worktrees"),
  afterDaysDetail: msg(
    "Remove worktrees after their threads have been inactive for this many days. Branches and thread history are kept.",
  ),
  settled: msg("Delete settled worktrees"),
  settledDetail: msg(
    "Remove worktrees this many days after their thread settles. Set 0 days to remove them at the next cleanup. Branches and thread history are kept.",
  ),
  unchanged: msg("Delete unchanged worktrees"),
  unchangedDetail: msg("Remove worktrees with no commits beyond the default branch."),
  keepWhen: msg("Keep worktrees with local changes"),
  keepAny: msg("Any local files"),
  keepUncommitted: msg("Uncommitted changes"),
  keepTracked: msg("Edited tracked files"),
  keepAnyDetail: msg(
    "Includes ignored files, except node_modules. Kept worktrees lose only node_modules.",
  ),
  keepTrackedDetail: msg(
    "Deletes untracked and ignored files, including .env. Kept worktrees lose only installed packages and build caches.",
  ),
  keepUncommittedDetail: msg(
    "Keeps edits and untracked files. Deletes ignored files, including .env. Kept worktrees lose only installed packages and build caches.",
  ),
  off: msg("Off"),
  deleteNow: msg("Delete now"),
  deleting: msg("Deleting…"),
  noRules: msg("Turn on a cleanup rule to use this."),
  notYet: msg("Cleanup hasn't run yet."),
  loading: msg("Loading last run…"),
  loadFailed: msg("Could not load the last run."),
  confirmRun: msg(
    "Cleanup removes what this environment's rules allow now: old browser artifacts, rotated logs and worktrees. This can't be undone.",
  ),
  confirmRule: msg("Save this rule?"),
  save: msg("Save"),
  rotatedLogs: msg("Rotated logs"),
  browserCaptures: msg("Browser artifacts"),
  worktrees: msg("Worktrees"),
} as const;

export const cleanupRunTitle = (environment: string) => msg`Delete now on ${{ environment }}?`;
export const cleanupFailedOn = (label: string) => msg`Cleanup failed on ${{ label }}`;
export const cleanupCouldNotRun = (label: string) => msg`Could not run cleanup on ${{ label }}`;
export const cleanupLastRunLine = (when: string, bytes: string) =>
  msg`Last run ${{ when }}. ${{ bytes }} recovered.`;
