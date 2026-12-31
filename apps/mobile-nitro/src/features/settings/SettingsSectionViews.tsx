import { useAtomValue } from "@effect/atom-react";
import { admittedRuntimeReleases } from "@t3tools/client-runtime/pluginRuntime/admission";
import type { SettingsSectionSlot } from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  settingsSectionLayout,
  settingsSectionMount,
  settingsSectionViews,
} from "@t3tools/client-runtime/pluginRuntime/settingsSection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { View } from "nitro-ui-renderer";
import { useState, type ReactNode } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { serverEnvironment } from "../../state/server.ts";
import { PluginRuntimeView } from "../plugins/PluginRuntimeView.tsx";
import { useFeatureBridge } from "../plugins/useFeatureBridge.ts";
import { usePluginRuntimeContributions } from "../plugins/usePluginRuntimeContributions.ts";

/** apps/mobile's SettingsSectionViews: a settings section and its plugin views, by web's section id. */
export function SettingsSectionViews(props: {
  readonly sectionId: string;
  readonly environmentId: string | null;
  readonly projectId?: string | null;
  /** The section is a whole screen, so the views' strip takes only what it needs beside it. */
  readonly fill?: boolean;
  readonly children: ReactNode;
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
  const [slot, setSlot] = useState<SettingsSectionSlot | null>(null);
  if (props.environmentId === null || admitted.length === 0) return props.children;
  const layout = settingsSectionLayout(slot);
  return (
    // The page keeps its place in the tree whichever side of the section it shows on.
    <View
      layout={{
        flexDirection: layout.stripFirst ? "column" : "column-reverse",
        ...(props.fill ? { flex: 1 } : {}),
      }}
    >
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
        label={m(msg("Plugins"))}
        fitContent
        onSlot={setSlot}
      />
      {layout.showSection ? (
        props.fill ? (
          <View layout={{ flex: 1 }}>{props.children}</View>
        ) : (
          props.children
        )
      ) : null}
    </View>
  );
}
