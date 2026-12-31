import { useAtomValue } from "@effect/atom-react";
import { admittedRuntimeReleases } from "@t3tools/client-runtime/pluginRuntime/admission";
import type { SettingsSectionSlot } from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  settingsSectionComposition,
  settingsSectionMount,
  settingsSectionViews,
} from "@t3tools/client-runtime/pluginRuntime/settingsSection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { View } from "react-native";

import { serverEnvironment } from "../../../state/server";
import { PluginRuntimeView } from "../../plugins/PluginRuntimeView";
import { useFeatureBridge } from "../../plugins/useFeatureBridge";
import { usePluginRuntimeContributions } from "../../plugins/usePluginRuntimeContributions";
import { useEnvironments } from "../../../state/environments";

/**
 * A settings section and its plugin views under web's `sectionId`, bound to the environment or
 * project the screen edits. The section lies over the slot its page keeps, so views keep their order
 * around it. Without children, its contributions show alone. Without an admitted view, nothing loads.
 */
export function SettingsSectionViews(props: {
  readonly sectionId: string;
  readonly environmentId: string | null;
  readonly projectId?: string | null;
  /** The section is a whole screen: the views follow it and nothing composes into it. */
  readonly fill?: boolean;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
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
  const hasSection = props.children !== undefined && props.children !== null;
  if (props.environmentId === null || admitted.length === 0) return props.children ?? null;
  const sectionHeight = hasSection && !props.fill ? measured : 0;
  const composition = props.fill
    ? ({ mode: "flow" } as const)
    : settingsSectionComposition(page, sectionHeight);
  return (
    // Strip, then section, reversed: in flow the section shows first; laid over its slot it is
    // the later sibling, so it draws above the page and takes its own touches.
    <View className={props.fill ? "flex-1 flex-col-reverse" : "flex-col-reverse"}>
      <PluginRuntimeView
        // A new scope, admitted release or grant is a new page.
        key={JSON.stringify([props.environmentId, projectId, admitted, bridge.context])}
        environmentId={environmentId}
        mount={settingsSectionMount({
          environmentId: props.environmentId,
          projectId,
          sectionId: props.sectionId,
          admitted,
          feature: bridge.context,
        })}
        handlers={bridge.handlers}
        label={gt`Plugins`}
        fitContent
        onSlot={setPage}
        sectionHeight={sectionHeight ?? 0}
      />
      {hasSection ? (
        <View
          className={props.fill ? "flex-1" : undefined}
          onLayout={(event) => setMeasured(Math.ceil(event.nativeEvent.layout.height))}
          style={
            composition.mode === "overlay"
              ? { position: "absolute", top: composition.sectionTop, left: 0, right: 0 }
              : composition.mode === "hidden"
                ? { display: "none" }
                : undefined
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
  const { environments } = useEnvironments();
  return environments.length === 1 ? environments[0]!.environmentId : null;
}
