import * as Schema from "effect/Schema";
import {
  MessageId,
  NodeId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";

// The selected TraceDecay plugin owns conversation summaries: one cited summary per completed run
// of a thread that opted in. These schemas read the fields clients use from its thread-summary
// and thread-summary-history operations.

const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const MaxSources = Schema.isMaxLength(32);
const StepIndex = NonNegativeInt.check(Schema.isLessThanOrEqualTo(14));

const HOSTED_CONVERSATION_SUMMARY_MAX_SEARCH_RESULTS = 5;
const HOSTED_CONVERSATION_SUMMARY_MAX_EXCERPT_CHARS = 8_000;

const HostedConversationSummaryStatement = Schema.Struct({
  text: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(600)),
  /** Keys of the summary's sources that support this statement. */
  sourceKeys: Schema.NonEmptyArray(Digest).check(MaxSources),
});

const HostedConversationSummarySource = Schema.Struct({
  key: Digest,
  runId: RunId,
  itemId: TurnItemId,
  messageId: Schema.optionalKey(MessageId),
  nodeId: Schema.NullOr(NodeId),
  ordinal: NonNegativeInt,
  digest: Digest,
  /** End-exclusive UTF-16 offsets in the canonical source. */
  start: Schema.Literal(0),
  end: PositiveInt.check(Schema.isLessThanOrEqualTo(24_000)),
  provenance: Schema.Literals(["web", "mobile", "provider", "delegated-mcp"]),
  senderThreadId: Schema.optionalKey(ThreadId),
  role: Schema.Literals(["user", "assistant", "agent", "tool"]),
  itemType: Schema.optionalKey(Schema.String),
});

/** Eligible evidence the summary left out or clipped. */
const HostedConversationSummaryCoverage = Schema.Struct({
  omittedMessages: NonNegativeInt,
  clippedMessages: NonNegativeInt,
  excludedMessages: NonNegativeInt,
  otherItems: NonNegativeInt,
});

const Statements = Schema.NonEmptyArray(HostedConversationSummaryStatement).check(
  Schema.isMaxLength(8),
);

const Publication = {
  runId: RunId,
  ordinal: NonNegativeInt,
  /** Pass it back to expand exactly this publication. */
  revision: Digest,
  statements: Statements,
  coverage: Schema.optionalKey(HostedConversationSummaryCoverage),
};

const sourceRange = {
  start: NonNegativeInt.check(Schema.isLessThanOrEqualTo(31)),
  end: PositiveInt.check(Schema.isLessThanOrEqualTo(32)),
};

const HostedConversationSummary = Schema.Struct({
  ...Publication,
  sources: Schema.NonEmptyArray(HostedConversationSummarySource).check(MaxSources),
  workflow: Schema.optionalKey(
    Schema.Struct({
      nodes: Schema.NonEmptyArray(
        Schema.Union([
          Schema.Struct({ ...sourceRange, kind: Schema.Literal("leaf") }),
          Schema.Struct({
            ...sourceRange,
            kind: Schema.Literal("rollup"),
            children: Schema.Tuple([StepIndex, StepIndex]),
          }),
        ]),
      ).check(Schema.isMaxLength(15)),
    }),
  ),
});

/** `disabled`: the thread has not opted in. `unavailable`: TraceDecay could not verify the thread. */
const Unserved = Schema.Struct({ state: Schema.Literals(["disabled", "unavailable"]) });

const Target = {
  projectId: ProjectId,
  threadId: ThreadId,
};

export const HostedConversationSummaryReadInput = Schema.Struct(Target);
export type HostedConversationSummaryReadInput = typeof HostedConversationSummaryReadInput.Type;

/** The thread's latest summary. `stale` means a cited source changed after publication. */
export const HostedConversationSummaryRead = Schema.Union([
  Unserved,
  Schema.Struct({ state: Schema.Literals(["empty", "stale"]) }),
  Schema.Struct({ state: Schema.Literal("ready"), summary: HostedConversationSummary }),
]);
export type HostedConversationSummaryRead = typeof HostedConversationSummaryRead.Type;

export const HostedConversationSummarySearchInput = Schema.Struct({
  ...Target,
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  limit: Schema.optionalKey(
    Schema.Int.check(
      Schema.isBetween({ minimum: 1, maximum: HOSTED_CONVERSATION_SUMMARY_MAX_SEARCH_RESULTS }),
    ),
  ),
});
export type HostedConversationSummarySearchInput = typeof HostedConversationSummarySearchInput.Type;

export const HostedConversationSummarySearch = Schema.Union([
  Unserved,
  Schema.Struct({ state: Schema.Literal("stale") }),
  Schema.Struct({
    state: Schema.Literal("matches"),
    /** Search covers recent publications; true when older or unverified history was skipped. */
    partial: Schema.Boolean,
    summaries: Schema.Array(Schema.Struct(Publication)).check(
      Schema.isMaxLength(HOSTED_CONVERSATION_SUMMARY_MAX_SEARCH_RESULTS),
    ),
  }),
]);
export type HostedConversationSummarySearch = typeof HostedConversationSummarySearch.Type;

export const HostedConversationSummaryExpandInput = Schema.Struct({
  ...Target,
  runId: RunId,
  revision: Digest,
  step: Schema.optionalKey(StepIndex),
  maxChars: Schema.optionalKey(
    Schema.Int.check(
      Schema.isBetween({ minimum: 1, maximum: HOSTED_CONVERSATION_SUMMARY_MAX_EXCERPT_CHARS }),
    ),
  ),
});
export type HostedConversationSummaryExpandInput = typeof HostedConversationSummaryExpandInput.Type;

/** The run's summary with its current cited excerpts in conversation order. */
export const HostedConversationSummaryExpansion = Schema.Union([
  Unserved,
  Schema.Struct({ state: Schema.Literal("stale") }),
  Schema.Struct({
    state: Schema.Literal("ready"),
    summary: HostedConversationSummary,
    truncated: Schema.Boolean,
    step: Schema.optionalKey(Schema.Struct({ index: StepIndex, statements: Statements })),
    excerpts: Schema.Array(
      Schema.Struct({
        key: Digest,
        text: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4_000)),
      }),
    ).check(MaxSources),
  }),
]);
export type HostedConversationSummaryExpansion = typeof HostedConversationSummaryExpansion.Type;

export const HostedConversationSummaryError = Schema.Union([
  // TraceDecay is not installed and selected on this server, or its release is being replaced.
  Schema.TaggedStruct("plugin-unavailable", {}),
  Schema.TaggedStruct("thread-project-mismatch", { projectId: ProjectId, threadId: ThreadId }),
  Schema.TaggedStruct("read-failed", {
    reason: Schema.Literals(["plugin-failed", "invalid-input", "invalid-result"]),
  }),
]);
export type HostedConversationSummaryError = typeof HostedConversationSummaryError.Type;
