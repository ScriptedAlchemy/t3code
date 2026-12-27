import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Stream from "effect/Stream";
import type * as FeatureRuntime from "../plugins/FeatureRuntime.ts";

export interface SkillPackBinding {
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
export class SkillPackHost extends Context.Service<
  SkillPackHost,
  {
    readonly bound: Effect.Effect<SkillPackBinding>;
    readonly current: () => SkillPackBinding | undefined;
    readonly bind: (binding: SkillPackBinding) => Effect.Effect<void>;
  }
>()("t3/skillPacks/SkillPackHost") {}

export const layer = Layer.effect(
  SkillPackHost,
  Effect.gen(function* () {
    let current: SkillPackBinding | undefined;
    const bound = yield* Deferred.make<SkillPackBinding>();
    return SkillPackHost.of({
      bound: Deferred.await(bound),
      current: () => current,
      bind: Effect.fn("SkillPackHost.bind")(function* (binding) {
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

export function nativeReplacements(
  catalog: ReadonlyArray<ServerFeaturePlugin>,
  harness: "codex" | "claude",
): ReadonlySet<string> {
  const seen = new Set<string>();
  const prefixes = new Set<string>();
  for (const plugin of catalog) {
    const pack = plugin.skillPack;
    if (!plugin.available || !pack || seen.has(pack.prefix)) continue;
    // The composer uses the first available pack for a duplicate prefix.
    seen.add(pack.prefix);
    if (!plugin.generation || !skillPackOperation(plugin)) continue;
    if (pack.replacesNative?.includes(harness)) prefixes.add(pack.prefix);
  }
  return prefixes;
}

export const nativePluginPrefixes = Effect.fn("SkillPackHost.nativePluginPrefixes")(function* (
  harness: "codex" | "claude",
) {
  const host = yield* Effect.serviceOption(SkillPackHost);
  const catalog = Option.getOrUndefined(host)?.current()?.runtime.catalog ?? [];
  return nativeReplacements(catalog, harness);
});
