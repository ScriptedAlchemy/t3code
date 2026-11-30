import type { ModelSelection } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const FeatureGenerationPolicy = Schema.Struct({
  tools: Schema.Literals(["none", "read-only"]),
  history: Schema.Literals(["isolated", "thread"]),
  workspace: Schema.Literals(["none", "read-only"]),
});
export type FeatureGenerationPolicy = typeof FeatureGenerationPolicy.Type;

export class FeatureGenerationError extends Schema.TaggedError<
  FeatureGenerationError,
  { readonly brand: unique symbol }
>()("FeatureGenerationError", {
  code: Schema.Literals([
    "invalid-input",
    "unsupported",
    "unavailable",
    "stale",
    "deadline",
    "provider",
    "invalid-output",
    "internal",
  ]),
  retryable: Schema.Boolean,
}) {}

export interface FeatureGenerationRequest<Output> {
  readonly modelSelection: ModelSelection;
  readonly prompt: string;
  readonly output: Schema.Codec<Output, unknown>;
  readonly policy: FeatureGenerationPolicy;
  readonly timeoutMs?: number;
}

export class FeatureGeneration extends Context.Service<
  FeatureGeneration,
  {
    readonly generate: <Output>(
      request: FeatureGenerationRequest<Output>,
    ) => Effect.Effect<Output, FeatureGenerationError>;
  }
>()("@t3tools/plugin-api/featureGeneration") {}
