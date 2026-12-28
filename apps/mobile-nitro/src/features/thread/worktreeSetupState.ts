import type { StopWorktreeSetupInput } from "@t3tools/client-runtime/operations";
import type { deriveThreadStopTarget } from "@t3tools/client-runtime/state/thread-execution";
import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import {
  holdWorktreeSetupSnapshot,
  type HeldWorktreeSetup,
  worktreeSetupAgentStarted,
  worktreeSetupSettledTurn,
} from "@t3tools/client-runtime/worktree-setup";
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import type { WorktreeSetupSnapshot } from "@t3tools/contracts/worktreeSetup";

/** A subscription can close or replay an older value during the setup handoff. */
export function resolveWorktreeSetupSnapshot(
  threadId: ThreadId | null,
  latest: WorktreeSetupSnapshot | null | undefined,
  held: HeldWorktreeSetup | null,
): HeldWorktreeSetup | null {
  const previous = held?.snapshot.threadId === threadId ? held : null;
  if (latest === undefined || (latest !== null && latest.threadId !== threadId)) return previous;
  return holdWorktreeSetupSnapshot(previous, latest);
}

function setupWentWrong(snapshot: WorktreeSetupSnapshot): boolean {
  return (
    snapshot.phase === "failed" ||
    snapshot.phase === "cancelled" ||
    (snapshot.phase === "done" &&
      snapshot.stages.some((stage) => stage.id === "setup-script" && stage.status === "failed"))
  );
}

/**
 * Before handoff the full card shows. After it, running setup is a chip on the live Working
 * fold, so the card stays only while no fold carries that chip; setup that went wrong shows a summary.
 */
export function worktreeSetupCardMode(
  snapshot: WorktreeSetupSnapshot,
  handedOff: boolean,
  chipCarried: boolean,
): "card" | "summary" | null {
  if (!handedOff) return "card";
  if (snapshot.phase === "running") return chipCarried ? null : "card";
  return setupWentWrong(snapshot) ? "summary" : null;
}

/**
 * The feed row the setup card renders below: the first prompt, or, as on web, the end of the
 * follow-up turn a handed-off setup settled in. -1 when the feed has no prompt yet.
 */
export function resolveWorktreeSetupAnchorIndex(
  feed: ReadonlyArray<ThreadFeedEntry>,
  handedOffSnapshot: WorktreeSetupSnapshot | null,
): number {
  const userEntries = feed.flatMap((entry, index) =>
    entry.type === "message" && entry.message.role === "user"
      ? [{ index, sentAt: entry.message.createdAt }]
      : [],
  );
  const lateTurn = handedOffSnapshot
    ? worktreeSetupSettledTurn(
        handedOffSnapshot,
        userEntries.map((entry) => entry.sentAt),
      )
    : -1;
  return lateTurn > 0
    ? (userEntries[lateTurn + 1]?.index ?? feed.length) - 1
    : (userEntries[0]?.index ?? -1);
}

export interface ThreadStopRequest {
  /** What the user confirms: a later Stop with the same key does not ask again. */
  readonly key: string;
  readonly runId: RunId | null;
  /** Set while the workspace is being prepared. */
  readonly setup: Pick<StopWorktreeSetupInput, "setup" | "run"> | null;
}

/** Retry keeps the run's id, so a Stop during setup also names the setup and the run's attempt. */
export function resolveThreadStopRequest(
  target: ReturnType<typeof deriveThreadStopTarget>,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status" | "activeAttemptId">>,
  shown: WorktreeSetupSnapshot | null,
): ThreadStopRequest | null {
  if (target === null) return null;
  const run = runs.findLast((candidate) => candidate.status === "preparing") ?? null;
  // After Retry the ended setup stays on screen until the new one arrives; the run names it then.
  const setup = shown?.phase === "running" && !worktreeSetupAgentStarted(shown) ? shown : null;
  if (setup === null && run === null) return { ...target, setup: null };
  return {
    key: JSON.stringify([target.key, setup?.attemptId ?? setup?.startedAt, run?.activeAttemptId]),
    runId: target.runId,
    setup: { setup, run },
  };
}
