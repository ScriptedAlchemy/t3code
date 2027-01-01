import { useAtomValue } from "@effect/atom-react";
import { pluginHostSurface } from "@t3tools/client-runtime/pluginCatalog/screens";
import {
  navigationPageId,
  navigationPageRouteParams,
} from "@t3tools/client-runtime/pluginRuntime/navigationPage";
import {
  settingsPageAdmitted,
  settingsPageHandlers,
  settingsPageMount,
  settingsPageRefresh,
  settingsPageSibling,
} from "@t3tools/client-runtime/pluginRuntime/settingsPage";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import type { DetailRoutes, SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { PluginRuntimeView } from "../plugins/PluginRuntimeView.tsx";
import { PLUGIN_RUNTIME_ROUTES } from "../plugins/runtimeRoutes.ts";
import { useFeatureBridge } from "../plugins/useFeatureBridge.ts";
import { usePluginRuntimeSelection } from "../plugins/usePluginRuntimeContributions.ts";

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
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { params } = props;
  const { environmentId, projectId } = params;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const saved = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const writable = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const { contributions } = usePluginRuntimeSelection(environmentId);
  // The server lists a page's fields only when it declares some.
  const fields =
    pluginHostSurface(config, params.pluginId).settingsPages.find(
      (page) => page.id === params.contributionId,
    )?.fields ?? [];
  // Reads reach only this page's own release, in its environment or project.
  const bridge = useFeatureBridge(
    { environmentId, projectId, threadId: null },
    settingsPageAdmitted(contributions, params.contributionId),
  );
  const feature = bridge.context;

  const mount = settingsPageMount({
    contributionId: params.contributionId,
    environmentId,
    projectId,
    fields,
    saved: saved?.extensionSettings ?? {},
    writable,
    feature,
  });
  const handlers = {
    ...bridge.handlers,
    ...settingsPageHandlers({
      mount,
      isShown: () => navigation.isFocused(),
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
      open: (pageId) => {
        const sibling = settingsPageSibling(contributions, mount, pageId);
        const id = sibling && navigationPageId(sibling.id);
        if (!sibling || !id) return false;
        // Pushed over this page, so Back returns to it as on desktop.
        if (sibling.surface === "settings.page")
          navigation.push(PLUGIN_RUNTIME_ROUTES["settings.page"], {
            ...params,
            contributionId: sibling.id,
            title: sibling.title,
          });
        else
          navigation.push(
            PLUGIN_RUNTIME_ROUTES["navigation.page"],
            navigationPageRouteParams({
              ...id,
              scope: { environmentId, ...(projectId !== null && { projectId }) },
            }),
          );
        return true;
      },
    }),
  };

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar itemStyle="standard" title={{ text: params.title }} />
      {saved ? (
        <PluginRuntimeView
          // A new declaration, grant or release needs a new page; saves from anywhere reach this one.
          key={JSON.stringify([params.contributionId, projectId, writable, fields, feature])}
          environmentId={environmentId}
          mount={mount}
          handlers={handlers}
          label={params.title}
          settingsValues={settingsPageRefresh(mount, saved.extensionSettings)}
        />
      ) : null}
    </View>
  );
}
