import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const FeatureGenerationPolicy = Schema.Struct({
  /** Read-only tools can request a subset of workspaceFiles by index. Requires read-only
   * workspace access. The host executes at most one selection and splits the token budget
   * across selection and output. No provider shell or MCP access is granted.
   */
  tools: Schema.Literals(["none", "read-only"]),
  history: Schema.Literals(["isolated", "thread"]),
  workspace: Schema.Literals(["none", "read-only"]),
  /** Inherit only instructions the user saved on this exact configured text generator. */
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
    /** The selected instance is reachable, but no longer advertises this model. */
    "model-not-listed",
    /** The listed choice no longer matches the saved provider revision. */
    "provider-changed",
    "stale",
    "deadline",
    "provider",
    "invalid-output",
    "internal",
    "dispatch-already-claimed",
    /** The user has model use off for this plugin, or paused for every plugin. */
    "background-off",
    /** The plugin used its calls for today. The count resets at midnight on the server. */
    "daily-limit",
  ]),
  retryable: Schema.Boolean,
  /** Set only when T3 is certain no model request was sent for this task, in this attempt or an
   * earlier one, so asking again from a new command cannot charge the user twice. Absent means a
   * request may have been sent, or that the host predates this field. */
  notSent: Schema.optionalKey(Schema.Literal(true)),
}) {}

export interface FeatureGenerationRequest<Output> {
  readonly modelSelection: ModelSelection;
  readonly prompt: string;
  readonly output: Schema.Codec<Output, unknown>;
  readonly policy: FeatureGenerationPolicy;
  /** With read-only workspace access, request up to four UTF-8 text files at the
   * task checkout's current Git commit. Each relative path must identify an ordinary
   * file of at most 16 KiB. Untracked files and working-tree edits are excluded.
   */
  readonly workspaceFiles?: ReadonlyArray<string>;
  /** Attribution only; never imported from a thread's coding instructions or history. */
  readonly purpose?: string;
  /** Provider-enforced completion budget, including reasoning tokens where the provider counts them. */
  readonly maxOutputTokens?: number;
  /**
   * How long to wait for the answer, at most `capabilities().maxTimeoutMs`: 30 seconds, or as long
   * as the task itself may run when it declares more. Without it the request waits that maximum.
   */
  readonly timeoutMs?: number;
}

/** A listed provider model. `revision` is opaque and changes when T3 cannot show that the
 * instance still uses the same account and configuration. Store it with the user's consent. */
export const FeatureProviderSelection = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  revision: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
});
export type FeatureProviderSelection = typeof FeatureProviderSelection.Type;

/** One invocation in an empty directory without T3 tools or thread history.
 * Native settings, billing and limits apply. T3 never substitutes an HTTP generator.
 * See FeatureGenerationError for refusals before dispatch. */
export type FeatureProviderRequest<Output> = Pick<
  FeatureGenerationRequest<Output>,
  "prompt" | "output" | "purpose" | "timeoutMs"
> & { readonly modelSelection: FeatureProviderSelection };

export interface FeatureProviderGeneration {
  /** Eligible models for this task's project. Dispatch checks availability again. */
  readonly models: Effect.Effect<ReadonlyArray<FeatureProviderSelection>, FeatureGenerationError>;
  readonly generate: <Output>(
    request: FeatureProviderRequest<Output>,
  ) => Effect.Effect<Output, FeatureGenerationError>;
}

export class FeatureGeneration extends Context.Service<
  FeatureGeneration,
  {
    /** Run the task's final consent, evidence and reservation check before each model send
     * in this operation. Both routes check host policy first. A failed check prevents the send.
     * The check runs with the caller's services, without transport credentials. */
    readonly withDispatchAdmission: <A, E, R>(
      check: Effect.Effect<void, FeatureGenerationError>,
      operation: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** Absent on older hosts. Never redirect a provider request to generate(). */
    readonly provider?: FeatureProviderGeneration;
    readonly capabilities: (
      modelSelection: ModelSelection,
    ) => Effect.Effect<FeatureGenerationCapabilities, FeatureGenerationError>;
    readonly generate: <Output>(
      request: FeatureGenerationRequest<Output>,
    ) => Effect.Effect<Output, FeatureGenerationError>;
  }
>()("@t3tools/plugin-api/featureGeneration") {}
