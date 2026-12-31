import type { PluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import type { SettingsSectionMount } from "@t3tools/client-runtime/pluginRuntime/protocol";
import { settingsSectionSlot } from "@t3tools/client-runtime/pluginRuntime/settingsSection";
import { FeatureClientProvider } from "@t3tools/plugin-api/feature-client";
import { UiViewSurface } from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { unavailableFeatureClient } from "../federation/unavailableFeatureClient";
import { observeResize } from "../lib/observeResize";
import { createBridgedFeatureClient } from "./bridgedFeatureClient";

type Bridge = Pick<PluginRuntimeClient, "post" | "request">;

/**
 * A settings section's plugin views. The native client draws the section; a slot stands in for it,
 * so its decorators and replacement place it as they would on web, and the client learns where.
 */
export function SettingsSectionRuntime(props: {
  readonly bridge: Bridge;
  readonly mount: SettingsSectionMount;
  readonly registry: ComposerUiRegistry;
  readonly locale: string;
}) {
  const { bridge, mount } = props;
  const slot = useRef<HTMLSpanElement | null>(null);
  const sent = useRef("");
  // A replacement may drop or restore the section on any render, so each render reports again.
  const report = () => {
    const root = document.getElementById("t3-plugin-runtime");
    if (!root) return;
    const height = Math.ceil(root.scrollHeight);
    const top = slot.current
      ? slot.current.getBoundingClientRect().top - root.getBoundingClientRect().top
      : null;
    const position = settingsSectionSlot(top, height);
    const next = `${height}:${position}`;
    if (next === sent.current) return;
    sent.current = next;
    bridge.post({ _tag: "size", height });
    bridge.post({ _tag: "slot", slot: position });
  };
  const reportResize = useEffectEvent(report);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the native client where the views put its section after every render
  useEffect(report);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native client sizes the page to its content
  useEffect(() => {
    const root = document.getElementById("t3-plugin-runtime");
    return root ? observeResize(root, () => reportResize()) : undefined;
  }, []);
  const admitted = new Set(
    mount.admitted.map(({ pluginId, releaseId }) => `${pluginId}@${releaseId}`),
  );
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
      >
        <span ref={slot} data-settings-section-slot="" className="block h-0" />
      </UiViewSurface>
    </FeatureClientProvider>
  );
}
