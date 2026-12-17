import type { ModelSelection } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const FeatureGenerationPolicy = Schema.Struct({
  tools: Schema.Literals(["none", "read-only"]),
  history: Schema.Literals(["isolated", "thread"]),
  workspace: Schema.Literals(["none", "read-only"]),
  userInstructions: Schema.optionalKey(Schema.Literals(["none", "inherit"])),
});
export type FeatureGenerationPolicy = typeof FeatureGenerationPolicy.Type;

export const FeatureGenerationCapabilities = Schema.Struct({
  tools: Schema.Array(FeatureGenerationPolicy.fields.tools),
  history: Schema.Array(FeatureGenerationPolicy.fields.history),
  workspace: Schema.Array(FeatureGenerationPolicy.fields.workspace),
  userInstructions: Schema.Array(Schema.Literals(["none", "inherit"])),
  maxOutputTokens: Schema.Int.check(Schema.isGreaterThan(0)),
  maxTimeoutMs: Schema.Int.check(Schema.isGreaterThan(0)),
  maxPromptBytes: Schema.Int.check(Schema.isGreaterThan(0)),
});
export type FeatureGenerationCapabilities = typeof FeatureGenerationCapabilities.Type;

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
  /** Attribution only; never imported from a thread's coding instructions or history. */
  readonly purpose?: string;
  /** Provider-enforced completion budget, including reasoning tokens where the provider counts them. */
  readonly maxOutputTokens?: number;
  readonly timeoutMs?: number;
}

export class FeatureGeneration extends Context.Service<
  FeatureGeneration,
  {
    readonly capabilities: (
      modelSelection: ModelSelection,
    ) => Effect.Effect<FeatureGenerationCapabilities, FeatureGenerationError>;
    readonly generate: <Output>(
      request: FeatureGenerationRequest<Output>,
    ) => Effect.Effect<Output, FeatureGenerationError>;
  }
>()("@t3tools/plugin-api/featureGeneration") {}
