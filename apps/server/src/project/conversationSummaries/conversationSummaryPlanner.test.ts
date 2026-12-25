import { assert, it } from "effect-rstest";
import { conversationSummarySourceKey, MessageId, ProjectId, ThreadId } from "@t3tools/contracts";
import { FeatureServiceError } from "@t3tools/plugin-api/feature-services";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

import * as FeaturePlanners from "../../plugins/FeaturePlanners.ts";
import {
  type ConversationSummaryPlanError,
  selectedConversationSummaryPlanner,
} from "./conversationSummaryPlanner.ts";
import type { SummarySource } from "./conversationSummarySources.ts";
import type { SummaryNode } from "./conversationSummaryTree.ts";

const projectId = ProjectId.make("00000000-0000-4000-8000-000000000002");
const threadId = ThreadId.make("planner-thread");
const source = (index: number, text: string): SummarySource => ({
  ref: {
    kind: "message",
    threadId,
    messageId: MessageId.make(`planner-${index}`),
    digest: "d".repeat(64),
  },
  role: index % 2 === 0 ? "user" : "assistant",
  text,
  createdAt: DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 0, index)),
});
// The third source alone fits the 32,000-byte prompt bound, but not beside the second.
const settled = [
  source(0, "a".repeat(100)),
  source(1, "b".repeat(100)),
  source(2, "日".repeat(10_600)),
  source(3, "c".repeat(100)),
];
const covered = new Set([conversationSummarySourceKey(settled[3]!.ref)]);
const roots = Array.from({ length: 5 }, (_, index): SummaryNode => ({
  row: { id: `root-${index}`, sources: [], scrubbed: false, position: `${index}` },
  depth: 0,
  children: [],
  leafSources: [],
}));

type Operation = "plan" | "search" | "expand" | "handoff";
const run = (operation: Operation, output: unknown, limit = 2, inputRoots = roots) => {
  const inputs: Array<unknown> = [];
  return Effect.gen(function* () {
    const planner = yield* selectedConversationSummaryPlanner;
    assert.isDefined(planner);
    const planned: Effect.Effect<unknown, ConversationSummaryPlanError> =
      operation === "plan"
        ? planner!
            .planGeneration({ projectId, threadId, settled, covered, roots: inputRoots })
            .pipe(Effect.map((plan) => ({ ...plan, chunks: plan.chunks.map((c) => c.length) })))
        : operation === "search"
          ? planner!.score(projectId, {
              weights: [1],
              averageChars: 10,
              documents: [
                { chars: 10, frequencies: [1] },
                { chars: 20, frequencies: [2] },
              ],
            })
          : operation === "expand"
            ? planner!.expand(projectId, [10, null, 4], 12)
            : planner!.handoff(projectId, [2, 0, 3], limit);
    return { result: yield* Effect.exit(planned), inputs };
  }).pipe(
    Effect.provideService(
      FeaturePlanners.FeaturePlanners,
      FeaturePlanners.FeaturePlanners.of({
        publish: () => Effect.void,
        bind: () => Effect.die("Unexpected service binding"),
        invoke: (request) => {
          inputs.push(request.input);
          return output === "unavailable" || output === "invalid-output"
            ? Effect.fail(new FeatureServiceError({ reason: output }))
            : Effect.succeed(output);
        },
      }),
    ),
    Effect.provideService(HostProcess.Environment, {
      T3CODE_CONVERSATION_SUMMARY_PLUGIN: "tracedecay/workspace",
    }),
  );
};

it.effect("keeps the built-in planners when no summary plugin is selected", () =>
  Effect.gen(function* () {
    assert.isUndefined(yield* selectedConversationSummaryPlanner);
  }).pipe(Effect.provideService(HostProcess.Environment, {})),
);

it.effect("rejects a roll-up that would repeatedly condense a single deep root", () =>
  Effect.gen(function* () {
    const { result } = yield* run(
      "plan",
      { leaves: [], rollups: [0] },
      2,
      roots.map((root, index) => ({ ...root, depth: index === 0 ? 4 : 0 })),
    );
    assert.deepInclude(Option.getOrUndefined(Exit.findErrorOption(result)), {
      operation: "plan",
      reason: "invalid-output",
    });
  }),
);

it.effect.each([
  {
    name: "plan within bounds",
    operation: "plan",
    output: {
      leaves: [
        { start: 0, end: 2 },
        { start: 2, end: 3 },
      ],
      rollups: [1, 0],
    },
    expected: { chunks: [2, 1], rollups: [1, 0] },
  },
  {
    name: "overlapping leaves",
    operation: "plan",
    output: {
      leaves: [
        { start: 0, end: 2 },
        { start: 1, end: 3 },
      ],
      rollups: [],
    },
  },
  {
    name: "empty leaf",
    operation: "plan",
    output: { leaves: [{ start: 1, end: 1 }], rollups: [] },
  },
  {
    name: "leaf past the sources",
    operation: "plan",
    output: { leaves: [{ start: 2, end: 5 }], rollups: [] },
  },
  {
    name: "leaf over a covered range",
    operation: "plan",
    output: { leaves: [{ start: 2, end: 4 }], rollups: [] },
  },
  {
    name: "leaf over the byte bound",
    operation: "plan",
    output: { leaves: [{ start: 1, end: 3 }], rollups: [] },
  },
  { name: "roll-up past the roots", operation: "plan", output: { leaves: [], rollups: [2] } },
  { name: "repeated roll-up", operation: "plan", output: { leaves: [], rollups: [0, 0] } },
  {
    name: "negative index",
    operation: "plan",
    output: { leaves: [{ start: -1, end: 1 }], rollups: [] },
  },
  { name: "unavailable planner", operation: "plan", output: "unavailable", reason: "unavailable" },
  { name: "output its service rejected", operation: "search", output: "invalid-output" },
  {
    name: "scores",
    operation: "search",
    output: { operation: "search", scores: [1, 0.5] },
    expected: [1, 0.5],
  },
  { name: "missing score", operation: "search", output: { operation: "search", scores: [1] } },
  { name: "negative score", operation: "search", output: { operation: "search", scores: [-1, 0] } },
  {
    name: "non-finite score",
    operation: "search",
    output: { operation: "search", scores: [Number.NaN, 1] },
  },
  {
    name: "wrong operation",
    operation: "search",
    output: { operation: "expand", lengths: [1, 1] },
  },
  {
    name: "expansion within budget",
    operation: "expand",
    output: { operation: "expand", lengths: [10, 0, 2] },
    expected: [10, 0, 2],
  },
  {
    name: "take past a source",
    operation: "expand",
    output: { operation: "expand", lengths: [11, 0, 0] },
  },
  {
    name: "take from an unavailable source",
    operation: "expand",
    output: { operation: "expand", lengths: [2, 1, 0] },
  },
  {
    name: "take past the budget",
    operation: "expand",
    output: { operation: "expand", lengths: [10, 0, 4] },
  },
  {
    name: "expansion without progress",
    operation: "expand",
    output: { operation: "expand", lengths: [0, 0, 4] },
  },
  {
    name: "handoff offers",
    operation: "handoff",
    output: { operation: "handoff", groups: [2, 0] },
    expected: [2, 0],
  },
  {
    name: "empty handoff group",
    operation: "handoff",
    output: { operation: "handoff", groups: [1] },
  },
  {
    name: "repeated handoff group",
    operation: "handoff",
    output: { operation: "handoff", groups: [2, 2] },
  },
  {
    name: "handoff group past the candidates",
    operation: "handoff",
    output: { operation: "handoff", groups: [3] },
  },
  {
    name: "handoff over its limit",
    operation: "handoff",
    output: { operation: "handoff", groups: [2, 0] },
    limit: 1,
  },
] as const)("validates a plugin's $name", ({ operation, output, ...row }) =>
  Effect.gen(function* () {
    const { result, inputs } = yield* run(
      operation,
      output,
      "limit" in row ? row.limit : undefined,
    );
    if ("expected" in row) {
      assert.deepEqual(result, Exit.succeed(row.expected));
      // The plugin is told sizes and flags, never the conversation.
      assert.notMatch(JSON.stringify(inputs), /aaa|日|planner-|d{64}/);
      return;
    }
    assert.deepInclude(Option.getOrUndefined(Exit.findErrorOption(result)), {
      operation,
      reason: "reason" in row ? row.reason : "invalid-output",
    });
  }),
);
