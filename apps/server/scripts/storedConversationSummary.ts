// T3 no longer writes conversation summaries. These schemas read the rows it left behind.
import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";

const KnowledgeDigest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
/** Stored memory facts cite messages in the same form. */
export const KnowledgeMessageRef = Schema.Struct({
  runId: Schema.optionalKey(RunId),
  kind: Schema.Literal("message"),
  threadId: ThreadId,
  messageId: MessageId,
  digest: KnowledgeDigest,
});

/** Derived from the thread and the exact source identities, so one range has one summary. */
const ConversationSummaryId = Schema.String.check(Schema.isPattern(/^summary:[a-f0-9]{64}$/));

const CONVERSATION_SUMMARY_MAX_SOURCES = 24;

/** UTF-16 offsets into the complete canonical source; end is exclusive. */
const ConversationSummarySourceRange = Schema.Struct({
  start: NonNegativeInt,
  end: PositiveInt,
  total: PositiveInt,
});

const ConversationSummaryMessageRef = Schema.Struct({
  ...KnowledgeMessageRef.fields,
  range: Schema.optionalKey(ConversationSummarySourceRange),
});
const ConversationSummaryTurnItemRef = Schema.Struct({
  kind: Schema.Literal("turn_item"),
  threadId: ThreadId,
  itemId: TurnItemId,
  digest: KnowledgeDigest,
  range: Schema.optionalKey(ConversationSummarySourceRange),
});

const ConversationSummarySourceRef = Schema.Union([
  ConversationSummaryMessageRef,
  ConversationSummaryTurnItemRef,
  // The id is already a digest of the child's exact sources, so the ref needs no digest of its own.
  Schema.Struct({
    kind: Schema.Literal("summary"),
    threadId: ThreadId,
    summaryId: ConversationSummaryId,
  }),
]);
type ConversationSummarySourceRef = typeof ConversationSummarySourceRef.Type;

/** Citation key; old whole-message citations retain their original message id. */
export const conversationSummarySourceKey = (source: ConversationSummarySourceRef): string => {
  if (source.kind === "summary") return source.summaryId;
  const id = source.kind === "message" ? source.messageId : `turn_item:${source.itemId}`;
  return source.range === undefined
    ? id
    : `range:${JSON.stringify([source.kind, id, source.range.start, source.range.end, source.range.total])}`;
};

const ConversationSummaryStatement = Schema.Struct({
  text: Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(600)),
  /** conversationSummarySourceKey values from the summary's own sources. */
  citations: Schema.Array(Schema.String.check(Schema.isNonEmpty())).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(8),
  ),
});

/**
 * An immutable summary. A leaf summarizes consecutive finalized source ranges. A condensed summary
 * summarizes consecutive summaries of the same thread, oldest first.
 */
export const ConversationSummary = Schema.Struct({
  id: ConversationSummaryId,
  projectId: ProjectId,
  threadId: ThreadId,
  sources: Schema.Array(ConversationSummarySourceRef).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(CONVERSATION_SUMMARY_MAX_SOURCES),
    Schema.makeFilter(
      (sources) =>
        sources.every((source) => source.kind === "summary") ||
        sources.every((source) => source.kind !== "summary"),
      { expected: "sources that are all summaries or all ranges" },
    ),
  ),
  statements: Schema.Array(ConversationSummaryStatement).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(8),
  ),
  modelSelection: ModelSelection,
  createdAt: IsoDateTime,
  /** Once derived text is scrubbed, a source reverting does not restore that text. */
  scrubbed: Schema.optionalKey(Schema.Boolean),
});
