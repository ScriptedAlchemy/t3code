// This file imports nothing, so a TLA-ts model can check these rules.

/** The host takes the page's answer to the step it last sent, and drops any older one. */
export const takesDraftsResult = (sentSeq: number, resultSeq: number) => resultSeq === sentSeq;

/**
 * Whether a step's storage writes may land: only on the storage the page read. A write anywhere
 * since, such as another step or an erase, means the page decided on versions that are gone.
 */
export const draftWritesApply = (revisionAtStep: number, revisionNow: number) =>
  revisionAtStep === revisionNow;

/**
 * Whether a version the page chose may replace a composer: only while that composer still holds
 * what the page was sent. Text typed since stays, and the next step decides again.
 */
export const draftShowApplies = (draftAtStep: string, draftNow: string) => draftAtStep === draftNow;

/**
 * Whether the page may keep deciding an environment's versions: only while the plugin release it
 * runs is still the one the environment serves, with the same generation.
 */
export const draftsDriverLive = (
  started: { readonly releaseId: string; readonly generation: string },
  now: { readonly releaseId: string; readonly generation: string } | null,
) => now !== null && now.releaseId === started.releaseId && now.generation === started.generation;

/**
 * Whether an answer about the host's rewind copies counts: only from the release whose answer
 * pinned the driver, and only while that release is still live. Before any answer, none counts.
 */
export const rewindAnswerApplies = (pinned: string | null, answered: string, live: boolean) =>
  live && pinned === answered;
