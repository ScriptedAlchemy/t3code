import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ServerFeaturePlugin } from "@t3tools/contracts/plugins";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Stream from "effect/Stream";
import type * as FeatureRuntime from "../plugins/FeatureRuntime.ts";
import * as ServerSettings from "../serverSettings.ts";
import { PSTACK_PLUGIN_ID, PSTACK_SKILL_PREFIX } from "./providerContract.ts";

export interface PstackFeatureBinding {
  readonly runtime: Pick<
    FeatureRuntime.FeatureRuntime["Service"],
    "catalog" | "catalogChanges" | "invoke" | "parseLegacyModels"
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

export function nativeReplacements(
  catalog: ReadonlyArray<ServerFeaturePlugin>,
  harness: "codex" | "claude",
  pstackEnabled: boolean,
): ReadonlySet<string> {
  const seen = new Set<string>();
  const prefixes = new Set<string>();
  for (const plugin of catalog) {
    const pack = plugin.skillPack;
    if (!plugin.available || !pack || seen.has(pack.prefix)) continue;
    // The composer uses the first available pack for a duplicate prefix.
    seen.add(pack.prefix);
    if (!plugin.generation || !skillPackOperation(plugin)) continue;
    if (pack.prefix === PSTACK_SKILL_PREFIX && !pstackEnabled) continue;
    // The first published skill pack predates the harness declaration.
    const legacy =
      plugin.pluginId === PSTACK_PLUGIN_ID &&
      plugin.releaseId === "pstack-0.16.0-t3code.1" &&
      pack.prefix === PSTACK_SKILL_PREFIX;
    if (pack.replacesNative?.includes(harness) ?? legacy) prefixes.add(pack.prefix);
  }
  return prefixes;
}

export const nativePluginPrefixes = Effect.fn("PstackFeatureHost.nativePluginPrefixes")(function* (
  harness: "codex" | "claude",
) {
  const host = yield* Effect.serviceOption(PstackFeatureHost);
  const catalog = Option.getOrUndefined(host)?.current()?.runtime.catalog;
  if (!catalog?.some((plugin) => plugin.available && plugin.skillPack)) return new Set<string>();
  const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  if (Option.isNone(settings)) return new Set<string>();
  const current = yield* settings.value.getSettings.pipe(Effect.orElseSucceed(() => undefined));
  return current ? nativeReplacements(catalog, harness, current.pstackEnabled) : new Set<string>();
});
