import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Stream from "effect/Stream";
import type * as FeatureRuntime from "../plugins/FeatureRuntime.ts";
import { PSTACK_PLUGIN_ID } from "./providerContract.ts";

export interface PstackFeatureBinding {
  readonly runtime: Pick<
    FeatureRuntime.FeatureRuntime["Service"],
    "catalog" | "catalogChanges" | "invoke"
  >;
  readonly environmentId: EnvironmentId;
  /** Plugin reads are project-scoped; the composer catalog has no project of its own. */
  readonly anyProject: Effect.Effect<ProjectId | undefined>;
  /** Emits once if the environment has no project yet and gets its first. */
  readonly firstProject: Stream.Stream<unknown>;
}

/** The feature runtime starts above orchestration, which needs the pack, so it binds late. */
export class PstackFeatureHost extends Context.Service<
  PstackFeatureHost,
  {
    readonly current: () => PstackFeatureBinding | undefined;
    readonly bind: (binding: PstackFeatureBinding) => Effect.Effect<void>;
  }
>()("t3/pstack/PstackFeatureHost") {}

export const layer = Layer.sync(PstackFeatureHost, () => {
  let current: PstackFeatureBinding | undefined;
  return PstackFeatureHost.of({
    current: () => current,
    bind: Effect.fn("PstackFeatureHost.bind")((binding) =>
      Effect.sync(() => {
        current = binding;
      }),
    ),
  });
});

export const findPlugin = (binding: PstackFeatureBinding | undefined) =>
  binding?.runtime.catalog.find((entry) => entry.pluginId === PSTACK_PLUGIN_ID);

/** A harness's own pstack install stays on until T3's plugin can replace it. */
export const replacesNativePstack = Effect.map(
  Effect.serviceOption(PstackFeatureHost),
  (host) => findPlugin(Option.getOrUndefined(host)?.current())?.available === true,
);
