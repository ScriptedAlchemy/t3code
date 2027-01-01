import type { WorktreeLayoutCommandKind } from "@t3tools/contracts/workspaceFolders";
import { msg } from "gt-i18n";

/** What both native clients say about a project's worktree layout commands, in web's words. */
export const WORKTREE_LAYOUT_COPY = {
  title: msg("Worktree layout"),
  intro: msg(
    "This project's t3.json sets up worktree threads with its own commands. They run on this environment's machine with your permissions, and only as approved here: a command whose text changes needs approval again.",
  ),
  loadFailed: msg("Could not load the worktree layout commands"),
  retry: msg("Retry"),
  approved: msg("Approved"),
  needsApproval: msg("Needs approval"),
  off: msg("Off"),
  approve: msg("Approve"),
  revoke: msg("Revoke"),
  cannotApprove: msg(
    "This connection cannot approve commands. Use a client that can use the terminal.",
  ),
  approveFailed: msg("Could not approve the command"),
  revokeFailed: msg("Could not revoke the approval"),
  confirm: msg("Approve this command?"),
  changed: msg("The command changed since you read it. Read it again before approving."),
} as const;

export const LAYOUT_COMMAND_TITLES: Record<WorktreeLayoutCommandKind, string> = {
  create: msg("Create command"),
  remove: msg("Remove command"),
};

export const LAYOUT_COMMAND_WHEN: Record<WorktreeLayoutCommandKind, string> = {
  create: msg("Runs when a worktree thread starts, and when its folder is restored"),
  remove: msg("Runs when a thread's worktree is removed"),
};
