import type { PluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import type { SettingsSectionMount } from "@t3tools/client-runtime/pluginRuntime/protocol";
import { FeatureClientProvider } from "@t3tools/plugin-api/feature-client";
import { UiViewSurface } from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { unavailableFeatureClient } from "../federation/unavailableFeatureClient";
import { observeResize } from "../lib/observeResize";
import { createBridgedFeatureClient } from "./bridgedFeatureClient";

type Bridge = Pick<PluginRuntimeClient, "post" | "request" | "onSection">;

/**
 * A settings section's plugin views. The native client draws the section; a slot as tall as it
 * stands in for it, so the views place it as they would on web, and the client lays the section over
 * the slot at the offset reported here.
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
  const [reserved, setReserved] = useState(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native client measures its section and says how tall a slot to keep
  useEffect(() => bridge.onSection(setReserved), [bridge]);
  // A replacement may drop or restore the section on any render, so each render reports again.
  const report = () => {
    const root = document.getElementById("t3-plugin-runtime");
    if (!root) return;
    const height = Math.ceil(root.scrollHeight);
    const top = slot.current
      ? Math.max(
          0,
          Math.round(slot.current.getBoundingClientRect().top - root.getBoundingClientRect().top),
        )
      : null;
    const next = JSON.stringify([height, top, reserved]);
    if (next === sent.current) return;
    sent.current = next;
    bridge.post({ _tag: "size", height });
    bridge.post({ _tag: "slot", top, reserved, height });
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
        contributionsOnly={mount.contributionsOnly}
      >
        <span
          ref={slot}
          data-settings-section-slot=""
          // Inline, since the slot's room must not depend on the page's stylesheet.
          style={{ display: "block", height: reserved }}
        />
      </UiViewSurface>
    </FeatureClientProvider>
  );
}
