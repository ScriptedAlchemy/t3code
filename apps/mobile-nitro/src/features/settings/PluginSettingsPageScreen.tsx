import { useAtomValue } from "@effect/atom-react";
import { pluginHostSurface } from "@t3tools/client-runtime/pluginCatalog/screens";
import {
  settingsPageHandlers,
  settingsPageMount,
} from "@t3tools/client-runtime/pluginRuntime/settingsPage";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { PluginRuntimeView } from "../plugins/PluginRuntimeView.tsx";

/** apps/mobile's SettingsPluginPage: a plugin's own settings page, with values saved here. */
export function PluginSettingsPageScreen() {
  return (
    <PluginSettingsPageView params={useRoute().params as SettingsRoutes["PluginSettingsPage"]} />
  );
}

/** A settings page, also where a native page paired with one opens (`PluginPageScreen`). */
export function PluginSettingsPageView(props: {
  readonly params: SettingsRoutes["PluginSettingsPage"];
}) {
  const theme = useTheme();
  const { params } = props;
  const { environmentId, projectId } = params;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const saved = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const writable = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  // The server lists a page's fields only when it declares some.
  const fields =
    pluginHostSurface(config, params.pluginId).settingsPages.find(
      (page) => page.id === params.contributionId,
    )?.fields ?? [];

  const mount = settingsPageMount({
    contributionId: params.contributionId,
    environmentId,
    projectId,
    fields,
    saved: saved?.extensionSettings ?? {},
    writable,
  });
  const handlers = settingsPageHandlers({
    contributionId: params.contributionId,
    projectId,
    fields,
    permitted: () =>
      appAtomRegistry.get(serverEnvironment.updateSettings.permissionAtom(environmentId)),
    persist: async (patch, signal) => {
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        { environmentId, input: { patch } },
        { reportFailure: false, signal },
      );
      return result._tag === "Success" ? result.value.extensionSettings : null;
    },
  });

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar itemStyle="standard" title={{ text: params.title }} />
      {saved ? (
        <PluginRuntimeView
          // Saved values reach the open page through its own writes; a new declaration or grant
          // needs a new page.
          key={JSON.stringify([params.contributionId, projectId, writable, fields])}
          environmentId={environmentId}
          mount={mount}
          handlers={handlers}
          label={params.title}
        />
      ) : null}
    </View>
  );
}
