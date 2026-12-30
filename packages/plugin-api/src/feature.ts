import type { FeatureOperationDeclaration } from "@t3tools/contracts/plugins";
import {
  PluginScreenProblem,
  PluginScreenRequest,
  PluginScreenView,
} from "@t3tools/contracts/pluginScreens";
import type * as Schema from "effect/Schema";

export type FeatureOperationScope = FeatureOperationDeclaration["scope"];

export interface FeatureOperation<
  Input,
  Output,
  Error,
  OperationScope extends FeatureOperationScope = FeatureOperationScope,
> extends FeatureOperationDeclaration {
  /**
   * `"project"` runs without a thread, and `"environment"` without a project too. The host supplies
   * `FeatureServiceInvocation` instead.
   */
  readonly scope: OperationScope;
  /**
   * The host must authorize and bind the thread's checkout before running this operation.
   * Activation refuses a project or environment operation that sets it.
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

/** The read behind a declared screen. The host draws what it returns; see `PluginScreenView`. */
export function defineFeatureScreenOperation<
  OperationScope extends Exclude<FeatureOperationScope, "thread">,
>(
  definition: Pick<
    FeatureOperation<never, never, never, OperationScope>,
    "localId" | "version" | "scope"
  >,
): FeatureOperation<PluginScreenRequest, PluginScreenView, PluginScreenProblem, OperationScope> {
  return defineFeatureOperation({
    localId: definition.localId,
    version: definition.version,
    scope: definition.scope,
    access: "read",
    input: PluginScreenRequest,
    output: PluginScreenView,
    error: PluginScreenProblem,
  });
}

export type {
  PluginScreenDeclaration,
  PluginScreenPlacement,
  PluginScreenPresentation,
  PluginScreenItem,
  PluginScreenParameters,
  PluginScreenProblem,
  PluginScreenRequest,
  PluginScreenView,
} from "@t3tools/contracts/pluginScreens";

export interface FeaturePluginIdentity {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly hostApiVersion: string;
}
