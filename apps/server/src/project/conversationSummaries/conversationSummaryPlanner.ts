import {
  CONVERSATION_SUMMARY_MAX_SOURCES,
  conversationSummarySourceKey,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as IntelligencePlugins from "../../plugins/IntelligencePlugins.ts";
import * as FeaturePlanners from "../../plugins/FeaturePlanners.ts";
import { MAX_PROMPT_CHARS, type SummarySource } from "./conversationSummarySources.ts";
import { CONDENSE_FAN_IN, planCondensation, type SummaryNode } from "./conversationSummaryTree.ts";

export class ConversationSummaryPlanError extends Schema.TaggedError<ConversationSummaryPlanError>()(
  "ConversationSummaryPlanError",
  {
    operation: Schema.Literals(["plan", "search", "expand", "handoff"]),
    reason: Schema.Literals(["unavailable", "invalid-output"]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message() {
    return this.reason === "unavailable"
      ? `The conversation summary plugin is unavailable for ${this.operation}.`
      : `The conversation summary plugin returned an invalid ${this.operation} plan.`;
  }
}

export const isConversationSummaryPlanError = Schema.is(ConversationSummaryPlanError);

// The retrieval service accepts at most this many documents, terms and handoff groups per call.
const RETRIEVAL_BATCH = 256;
// UTF-8 bytes are never fewer than UTF-16 units, so a byte budget also bounds prompt characters.
const FRAME_BYTES = 128;

const Index = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const decodePlan = Schema.decodeUnknownEffect(
  Schema.Struct({
    leaves: Schema.Array(Schema.Struct({ start: Index, end: Index })),
    rollups: Schema.Array(Index),
  }),
);
const decodeScores = Schema.decodeUnknownEffect(
  Schema.Struct({ operation: Schema.Literal("search"), scores: Schema.Array(Schema.Finite) }),
);
const decodeLengths = Schema.decodeUnknownEffect(
  Schema.Struct({ operation: Schema.Literal("expand"), lengths: Schema.Array(Index) }),
);
const decodeGroups = Schema.decodeUnknownEffect(
  Schema.Struct({ operation: Schema.Literal("handoff"), groups: Schema.Array(Index) }),
);

type Operation = ConversationSummaryPlanError["operation"];
const invalid = (operation: Operation, cause?: unknown) =>
  new ConversationSummaryPlanError({
    operation,
    reason: "invalid-output",
    ...(cause === undefined ? {} : { cause }),
  });

export interface GenerationPlan {
  readonly chunks: ReadonlyArray<ReadonlyArray<SummarySource>>;
  /**
   * Starts of `CONDENSE_FAN_IN` adjacent roots, in the plugin's order of preference. Undefined for
   * the built-in planner, whose choice also weighs which runs are held.
   */
  readonly rollups?: ReadonlyArray<number>;
}

/**
 * The configured summary plugin, or undefined to keep the built-in planner. A configured plugin
 * has no built-in fallback: an unavailable or malformed answer fails the operation. The plugin
 * sees only sizes, flags and counts, never text, ids or digests.
 */
export const selectedConversationSummaryPlanner = Effect.gen(function* () {
  const invoke = yield* FeaturePlanners.selected(
    (yield* IntelligencePlugins.selected).summaries.pluginId,
  );
  if (!invoke) return undefined;
  const call = (operation: Operation, plan: Parameters<typeof invoke>[0]) =>
    invoke(plan).pipe(
      Effect.mapError(
        (cause) =>
          new ConversationSummaryPlanError({
            operation,
            reason: cause.reason === "invalid-output" ? "invalid-output" : "unavailable",
            cause,
          }),
      ),
    );
  const retrieve = (operation: Exclude<Operation, "plan">, projectId: ProjectId, input: unknown) =>
    call(operation, { id: "t3/conversation-summary-retrieval", projectId, input });

  const planGeneration = Effect.fn("ConversationSummaries.planGeneration")(function* (input: {
    readonly projectId: ProjectId;
    readonly threadId: ThreadId;
    readonly settled: ReadonlyArray<SummarySource>;
    readonly covered: ReadonlySet<string>;
    readonly roots: ReadonlyArray<SummaryNode>;
  }) {
    const ranges = input.settled.map((source) => ({
      bytes: Buffer.byteLength(source.text) + FRAME_BYTES,
      covered: input.covered.has(conversationSummarySourceKey(source.ref)),
      endsReply:
        source.role === "assistant" &&
        (source.ref.range === undefined || source.ref.range.end === source.ref.range.total),
      fragment: source.ref.range !== undefined,
    }));
    const request = {
      ranges,
      rootDepths: input.roots.map((root) => root.depth),
      maxBytes: MAX_PROMPT_CHARS,
      maxSources: CONVERSATION_SUMMARY_MAX_SOURCES,
      fanIn: CONDENSE_FAN_IN,
    };
    const plan = yield* decodePlan(
      yield* call("plan", {
        id: "t3/conversation-summary-plan",
        projectId: input.projectId,
        threadId: input.threadId,
        input: request,
      }),
    ).pipe(Effect.mapError((cause) => invalid("plan", cause)));
    let previousEnd = 0;
    for (const { start, end } of plan.leaves) {
      const leaf = ranges.slice(start, end);
      if (
        start < previousEnd ||
        end <= start ||
        end > ranges.length ||
        end - start > request.maxSources ||
        leaf.some((range) => range.covered) ||
        leaf.reduce((bytes, range) => bytes + range.bytes, 0) > request.maxBytes
      )
        return yield* invalid("plan");
      previousEnd = end;
    }
    if (
      new Set(plan.rollups).size !== plan.rollups.length ||
      plan.rollups.some(
        (start) =>
          // The plugin may reorder eligible groups, but cannot grow a linear tree.
          planCondensation(input.roots.slice(start, start + CONDENSE_FAN_IN)) === null,
      )
    )
      return yield* invalid("plan");
    return {
      chunks: plan.leaves.map(({ start, end }) => input.settled.slice(start, end)),
      rollups: plan.rollups,
    } satisfies GenerationPlan;
  });

  /** One score per document. Batches share the weights, so scores stay comparable. */
  const score = Effect.fn("ConversationSummaries.scoreSearch")(function* (
    projectId: ProjectId,
    input: {
      readonly weights: ReadonlyArray<number>;
      readonly averageChars: number;
      readonly documents: ReadonlyArray<{
        readonly chars: number;
        readonly frequencies: ReadonlyArray<number>;
      }>;
    },
  ) {
    const scores: Array<number> = [];
    for (let start = 0; start < input.documents.length; start += RETRIEVAL_BATCH) {
      const documents = input.documents.slice(start, start + RETRIEVAL_BATCH);
      const result = yield* decodeScores(
        yield* retrieve("search", projectId, { operation: "search", ...input, documents }),
      ).pipe(Effect.mapError((cause) => invalid("search", cause)));
      if (result.scores.length !== documents.length || result.scores.some((value) => value < 0))
        return yield* invalid("search");
      scores.push(...result.scores);
    }
    return scores;
  });

  /**
   * Characters to return from each source of an expansion page, null for an unavailable source.
   * A page that starts with remaining text must return some of it, or a client paging by cursor
   * would never advance.
   */
  const expand = Effect.fn("ConversationSummaries.planExpansion")(function* (
    projectId: ProjectId,
    lengths: ReadonlyArray<number | null>,
    budget: number,
  ) {
    const result = yield* decodeLengths(
      yield* retrieve("expand", projectId, { operation: "expand", lengths, budget }),
    ).pipe(Effect.mapError((cause) => invalid("expand", cause)));
    const takes = result.lengths;
    const first = lengths[0] ?? 0;
    if (
      takes.length !== lengths.length ||
      takes.some((take, index) => take > (lengths[index] ?? 0)) ||
      takes.reduce((sum, take) => sum + take, 0) > budget ||
      (first > 0 && takes[0]! < Math.min(2, first))
    )
      return yield* invalid("expand");
    return takes;
  });

  /**
   * Which handoff groups to offer, in offer order, given how many requested items each covers.
   * Only the newest groups are candidates; a handoff offers far fewer than the service accepts.
   */
  const handoff = Effect.fn("ConversationSummaries.planHandoff")(function* (
    projectId: ProjectId,
    groupSizes: ReadonlyArray<number>,
    limit: number,
  ) {
    const offset = Math.max(0, groupSizes.length - RETRIEVAL_BATCH);
    const candidates = groupSizes.slice(offset);
    const result = yield* decodeGroups(
      yield* retrieve("handoff", projectId, {
        operation: "handoff",
        groupSizes: candidates,
        limit,
      }),
    ).pipe(Effect.mapError((cause) => invalid("handoff", cause)));
    const groups = result.groups;
    if (
      groups.length > limit ||
      new Set(groups).size !== groups.length ||
      groups.some((index) => index >= candidates.length || candidates[index] === 0)
    )
      return yield* invalid("handoff");
    return groups.map((index) => index + offset);
  });

  return { planGeneration, score, expand, handoff };
});

export type ConversationSummaryPlanner = NonNullable<
  Effect.Success<typeof selectedConversationSummaryPlanner>
>;
