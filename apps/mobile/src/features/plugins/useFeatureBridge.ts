import { NO_ENVIRONMENT_ID } from "@t3tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import {
  createFeatureBridgeInvoker,
  createFeatureBridgeRunners,
  featureBridgeContext,
  featureBridgeHandlers,
  type FeatureBridgeContext,
} from "@t3tools/client-runtime/pluginRuntime/featureBridge";
import type { PluginRuntimeHandlers } from "@t3tools/client-runtime/pluginRuntime/host";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { connectionAtomRuntime } from "../../connection/runtime";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { environmentSession, readEnvironmentScope, useEnvironmentScope } from "../../state/session";

/** The client's one bridged-read runner, shared by every runtime page it hosts. */
export const invokeFeature = createFeatureBridgeInvoker({
  connectionAtomRuntime,
  registry: appAtomRegistry,
  requestId: uuidv4,
});

const featureRunners = createFeatureBridgeRunners({
  connectionAtomRuntime,
  registry: appAtomRegistry,
  requestId: uuidv4,
});

/** What `admitted` may reach as `owner` at the moment it asks, from the live catalog and grants. */
export function readFeatureBridgeContext(
  owner: FeatureBridgeContext["owner"],
  admitted: ReadonlyArray<{ readonly pluginId: string; readonly releaseId: string }>,
): FeatureBridgeContext | null {
  const environmentId = EnvironmentId.make(owner.environmentId);
  return (
    featureBridgeContext({
      owner,
      config: appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
      admitted,
      canRead: readEnvironmentScope(environmentId, AuthOrchestrationReadScope),
      canReadFiles: readEnvironmentScope(environmentId, AuthFilesystemReadScope),
      canOperate: readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
    }) ?? null
  );
}

/**
 * Lets a mounted page read, command and watch its admitted plugins in `owner`'s scope. Every call
 * and watch frame is checked here against the current release catalog and grants.
 */
export function useFeatureBridge(
  owner: FeatureBridgeContext["owner"] | null,
  admitted: ReadonlyArray<{ readonly pluginId: string; readonly releaseId: string }>,
): {
  readonly context: FeatureBridgeContext | undefined;
  readonly handlers: PluginRuntimeHandlers;
} {
  const environmentId = owner === null ? null : EnvironmentId.make(owner.environmentId);
  const configAtom = serverEnvironment.configValueAtom(environmentId ?? NO_ENVIRONMENT_ID);
  const config = useAtomValue(configAtom);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const context =
    owner === null
      ? undefined
      : featureBridgeContext({ owner, config, admitted, canRead, canReadFiles, canOperate });
  return {
    context,
    handlers: featureBridgeHandlers({
      context: () => (owner === null ? null : readFeatureBridgeContext(owner, admitted)),
      changes: (listener) => {
        if (environmentId === null) return () => {};
        const stops = [
          appAtomRegistry.subscribe(configAtom, listener),
          appAtomRegistry.subscribe(environmentSession.sessionStateAtom(environmentId), listener),
        ];
        return () => {
          for (const stop of stops) stop();
        };
      },
      invoke: invokeFeature,
      runners: featureRunners,
    }),
  };
}
