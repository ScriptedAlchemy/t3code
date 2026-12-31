import { useAtomValue } from "@effect/atom-react";
import { pluginCommandProblem } from "@t3tools/client-runtime/pluginCatalog/actions";
import { pluginsStartupBody, pluginWebsite } from "@t3tools/client-runtime/pluginCatalog/startup";
import { pluginStartupQuestion } from "@t3tools/client-runtime/pluginCatalog/startupQuestion";
import type { SettingsSectionAction } from "@t3tools/client-runtime/pluginRuntime/protocol";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PluginCatalog } from "@t3tools/contracts/pluginCatalog";
import { msg, useMessages } from "gt-react-native";
import { useLayoutEffect, useRef } from "react";
import { Alert, Linking } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import type { SettingsSectionPageBody } from "./components/SettingsSectionViews";

/**
 * The plugins on an environment that need attention, for web's control on the runtime page. What
 * it may do is read again when the page asks: this connection's right to start plugins and each
 * plugin's state as the server reports them then.
 */
export function usePluginsStartupBody(
  environmentId: EnvironmentId,
  catalog: PluginCatalog | null | undefined,
  pluginId?: string,
): SettingsSectionPageBody | null {
  const m = useMessages();
  const command = serverEnvironment.manageFeatureCompanions;
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const featurePlugins = useAtomValue(configAtom, (config) => config?.featurePlugins);
  const canRetry = useAtomValue(command.permissionAtom(environmentId));
  const latestCatalog = useRef(catalog);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an action that arrives later checks the catalog shown then
  useLayoutEffect(() => {
    latestCatalog.current = catalog;
  });
  if (!catalog) return null;
  const readNow = () => {
    const shown = latestCatalog.current;
    return shown
      ? pluginsStartupBody({
          featurePlugins: appAtomRegistry.get(configAtom)?.featurePlugins,
          catalog: shown,
          canRetry: appAtomRegistry.get(command.permissionAtom(environmentId)),
          pluginId,
        })
      : null;
  };
  const perform = async (action: SettingsSectionAction) => {
    switch (action._tag) {
      case "retryPlugin": {
        const result = await runAtomCommand(appAtomRegistry, command, {
          environmentId,
          input: { action: "retry", pluginId: action.pluginId },
        });
        if (result._tag === "Success") return true;
        Alert.alert(m(msg("Could not start the plugin.")), pluginCommandProblem(result, m) ?? "");
        return false;
      }
      case "openPluginWebsite": {
        const website = pluginWebsite(
          latestCatalog.current?.plugins.find((entry) => entry.pluginId === action.pluginId)
            ?.homepage,
        );
        if (website === null) return false;
        await Linking.openURL(website);
        return true;
      }
      default:
        return false;
    }
  };
  const confirm = (action: SettingsSectionAction) => {
    const entry = latestCatalog.current?.plugins.find((plugin) =>
      "pluginId" in action ? plugin.pluginId === action.pluginId : false,
    );
    const question = pluginStartupQuestion(
      action,
      entry?.title ?? ("pluginId" in action ? action.pluginId : ""),
      pluginWebsite(entry?.homepage),
    );
    if (question === null) return Promise.resolve(false);
    return new Promise<boolean>((resolve) =>
      Alert.alert(
        m(question.title),
        question.url ?? (question.message === null ? "" : m(question.message)),
        [
          { text: m(msg("Cancel")), style: "cancel", onPress: () => resolve(false) },
          { text: m(question.confirm), onPress: () => resolve(true) },
        ],
        { cancelable: true, onDismiss: () => resolve(false) },
      ),
    );
  };
  return {
    data: pluginsStartupBody({ featurePlugins, catalog, canRetry, pluginId }),
    readNow,
    perform,
    confirm,
  };
}
