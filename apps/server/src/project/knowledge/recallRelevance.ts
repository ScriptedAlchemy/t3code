import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2MessageProvenance,
  OrchestrationV2NotificationSource,
} from "@t3tools/contracts";

/** How much of a message recall reads. A delegate brief's task starts after the boilerplate. */
export const RECALL_MESSAGE_CHARS = 8_192;
export const RECALL_MAX_FACTS = 2;
const RECALL_MIN_MATCHED_TERMS = 3;
const RECALL_MIN_COVERAGE = 0.3;
const RECALL_MIN_MESSAGE_COVERAGE = 0.028;
const RECALL_RESTATED_MIN_TERMS = 4;
// 40 hid a current fact behind near-duplicates. 100 and 200 delivered the same facts here, and 200 slowed the tail.
export const RECALL_CANDIDATE_LIMIT = 100;

export const recallMessageText = (message: string) =>
  message.slice(0, RECALL_MESSAGE_CHARS).toWellFormed();

const RECALL_STOPWORDS = new Set(
  `the and for this that with please help can you could would want need hello there thanks
are was were is be to of in on it as at by an or not from into when should must use keep only any all its their
than then also but if so do does did done has have had will just make sure each every other more most some such
these those them they we our us your dont before after without within while where which who what
how why same new via per out up down off over under again once here now still yet very cannot never
always may might shall one two three first second last next using used uses`.split(/\s+/),
);

/** Automatic recall serves a direct request; progress and collaborator messages carry their own context. */
export interface RecallMessage {
  readonly text: string;
  readonly provenance?: OrchestrationV2MessageProvenance;
  readonly delegatedCompletion?: OrchestrationV2ConversationMessage["delegatedCompletion"];
  readonly notification?: {
    readonly source: { readonly kind: OrchestrationV2NotificationSource["kind"] };
  };
}

export type RecallTrigger =
  | { readonly recall: true }
  | {
      readonly recall: false;
      readonly reason: "slash" | "progress_notice" | "nonhuman" | "current_correction";
    };

/** A saved fact as the gate reads it. Trust, sources, and thread identity are decided earlier. */
export interface RecallFactText {
  readonly id: string;
  readonly content: string;
  readonly entities: ReadonlyArray<string>;
}

export interface RecallVocabulary {
  readonly tokenize: (text: string) => Iterable<string>;
  readonly corpusSize: number;
  readonly docs: (term: string) => number;
}

export interface RecallMatch<Fact extends RecallFactText> {
  readonly fact: Fact;
  readonly relevance: number;
  readonly passes: boolean;
}

const recallTermSequence = (
  text: string,
  tokenize: RecallVocabulary["tokenize"],
): ReadonlyArray<string> =>
  [...tokenize(text)].filter((token) => token.length >= 3 && !RECALL_STOPWORDS.has(token));

export const recallTerms = (
  text: string,
  tokenize: RecallVocabulary["tokenize"],
): ReadonlySet<string> => new Set(recallTermSequence(text, tokenize));

// This gate recognizes explicit revisions; it neither proves consistency nor supersedes stored facts.
const CURRENT_INSTRUCTION_REVISION =
  /\b(?:no longer|instead|rather than|supersedes?|superseded|stop (?:using|running|building|testing|executing|hosting|deploying)|(?:do not|don['’]t|never) (?:use|run|build|test|execute|host|deploy)|you (?:can|may) (?:use|run|build|test|execute|host|deploy)|(?:is|are) (?:now )?(?:allowed|permitted))\b|(?:^|[.!?\n]\s*)(?:actually|correction|clarification)\b/iu;

export const recallTrigger = (message: RecallMessage): RecallTrigger => {
  if (message.notification !== undefined || message.delegatedCompletion !== undefined)
    return { recall: false, reason: "progress_notice" };
  if (message.provenance !== undefined) return { recall: false, reason: "nonhuman" };
  if (message.text.trimStart().startsWith("/")) return { recall: false, reason: "slash" };
  if (CURRENT_INSTRUCTION_REVISION.test(message.text))
    return { recall: false, reason: "current_correction" };
  return { recall: true };
};

const idf = (docs: number, corpusSize: number) => Math.log(1 + corpusSize / (1 + docs));

export const measureRecallCandidates = (
  message: string,
  facts: ReadonlyArray<RecallFactText>,
  stats: RecallVocabulary,
) => {
  const text = recallMessageText(message);
  const { tokenize } = stats;
  const querySequence = recallTermSequence(text, tokenize);
  const queryTerms = new Set(querySequence);
  // Partial overlap loses questions, negation and qualifications that can change the claim.
  const copiedStatement =
    message.length <= RECALL_MESSAGE_CHARS && querySequence.length >= RECALL_RESTATED_MIN_TERMS
      ? text.trim()
      : undefined;
  const queryMass = [...queryTerms].reduce(
    (sum, term) => sum + idf(stats.docs(term), stats.corpusSize),
    0,
  );
  return facts.map((fact) => {
    const sequence = recallTermSequence([fact.content, ...fact.entities].join(" "), tokenize);
    const terms = new Set(sequence);
    const matched = [...queryTerms].filter((term) => terms.has(term));
    const hit = matched.reduce((sum, term) => sum + idf(stats.docs(term), stats.corpusSize), 0);
    const factMass = [...terms].reduce(
      (sum, term) => sum + idf(stats.docs(term), stats.corpusSize),
      0,
    );
    return {
      queryCoverage: queryMass === 0 ? 0 : hit / queryMass,
      factCoverage: factMass === 0 ? 0 : hit / factMass,
      matches: matched.length,
      longCjkMatch: matched.some(
        (term) =>
          term.length >= 6 && /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(term),
      ),
      restated: copiedStatement === fact.content.trim(),
    };
  });
};

export const eligibleForRecall = (candidate: ReturnType<typeof measureRecallCandidates>[number]) =>
  !candidate.restated &&
  (candidate.matches >= RECALL_MIN_MATCHED_TERMS || candidate.longCjkMatch) &&
  Math.max(candidate.queryCoverage, candidate.factCoverage) >= RECALL_MIN_COVERAGE &&
  candidate.queryCoverage >= RECALL_MIN_MESSAGE_COVERAGE;

export const rankRecallCandidates = <Fact extends RecallFactText>(
  message: string,
  facts: ReadonlyArray<Fact>,
  stats: RecallVocabulary,
): ReadonlyArray<RecallMatch<Fact>> => {
  const ranked = measureRecallCandidates(message, facts, stats).map((candidate, index) => ({
    fact: facts[index]!,
    relevance: Math.max(candidate.queryCoverage, candidate.factCoverage),
    passes: eligibleForRecall(candidate),
  }));
  // Equal coverage preserves project-local trust and recency order.
  ranked.sort((left, right) => right.relevance - left.relevance);
  return ranked;
};
