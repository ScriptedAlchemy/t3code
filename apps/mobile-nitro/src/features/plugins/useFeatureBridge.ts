import { useAtomValue } from "@effect/atom-react";
import {
  answerFeatureInvoke,
  createFeatureBridgeInvoker,
  featureBridgeContext,
  type FeatureBridgeContext,
} from "@t3tools/client-runtime/pluginRuntime/featureBridge";
import type { PluginRuntimeHandlers } from "@t3tools/client-runtime/pluginRuntime/host";
import { AuthFilesystemReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { randomUUID } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";

/** The client's one bridged-read runner, shared by every runtime page it hosts. */
export const invokeFeature = createFeatureBridgeInvoker({
  connectionAtomRuntime,
  registry: appAtomRegistry,
  requestId: randomUUID,
});

/** Lets a mounted page read its admitted plugins' operations in `owner`'s scope, checked here. */
export function useFeatureBridge(
  owner: FeatureBridgeContext["owner"] | null,
  admitted: ReadonlyArray<{ readonly pluginId: string; readonly releaseId: string }>,
): {
  readonly context: FeatureBridgeContext | undefined;
  readonly handlers: PluginRuntimeHandlers;
} {
  const environmentId = EnvironmentId.make(owner?.environmentId ?? "");
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const context =
    owner === null
      ? undefined
      : featureBridgeContext({ owner, config, admitted, canRead, canReadFiles });
  return {
    context,
    // Each read is checked against the context of the render that answers it.
    handlers: {
      "feature.invoke": (params, signal) =>
        answerFeatureInvoke(context ?? null, params, signal, invokeFeature),
    },
  };
}
