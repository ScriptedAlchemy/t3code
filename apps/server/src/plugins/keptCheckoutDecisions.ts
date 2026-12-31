// tla/search-folder-decisions.tla.ts model-checks these functions, so this file imports nothing at
// runtime.

/**
 * The answers one question keeps for the folders it searched. Each batch remembers what it
 * observed, so the answers can be proved unchanged before they leave.
 */
export interface KeptDecisions<D> {
  readonly decided: ReadonlyMap<string, D>;
  readonly batches: ReadonlyArray<{ readonly names: ReadonlyArray<string>; readonly key: string }>;
}

export function noKeptDecisions<D>(): KeptDecisions<D> {
  return { decided: new Map(), batches: [] };
}

/** The folders this search names that no earlier search decided. */
export function undecidedFolders<D>(
  kept: KeptDecisions<D>,
  paths: ReadonlyArray<string>,
): ReadonlyArray<string> {
  return [...new Set(paths)].filter((name) => !kept.decided.has(name));
}

/** Keeps a batch's answers and what was observed to decide them. */
export function keepDecisions<D>(
  kept: KeptDecisions<D>,
  names: ReadonlyArray<string>,
  observed: { readonly key: string; readonly decisions: ReadonlyArray<D> },
): KeptDecisions<D> {
  const decided = new Map(kept.decided);
  names.forEach((name, index) => decided.set(name, observed.decisions[index]!));
  return { decided, batches: [...kept.batches, { names, key: observed.key }] };
}

/** Whether every kept batch observes what it did when it was decided, in batch order. */
export function keptDecisionsHold<D>(
  kept: KeptDecisions<D>,
  observedAgain: ReadonlyArray<string>,
): boolean {
  return kept.batches.every((batch, index) => observedAgain[index] === batch.key);
}
