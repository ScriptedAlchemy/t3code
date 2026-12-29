import type { ProviderInteractionMode } from "@t3tools/contracts/providerPolicy";

export interface ComposerContextWindow {
  readonly usedTokens: number;
  readonly maxTokens: number | null;
  /** From 0 to 100. Null when the provider does not report a limit. */
  readonly usedPercentage: number | null;
  readonly totalProcessedTokens: number | null;
  readonly compactsAutomatically: boolean;
  readonly autoCompactThreshold: number | null;
  readonly cost: { readonly amount: number; readonly currency: string } | null;
}

export interface ComposerProposedPlan {
  readonly id: string;
  readonly title: string | null;
  readonly markdown: string;
}

/**
 * What the host knows about the composer's thread. It changes while an agent works, so it is
 * separate from the draft: a change here never moves `ComposerSnapshot.revision`.
 */
export interface ComposerThreadSnapshot {
  /** Undefined while the thread loads. Null without a report from the chosen provider. */
  readonly contextWindow: ComposerContextWindow | null | undefined;
  /** The plan the last finished run proposed, until a turn implements it. */
  readonly proposedPlan: ComposerProposedPlan | null;
  /** Null when the chosen provider cannot compact on request. */
  readonly compaction: { readonly disabledReason: string | null } | null;
  readonly canStartTurn: boolean;
}

export interface ComposerTurnRequest {
  /** Sent as its own message. The draft stays as it is. */
  readonly text: string;
  /** Defaults to the draft's mode. On this thread the composer switches to it too. */
  readonly interactionMode?: ProviderInteractionMode;
  /** The `proposedPlan` this turn implements. The server marks the plan completed. */
  readonly implementsPlanId?: string;
  /** Starts a thread in the same checkout and opens it, instead of sending on this thread. */
  readonly newThread?: { readonly title: string };
}

/** Both are refused while the host cannot do them, whatever the plugin last read. */
export interface ComposerThreadActions {
  readonly requestCompact: () => boolean;
  /** Settles with whether the server took the turn. The host reports a failure to the user. */
  readonly startTurn: (request: ComposerTurnRequest) => Promise<boolean>;
}

export interface ComposerThreadHost {
  readonly snapshot: ComposerThreadSnapshot;
  readonly actions: ComposerThreadActions;
}

export const EMPTY_COMPOSER_THREAD: ComposerThreadSnapshot = Object.freeze({
  contextWindow: null,
  proposedPlan: null,
  compaction: null,
  canStartTurn: false,
});

function sameFields<Value extends object>(
  left: Value | null | undefined,
  right: Value | null | undefined,
) {
  if (left === right) return true;
  if (!left || !right) return false;
  return (Object.keys(left) as Array<keyof Value>).every((key) => left[key] === right[key]);
}

export function sameComposerThread(left: ComposerThreadSnapshot, right: ComposerThreadSnapshot) {
  const { contextWindow: before } = left;
  const { contextWindow: after } = right;
  return (
    left.canStartTurn === right.canStartTurn &&
    sameFields(left.proposedPlan, right.proposedPlan) &&
    sameFields(left.compaction, right.compaction) &&
    (before && after
      ? sameFields({ ...before, cost: null }, { ...after, cost: null }) &&
        sameFields(before.cost, after.cost)
      : before === after)
  );
}
