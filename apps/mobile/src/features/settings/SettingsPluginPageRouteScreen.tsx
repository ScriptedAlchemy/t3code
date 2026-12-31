import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { pluginHostSurface } from "@t3tools/client-runtime/pluginCatalog/screens";
import {
  settingsPageHandlers,
  settingsPageMount,
} from "@t3tools/client-runtime/pluginRuntime/settingsPage";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useContext } from "react";
import { View } from "react-native";

import { AppBar } from "../../components/ui/AppBar";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { PluginRuntimeView } from "../plugins/PluginRuntimeView";

export type SettingsPluginPageParams = {
  readonly environmentId: string;
  readonly pluginId: string;
  /** `<pluginId>/<localId>` of the settings page. */
  readonly contributionId: string;
  readonly title: string;
  /** Null for the environment's own settings. */
  readonly projectId: string | null;
};

/** A plugin's own settings page, as web draws it, with values this client resolves and saves. */
export function SettingsPluginPageRouteScreen({
  route,
}: StaticScreenProps<SettingsPluginPageParams>) {
  const { params } = route;
  const navigation = useNavigation();
  const registry = useContext(RegistryContext);
  const environmentId = EnvironmentId.make(params.environmentId);
  const projectId = params.projectId === null ? null : ProjectId.make(params.projectId);
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const saved = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const writable = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  // The server lists a page's fields only when it declares some.
  const fields =
    pluginHostSurface(config, params.pluginId).settingsPages.find(
      (page) => page.id === params.contributionId,
    )?.fields ?? [];

  const mount = settingsPageMount({
    contributionId: params.contributionId,
    environmentId: params.environmentId,
    projectId,
    fields,
    saved: saved?.extensionSettings ?? {},
    writable,
  });
  const handlers = settingsPageHandlers({
    contributionId: params.contributionId,
    projectId,
    fields,
    permitted: () => registry.get(serverEnvironment.updateSettings.permissionAtom(environmentId)),
    persist: async (patch, signal) => {
      const result = await update({ environmentId, input: { patch } }, { signal });
      return result._tag === "Success" ? result.value.extensionSettings : null;
    },
  });

  return (
    <View className="flex-1 bg-screen">
      <AppBar title={params.title} onBack={() => navigation.goBack()} />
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
