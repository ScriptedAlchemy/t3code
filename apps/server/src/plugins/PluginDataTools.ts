import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

import type { FeatureToolBinding } from "./FeatureToolDispatch.ts";

export const isPluginDataTool = ({ declaration }: Pick<FeatureToolBinding, "declaration">) =>
  declaration.access === "command" && declaration.effects === "data";

/**
 * The tools of running plugins that change only the plugin's own data in the caller's project.
 * Agents manage that data themselves, so provider adapters answer a request to run one without
 * asking. T3's MCP server still checks the caller, project and plugin on every call.
 */
export class PluginDataTools extends Context.Service<
  PluginDataTools,
  {
    readonly names: () => ReadonlySet<string>;
    /** `tools` is read on every call, so a plugin that starts late or stops is followed. */
    readonly publish: (
      tools: ReadonlyArray<FeatureToolBinding>,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/plugins/PluginDataTools") {}

// Provider sessions are built before plugins activate, as for FeaturePlanners.
export const layer = Layer.sync(PluginDataTools, () => {
  let published: ReadonlyArray<FeatureToolBinding> = [];
  return PluginDataTools.of({
    names: () =>
      new Set(
        published.flatMap((tool) =>
          isPluginDataTool(tool) && tool.isCurrent() ? [tool.name] : [],
        ),
      ),
    publish: Effect.fn("PluginDataTools.publish")(function* (tools) {
      published = tools;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (published === tools) published = [];
        }),
      );
    }),
  });
});
