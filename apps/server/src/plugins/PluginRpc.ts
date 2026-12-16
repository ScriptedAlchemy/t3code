import {
  PluginPreviewError,
  PluginRegistryError,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Stream from "effect/Stream";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as DomainCommit from "./DomainCommit.ts";
import * as FeaturePreviews from "./FeaturePreviews.ts";
import * as FeatureRuntime from "./FeatureRuntime.ts";
import * as PluginRegistry from "./PluginRegistry.ts";

type PluginRpc = Extract<RpcGroup.Rpcs<typeof WsRpcGroup>, { readonly _tag: `plugins.${string}` }>;
const group = RpcGroup.make(
  ...Array.from(WsRpcGroup.requests.values()).filter((rpc): rpc is PluginRpc =>
    rpc._tag.startsWith("plugins."),
  ),
);

export const forSession = Effect.fn("PluginRpc.forSession")(function* (
  currentSession: EnvironmentAuth.AuthenticatedSession,
) {
  const featureRuntime = yield* FeatureRuntime.FeatureRuntime;
  const featurePreviews = Option.getOrUndefined(
    yield* Effect.serviceOption(FeaturePreviews.FeaturePreviews),
  );
  const domainCommit = yield* DomainCommit.DomainCommit;
  const registry = Option.getOrUndefined(
    yield* Effect.serviceOption(PluginRegistry.PluginRegistry),
  );
  return {
    pluginConfig: {
      featurePlugins: featureRuntime.catalog,
      pluginPreviews: featurePreviews !== undefined,
      ...(registry === undefined ? {} : { pluginRegistry: true }),
    },
    pluginHandlers: group.of({
      [WS_METHODS.pluginsList]: () =>
        Effect.succeed(registry?.list(featureRuntime.catalog) ?? { plugins: [] }),
      [WS_METHODS.pluginsSetEnabled]: (input) =>
        registry?.setEnabled(input, featureRuntime.catalog) ??
        Effect.fail(new PluginRegistryError({ reason: "unavailable" })),
      [WS_METHODS.pluginsInvoke]: (input) => featureRuntime.invoke(input, currentSession),
      [WS_METHODS.pluginsPreviewWatch]: (input) =>
        featurePreviews?.watch(input.environmentId, currentSession) ??
        Stream.fail(new PluginPreviewError({ code: "unavailable" })),
      [WS_METHODS.pluginsPreviewClick]: (input) =>
        featurePreviews?.click(input, currentSession) ??
        Effect.fail(new PluginPreviewError({ code: "unavailable" })),
      [WS_METHODS.pluginsPreviewStop]: (input) =>
        featurePreviews?.stop(input, currentSession) ??
        Effect.fail(new PluginPreviewError({ code: "unavailable" })),
      [WS_METHODS.pluginsSubscribe]: (input) => featureRuntime.subscribe(input, currentSession),
      [WS_METHODS.pluginsCommand]: (input) => domainCommit.execute(input, currentSession),
    }),
  };
});
