import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  StackActions,
  type StaticScreenProps,
  useIsFocused,
  useNavigation,
} from "@react-navigation/native";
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
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useContext } from "react";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { PluginRuntimeView } from "../plugins/PluginRuntimeView";
import { PLUGIN_RUNTIME_ROUTES } from "../plugins/runtimeRoutes";
import { useFeatureBridge } from "../plugins/useFeatureBridge";
import { usePluginRuntimeSelection } from "../plugins/usePluginRuntimeContributions";

export type SettingsPluginPageParams = {
  readonly environmentId: string;
  readonly pluginId: string;
  /** `<pluginId>/<localId>` of the settings page. */
  readonly contributionId: string;
  readonly title: string;
  /** Null for the environment's own settings. */
  readonly projectId: string | null;
};

/** A plugin's own settings page, as desktop draws it, with values this client resolves and saves. */
export function SettingsPluginPageRouteScreen({
  route,
}: StaticScreenProps<SettingsPluginPageParams>) {
  const { params } = route;
  const navigation = useNavigation();
  const focused = useIsFocused();
  const registry = useContext(RegistryContext);
  const environmentId = EnvironmentId.make(params.environmentId);
  const projectId = params.projectId === null ? null : ProjectId.make(params.projectId);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const saved = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const writable = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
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
    environmentId: params.environmentId,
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
      permitted: () => registry.get(serverEnvironment.updateSettings.permissionAtom(environmentId)),
      persist: async (patch, signal) => {
        const result = await update({ environmentId, input: { patch } }, { signal });
        return result._tag === "Success" ? result.value.extensionSettings : null;
      },
      open: (pageId) => {
        const sibling = settingsPageSibling(contributions, mount, pageId);
        const id = sibling && navigationPageId(sibling.id);
        if (!sibling || !id || !focused) return false;
        // Pushed over this page, so Back returns to it as on desktop.
        navigation.dispatch(
          sibling.surface === "settings.page"
            ? StackActions.push(PLUGIN_RUNTIME_ROUTES["settings.page"], {
                ...params,
                contributionId: sibling.id,
                title: sibling.title,
              })
            : StackActions.push(
                PLUGIN_RUNTIME_ROUTES["navigation.page"],
                navigationPageRouteParams({
                  ...id,
                  scope: { environmentId, ...(projectId !== null && { projectId }) },
                }),
              ),
        );
        return true;
      },
    }),
  };

  return (
    <View className="flex-1 bg-screen">
      <AppBar title={params.title} onBack={() => navigation.goBack()} />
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
