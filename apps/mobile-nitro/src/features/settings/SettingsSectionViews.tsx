import { useAtomValue } from "@effect/atom-react";
import { admittedRuntimeReleases } from "@t3tools/client-runtime/pluginRuntime/admission";
import type { SettingsSectionSlot } from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  settingsSectionComposition,
  settingsSectionMount,
  settingsSectionViews,
} from "@t3tools/client-runtime/pluginRuntime/settingsSection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { View, type ViewRef } from "nitro-ui-renderer";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { serverEnvironment } from "../../state/server.ts";
import { PluginRuntimeView } from "../plugins/PluginRuntimeView.tsx";
import { useFeatureBridge } from "../plugins/useFeatureBridge.ts";
import { usePluginRuntimeContributions } from "../plugins/usePluginRuntimeContributions.ts";
import { environmentPresentations } from "../../state/environments.ts";

/**
 * apps/mobile's SettingsSectionViews: a settings section and its plugin views by web's section id,
 * the section laid over the slot its page keeps for it. Without children, its contributions alone.
 */
export function SettingsSectionViews(props: {
  readonly sectionId: string;
  readonly environmentId: string | null;
  readonly projectId?: string | null;
  /** The section is a whole screen: the views follow it and nothing composes into it. */
  readonly fill?: boolean;
  readonly children?: ReactNode;
}) {
  const m = useMessages();
  const projectId = props.projectId ?? null;
  const environmentId = EnvironmentId.make(props.environmentId ?? "");
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const views = settingsSectionViews(usePluginRuntimeContributions(environmentId, "view"));
  const admitted = admittedRuntimeReleases(config, environmentId).filter(({ pluginId }) =>
    views.some((view) => view.pluginId === pluginId),
  );
  const bridge = useFeatureBridge(
    props.environmentId === null
      ? null
      : { environmentId: props.environmentId, projectId, threadId: null },
    admitted,
  );
  const [page, setPage] = useState<SettingsSectionSlot | null>(null);
  const [measured, setMeasured] = useState<number | null>(null);
  const section = useRef<ViewRef | null>(null);
  const hasSection = props.children !== undefined && props.children !== null;
  const active = props.environmentId !== null && admitted.length > 0;
  // Nitro reports no layout events: read the section's frame once each render has laid out.
  useEffect(() => {
    if (!active || !hasSection || props.fill) return;
    const frame = requestAnimationFrame(() => {
      const height = section.current?.getFrame().height;
      if (height !== undefined) setMeasured(Math.ceil(height));
    });
    return () => cancelAnimationFrame(frame);
  });
  if (!active) return props.children ?? null;
  const sectionHeight = hasSection && !props.fill ? measured : 0;
  const composition = props.fill
    ? ({ mode: "flow" } as const)
    : settingsSectionComposition(page, sectionHeight);
  return (
    // Strip, then section, reversed: in flow the section shows first; laid over its slot it is
    // the later sibling, so it draws above the page and takes its own touches.
    <View layout={{ flexDirection: "column-reverse", ...(props.fill ? { flex: 1 } : {}) }}>
      <PluginRuntimeView
        // A new scope, admitted release or grant is a new page.
        key={JSON.stringify([props.environmentId, projectId, admitted, bridge.context])}
        environmentId={environmentId}
        mount={settingsSectionMount({
          environmentId: props.environmentId!,
          projectId,
          sectionId: props.sectionId,
          admitted,
          feature: bridge.context,
        })}
        handlers={bridge.handlers}
        label={m(msg("Plugins"))}
        fitContent
        onSlot={setPage}
        sectionHeight={sectionHeight ?? 0}
      />
      {/* Nitro layout has no display: a section a replacement leaves out is not mounted, and its
          last measured height stands. */}
      {hasSection && composition.mode !== "hidden" ? (
        <View
          ref={section}
          layout={
            composition.mode === "overlay"
              ? { position: "absolute", top: composition.sectionTop, left: 0, right: 0 }
              : props.fill
                ? { flex: 1 }
                : {}
          }
        >
          {props.children}
        </View>
      ) : null}
    </View>
  );
}

/** The one environment there is, which binds a page without its own environment as web's target. */
export function useSoleSettingsEnvironmentId(): string | null {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  return presentations.size === 1 ? [...presentations.keys()][0]! : null;
}
