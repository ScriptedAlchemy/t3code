// projectActions.tla.ts model-checks these functions, so this file imports nothing at runtime.
import type { ProjectScript } from "@t3tools/contracts/project";

/**
 * Whether saving `next` in place of `previous` (absent for a new action) lets a command run that the
 * user has not agreed to: new or changed command text, or an action newly set to run by itself when
 * a worktree is created or a thread settles. A native client asks with the command shown first.
 */
export function actionChangeNeedsConfirmation(
  previous: ProjectScript | undefined,
  next: ProjectScript,
): boolean {
  return (
    previous === undefined ||
    previous.command !== next.command ||
    (next.runOnWorktreeCreate && !previous.runOnWorktreeCreate) ||
    (next.runOnSettle === true && previous.runOnSettle !== true)
  );
}

/**
 * Whether a native client writes an action change: with settings access, and only while the
 * project's saved actions still hold what the editor opened from, so a change saved by another
 * client meanwhile is never overwritten. `opened` is null for a new action, whose id must be free.
 */
export function mayWriteActionChange(input: {
  readonly canWrite: boolean;
  readonly opened: ProjectScript | null;
  readonly id: string;
  readonly current: ReadonlyArray<ProjectScript>;
}): boolean {
  if (!input.canWrite) return false;
  const saved = input.current.find((script) => script.id === input.id);
  return input.opened === null
    ? saved === undefined
    : saved !== undefined && JSON.stringify(saved) === JSON.stringify(input.opened);
}
