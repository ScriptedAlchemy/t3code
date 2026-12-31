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

import { connectionAtomRuntime } from "../../connection/runtime";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";

/** The client's one bridged-read runner, shared by every runtime page it hosts. */
export const invokeFeature = createFeatureBridgeInvoker({
  connectionAtomRuntime,
  registry: appAtomRegistry,
  requestId: uuidv4,
});

/** Lets a mounted page read its admitted plugins' operations in `owner`'s scope, checked here. */
export function useFeatureBridge(
  owner: FeatureBridgeContext["owner"] | null,
  admitted: ReadonlyArray<{ readonly pluginId: string; readonly releaseId: string }>,
): {
  readonly context: FeatureBridgeContext | undefined;
  readonly handlers: PluginRuntimeHandlers;
} {
  const environmentId = owner === null ? null : EnvironmentId.make(owner.environmentId);
  const config = useAtomValue(
    serverEnvironment.configValueAtom(environmentId ?? EnvironmentId.make("")),
  );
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
