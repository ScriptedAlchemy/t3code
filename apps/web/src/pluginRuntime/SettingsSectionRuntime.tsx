import type { PluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import type { SettingsSectionMount } from "@t3tools/client-runtime/pluginRuntime/protocol";
import { FeatureClientProvider } from "@t3tools/plugin-api/feature-client";
import { UiViewSurface } from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { useEffect, useState } from "react";

import { unavailableFeatureClient } from "../federation/unavailableFeatureClient";
import { observeResize } from "../lib/observeResize";
import { createBridgedFeatureClient } from "./bridgedFeatureClient";
import { OriginalReporter } from "./OriginalReporter";
import { SettingsSectionBody } from "./SettingsSectionBody";

type Bridge = Pick<PluginRuntimeClient, "post" | "request" | "onOriginalHeight" | "onSectionBody">;

/**
 * A settings section's plugin views. The native client draws the section over the placeholder that
 * stands in for it, so decorators and a replacement place it as on web. For a section it has no
 * native control for, it either sends the section's data, which the page draws with web's control,
 * or mounts contributions only.
 */
export function SettingsSectionRuntime(props: {
  readonly bridge: Bridge;
  readonly mount: SettingsSectionMount;
  readonly registry: ComposerUiRegistry;
  readonly locale: string;
}) {
  const { bridge, mount } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native client sizes the page to its content
  useEffect(() => {
    const root = document.getElementById("t3-plugin-runtime");
    if (!root) return;
    const report = () => bridge.post({ _tag: "size", height: Math.ceil(root.scrollHeight) });
    report();
    return observeResize(root, report);
  }, [bridge]);
  const admitted = new Set(
    mount.admitted.map(({ pluginId, releaseId }) => `${pluginId}@${releaseId}`),
  );
  // The client sends the section's data again whenever what it reads changes.
  const [body, setBody] = useState(mount.body);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native client sends new data for the section as its own state changes
  useEffect(() => bridge.onSectionBody(setBody), [bridge]);
  const [client] = useState(() =>
    mount.feature ? createBridgedFeatureClient(bridge, mount.feature) : unavailableFeatureClient,
  );
  return (
    <FeatureClientProvider client={client}>
      <UiViewSurface
        registry={props.registry}
        surface="settings.section"
        scope={{
          environmentId: mount.scope.environmentId,
          ...(mount.scope.projectId !== null && { projectId: mount.scope.projectId }),
        }}
        data={mount.data}
        locale={props.locale}
        allowView={(view) => admitted.has(`${view.pluginId}@${view.releaseId}`)}
        contributionsOnly={mount.contributionsOnly}
      >
        {body ? (
          <SettingsSectionBody
            body={body}
            act={(action) => bridge.request("settingsSection.act", { action })}
          />
        ) : (
          <OriginalReporter bridge={bridge} />
        )}
      </UiViewSurface>
    </FeatureClientProvider>
  );
}
