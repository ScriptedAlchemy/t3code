import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Stream from "effect/Stream";
import type * as FeatureRuntime from "../plugins/FeatureRuntime.ts";
import { PSTACK_SKILL_PREFIX } from "./providerContract.ts";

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
    readonly bound: Effect.Effect<PstackFeatureBinding>;
    readonly current: () => PstackFeatureBinding | undefined;
    readonly bind: (binding: PstackFeatureBinding) => Effect.Effect<void>;
  }
>()("t3/pstack/PstackFeatureHost") {}

export const layer = Layer.effect(
  PstackFeatureHost,
  Effect.gen(function* () {
    let current: PstackFeatureBinding | undefined;
    const bound = yield* Deferred.make<PstackFeatureBinding>();
    return PstackFeatureHost.of({
      bound: Deferred.await(bound),
      current: () => current,
      bind: Effect.fn("PstackFeatureHost.bind")(function* (binding) {
        current = binding;
        yield* Deferred.succeed(bound, binding);
      }),
    });
  }),
);

export function skillPackOperation(plugin: ServerFeaturePlugin) {
  return plugin.operations.find(
    (operation) =>
      operation.localId === plugin.skillPack?.operationId && operation.scope === "project",
  );
}

/** A harness's own pstack install stays on until T3's plugin can replace it. */
export const replacesNativePstack = Effect.map(Effect.serviceOption(PstackFeatureHost), (host) => {
  const plugin = Option.getOrUndefined(host)
    ?.current()
    ?.runtime.catalog.find(
      (entry) => entry.available && entry.skillPack?.prefix === PSTACK_SKILL_PREFIX,
    );
  return plugin?.generation !== undefined && skillPackOperation(plugin) !== undefined;
});
