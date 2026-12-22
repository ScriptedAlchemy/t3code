interface RecallCandidate {
  readonly queryCoverage: number;
  readonly factCoverage: number;
  readonly matches: number;
  readonly longCjkMatch: boolean;
  readonly restated: boolean;
}

const RECALL_MIN_MATCHED_TERMS = 3;
const RECALL_MIN_COVERAGE = 0.3;
const RECALL_MIN_MESSAGE_COVERAGE = 0.028;

export const eligibleForRecall = (candidate: RecallCandidate) =>
  !candidate.restated &&
  (candidate.matches >= RECALL_MIN_MATCHED_TERMS || candidate.longCjkMatch) &&
  Math.max(candidate.queryCoverage, candidate.factCoverage) >= RECALL_MIN_COVERAGE &&
  candidate.queryCoverage >= RECALL_MIN_MESSAGE_COVERAGE;

export function planMemory(input: {
  readonly operation: "recall";
  readonly candidates: ReadonlyArray<RecallCandidate>;
}) {
  return input.candidates
    .map((candidate, index) => ({
      index,
      eligible: eligibleForRecall(candidate),
      relevance: Math.max(candidate.queryCoverage, candidate.factCoverage),
    }))
    .sort((left, right) => right.relevance - left.relevance)
    .map(({ index, eligible }) => ({ index, eligible }));
}
