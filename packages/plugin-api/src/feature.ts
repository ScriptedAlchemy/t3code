import type { PluginOperationDeclaration } from "@t3tools/contracts";
import type * as Schema from "effect/Schema";

export interface FeatureOperation<
  Input,
  Output,
  Error,
  OperationScope extends PluginOperationDeclaration["scope"] = PluginOperationDeclaration["scope"],
> extends PluginOperationDeclaration {
  readonly scope: OperationScope;
  readonly input: Schema.Codec<Input, unknown>;
  readonly output: Schema.Codec<Output, unknown>;
  readonly error: Schema.Codec<Error, unknown>;
}

export function defineFeatureOperation<
  Input,
  Output,
  Error,
  OperationScope extends PluginOperationDeclaration["scope"] = PluginOperationDeclaration["scope"],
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
