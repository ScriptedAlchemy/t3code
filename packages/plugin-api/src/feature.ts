import type { FeatureOperationDeclaration } from "@t3tools/contracts/plugins";
import type * as Schema from "effect/Schema";

export type FeatureOperationScope = FeatureOperationDeclaration["scope"];

export interface FeatureOperation<
  Input,
  Output,
  Error,
  OperationScope extends FeatureOperationScope = FeatureOperationScope,
> extends FeatureOperationDeclaration {
  /** `"project"` runs without a thread; the host supplies `FeatureServiceInvocation` instead. */
  readonly scope: OperationScope;
  /**
   * The host must authorize and bind the thread's checkout before running this operation.
   * Activation refuses a project operation that sets it.
   */
  readonly requiresCheckout?: true;
  readonly input: Schema.Codec<Input, unknown>;
  readonly output: Schema.Codec<Output, unknown>;
  readonly error: Schema.Codec<Error, unknown>;
}

export function defineFeatureOperation<
  Input,
  Output,
  Error,
  OperationScope extends FeatureOperationScope = FeatureOperationScope,
>(
  definition: FeatureOperation<Input, Output, Error, OperationScope>,
): FeatureOperation<Input, Output, Error, OperationScope> {
  return Object.freeze(definition);
}

export interface FeaturePluginIdentity {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly hostApiVersion: string;
}
