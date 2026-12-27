import type { FeatureModelEvaluation } from "@t3tools/plugin-api/feature-server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

// Orchestration and the environment descriptor start before feature activation.
export class EvaluationPlugin extends Context.Service<
  EvaluationPlugin,
  {
    readonly current: () => FeatureModelEvaluation | undefined;
    readonly bind: (read: () => FeatureModelEvaluation | undefined) => void;
  }
>()("t3/modelEvaluations/EvaluationPlugin") {}

export const layer = Layer.effect(
  EvaluationPlugin,
  Effect.sync(() => {
    let current: () => FeatureModelEvaluation | undefined = () => undefined;
    return EvaluationPlugin.of({
      current: () => current(),
      bind: (read) => {
        current = read;
      },
    });
  }),
);
