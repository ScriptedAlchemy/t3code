import type { ProjectId } from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as FeaturePlanners from "../../plugins/FeaturePlanners.ts";
import * as IntelligencePlugins from "../../plugins/IntelligencePlugins.ts";

const MAX_BATCH = 128;
const fraction = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
const Signals = Schema.Struct({
  lexical: fraction,
  holographic: fraction,
  tokenOverlap: fraction,
  trust: fraction,
  temporalDecay: fraction,
  reinforcement: Schema.Number.check(Schema.isBetween({ minimum: 1, maximum: 1.5 })),
});
const decodeSignals = Schema.decodeUnknownEffect(Schema.Array(Signals));
const Output = Schema.Struct({
  scores: Schema.Array(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1.5 }))),
});

/** Undefined when the server selects no memory plugin. */
export const selectedFactSearchScoring = Effect.gen(function* () {
  const bind = yield* FeaturePlanners.selectedBinding(
    (yield* IntelligencePlugins.selected).memory.pluginId,
  );
  if (!bind) return undefined;
  /** Scores in input order, or undefined when the running release predates search scoring. */
  return Effect.fn("ProjectKnowledge.scoreFactSearch")(function* (
    projectId: ProjectId,
    signals: ReadonlyArray<typeof Signals.Type>,
  ) {
    const invoke = yield* bind({ id: "t3/project-memory-search", projectId });
    if (!invoke) return undefined;
    // Decoding also drops any field outside the contract before it reaches the plugin.
    const candidates = yield* decodeSignals(signals);
    const batches = yield* Effect.forEach(
      Arr.chunksOf(candidates, MAX_BATCH),
      Effect.fnUntraced(function* (batch) {
        const { scores } = yield* invoke({ candidates: batch }).pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Output.check(
                Schema.makeFilter(
                  (output) =>
                    output.scores.length === batch.length || "Expected one score per candidate",
                ),
              ),
            ),
          ),
        );
        return scores;
      }),
      // Ranking admits at most 1,000 facts, so this is at most eight calls.
      { concurrency: "unbounded" },
    );
    return batches.flat();
  });
});
