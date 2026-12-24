import * as NodeModule from "node:module";
import type { ProjectId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as IntelligencePlugins from "../../plugins/IntelligencePlugins.ts";
import * as FeaturePlanners from "../../plugins/FeaturePlanners.ts";
import { eligibleForRecall } from "./recallPlanner.ts";
import {
  measureRecallCandidates,
  RECALL_MESSAGE_CHARS,
  type RecallFactText,
  type RecallVocabulary,
} from "./recallRelevance.ts";

export const RECALL_PLAN_MAX_CANDIDATES = 1_000;
const fraction = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
const RecallInput = Schema.Struct({
  operation: Schema.Literal("recall"),
  candidates: Schema.Array(
    Schema.Struct({
      queryCoverage: fraction,
      factCoverage: fraction,
      matches: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: RECALL_MESSAGE_CHARS })),
      longCjkMatch: Schema.Boolean,
      restated: Schema.Boolean,
    }),
  ).check(Schema.isMaxLength(RECALL_PLAN_MAX_CANDIDATES)),
});
const decodeInput = Schema.decodeUnknownEffect(RecallInput);
interface CurationInput {
  readonly operation: "curation";
  readonly candidates: ReadonlyArray<{
    readonly protected: boolean;
    readonly verifiedSources: number;
    readonly citedSources: number;
    readonly helpful: number;
    readonly unhelpful: number;
    readonly irrelevant: number;
  }>;
}
const decodeDecisions = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ index: Schema.Int, eligible: Schema.Boolean })),
);

class MemoryPlanError extends Schema.TaggedError<MemoryPlanError>()("MemoryPlanError", {
  reason: Schema.Literals(["unavailable", "invalid-output"]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

// Node caches CommonJS containers. Reinitializing one requires the identical share scope.
const noShares = Object.freeze({});
const callable = Schema.declare((value): value is (input: unknown) => unknown =>
  Predicate.isFunction(value),
);
const decodeContainer = Schema.decodeUnknownSync(Schema.Struct({ init: callable, get: callable }));
const decodePlanner = Schema.decodeUnknownSync(Schema.Struct({ planMemory: callable }));

const loadContainer = Effect.fn("ProjectKnowledge.loadMemoryContainer")(function* (
  entry: string | undefined,
) {
  if (entry === undefined) return undefined;
  const path = yield* Path.Path;
  const load = yield* Effect.cachedWithTTL(
    Effect.tryPromise({
      try: async (signal) => {
        if (!path.isAbsolute(entry) || path.extname(entry) !== ".cjs")
          throw new Error("Expected an absolute Node container path.");
        const require = NodeModule.createRequire(import.meta.url);
        const container = decodeContainer(require(entry));
        await container.init(noShares);
        signal.throwIfAborted();
        const factory = await container.get("./t3/project-memory-plan/v1");
        signal.throwIfAborted();
        if (!Predicate.isFunction(factory)) throw new Error("Missing memory plan factory.");
        return decodePlanner(factory()).planMemory;
      },
      catch: (cause) => new MemoryPlanError({ reason: "unavailable", cause }),
    }),
    (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
  );

  return Effect.fn("ProjectKnowledge.invokeMemoryContainer")(function* (
    _projectId: ProjectId,
    input: unknown,
  ) {
    const planMemory = yield* load;
    return yield* Effect.tryPromise({
      try: async () => planMemory(input),
      catch: (cause) => new MemoryPlanError({ reason: "unavailable", cause }),
    });
  });
});

export const makeMemoryPlan = Effect.fn("ProjectKnowledge.makeMemoryPlan")(function* (
  entry: string | undefined,
) {
  const plugin = yield* FeaturePlanners.selected(
    (yield* IntelligencePlugins.selected).memory.pluginId,
  );
  const invoke = plugin
    ? (projectId: ProjectId, input: unknown) =>
        plugin({ id: "t3/project-memory-plan", projectId, input })
    : yield* loadContainer(entry);
  if (!invoke) return undefined;
  return Effect.fn("ProjectKnowledge.planMemory")(function* (
    projectId: ProjectId,
    input: typeof RecallInput.Type | CurationInput,
    canSelect: (index: number) => boolean,
  ) {
    const size = input.candidates.length;
    const result = yield* invoke(projectId, input);
    if (!Array.isArray(result) || result.length !== size)
      return yield* new MemoryPlanError({ reason: "invalid-output" });
    const decisions = yield* decodeDecisions(result);
    const seen = new Set<number>();
    for (const { index, eligible } of decisions) {
      if (index < 0 || index >= size || seen.has(index) || (eligible && !canSelect(index)))
        return yield* new MemoryPlanError({ reason: "invalid-output" });
      seen.add(index);
    }
    return decisions;
  });
});

export const selectedRecallPlan = Effect.gen(function* () {
  const plan = yield* makeMemoryPlan((yield* HostProcess.Environment).T3CODE_PROJECT_MEMORY_PLAN);
  if (!plan) return undefined;
  return Effect.fn("ProjectKnowledge.planRecall")(function* <Fact extends RecallFactText>(
    projectId: ProjectId,
    query: string,
    facts: ReadonlyArray<Fact>,
    stats: RecallVocabulary,
  ) {
    const measured = measureRecallCandidates(query, facts, stats);
    const input = yield* decodeInput({
      operation: "recall",
      // Summing the same weights in fact and query order can round a full match above one.
      candidates: measured.map((row) => ({ ...row, factCoverage: Math.min(1, row.factCoverage) })),
    });
    const decisions = yield* plan(projectId, input, (index) => eligibleForRecall(measured[index]!));
    return decisions.map(({ index, eligible }) => ({ fact: facts[index]!, passes: eligible }));
  });
});
