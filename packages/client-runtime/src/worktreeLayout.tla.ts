// Approving a project's worktree layout command lets it run on the machine, so a native client
// approves only the text its user read. The project's t3.json can change, and terminal access can
// go, while the question is open; worktreeLayoutRules.ts decides after the user agrees.
import { mayApproveLayoutCommand } from "./worktreeLayoutRules.ts";

/** The command text t3.json holds now: 0 and 1 stand for two different scripts. */
let file: 0 | 1 = 0;
let canApprove = true;
/** The text the screen showed when the user pressed Approve; null while no question is open. */
let shown: 0 | 1 | null = null;
/** The client approved text the user did not read, or without access. */
let wrongApproval = false;

export const fileChanges = () => {
  file = file === 0 ? 1 : 0;
};
export const accessRevoked = () => {
  canApprove = false;
};
export const accessGranted = () => {
  canApprove = true;
};

export const userPressesApprove = () => {
  if (shown === null) shown = file;
};

/** The user agrees; the client reads t3.json again before it sends the text the user read. */
export const userAgrees = () => {
  if (shown === null) return;
  const read = shown;
  shown = null;
  const check = { canApprove, denied: false, shown: String(read), current: String(file) };
  if (!mayApproveLayoutCommand(check)) return;
  if (!canApprove || read !== file) wrongApproval = true;
};

export const userCancels = () => {
  shown = null;
};

/** Only the text the user read, as t3.json still holds it, with terminal access. */
export const approvesOnlyWhatTheUserRead = () => !wrongApproval;
