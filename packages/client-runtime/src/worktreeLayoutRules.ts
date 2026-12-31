// worktreeLayout.tla.ts model-checks this function, so this file imports nothing at runtime.

/** One approval as a native client is about to send it, and the state it is checked against. */
export interface LayoutApprovalCheck {
  /** This connection may use the terminal, which approving a command needs. */
  readonly canApprove: boolean;
  /** An administrator turned worktree layout commands off. */
  readonly denied: boolean;
  /** The command text the user read and agreed to. */
  readonly shown: string;
  /** The command the project's `t3.json` holds now, read again after the user agreed; null if gone. */
  readonly current: string | null;
}

/**
 * Whether a native client sends an approval: only with terminal access, without a policy against
 * it, and only for exactly the text the user read, so a `t3.json` that changed meanwhile is never
 * approved unseen. Revoking needs no such check beyond access.
 */
export const mayApproveLayoutCommand = (check: LayoutApprovalCheck) =>
  check.canApprove && !check.denied && check.current !== null && check.current === check.shown;
