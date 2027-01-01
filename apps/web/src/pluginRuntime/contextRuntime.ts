import type { PluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import { answerComposerContext } from "@t3tools/client-runtime/pluginRuntime/composerContext";
import type {
  ComposerContextAnswer,
  ComposerContextMount,
} from "@t3tools/client-runtime/pluginRuntime/protocol";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { PluginSearchQuery } from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";

import { createBridgedFeatureClient } from "./bridgedFeatureClient";

/**
 * Runs the admitted codecs for one composer context mount. Each codec reads only its own release's
 * thread operations, as web's composer allows, and every read crosses the host's feature bridge.
 */
export function answerContextMount(
  bridge: Pick<PluginRuntimeClient, "request">,
  mount: ComposerContextMount,
  registry: Pick<ComposerUiRegistry, "getSnapshot">,
): Promise<ComposerContextAnswer> {
  const features = createBridgedFeatureClient(bridge, mount.feature);
  return answerComposerContext(
    registry.getSnapshot().contextCodecs,
    mount,
    (entry, signal): PluginSearchQuery =>
      async (operation, input) => {
        if (signal.aborted || operation.scope !== "thread" || operation.access !== "read")
          return { ok: false, code: "forbidden", retryable: false };
        return features.invoke(
          {
            pluginId: entry.pluginId,
            releaseId: entry.releaseId,
            hostApiVersion: featureHostCompatibility.hostApiVersion,
          },
          operation,
          input,
          { scope: mount.scope, signal },
        );
      },
  );
}
