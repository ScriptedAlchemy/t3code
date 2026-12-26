import type {
  PluginSubscriptionDeclaration,
  PluginSubscriptionFrame,
  PluginSubscriptionSnapshot,
} from "@t3tools/contracts/plugins";
import type * as Schema from "effect/Schema";

import type { FeatureScope } from "./featureClient.ts";

export interface FeatureSubscription<State> extends PluginSubscriptionDeclaration {
  readonly state: Schema.Codec<State, unknown>;
}

export function defineFeatureSubscription<State>(
  definition: FeatureSubscription<State>,
): FeatureSubscription<State> {
  return Object.freeze(definition);
}

export type FeatureSubscriptionUpdate<State> =
  | (Omit<Exclude<PluginSubscriptionFrame, { readonly type: "resync" }>, "snapshot"> & {
      readonly snapshot: Omit<PluginSubscriptionSnapshot, "state"> & { readonly state: State };
    })
  | Extract<PluginSubscriptionFrame, { readonly type: "resync" }>;

export interface FeatureSubscriptionOptions<State> {
  readonly scope: FeatureScope;
  readonly signal?: AbortSignal;
  readonly cursor?: string;
  /** Apply a whole batch before resolving; honor the signal before asynchronous state writes. */
  readonly onUpdate: (
    update: FeatureSubscriptionUpdate<State>,
    context: { readonly signal: AbortSignal },
  ) => void | Promise<void>;
}
