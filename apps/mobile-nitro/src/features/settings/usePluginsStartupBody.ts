import { useAtomValue } from "@effect/atom-react";
import { pluginCommandProblem } from "@t3tools/client-runtime/pluginCatalog/actions";
import { pluginsStartupBody, pluginWebsite } from "@t3tools/client-runtime/pluginCatalog/startup";
import { pluginStartupQuestion } from "@t3tools/client-runtime/pluginCatalog/startupQuestion";
import type { SettingsSectionAction } from "@t3tools/client-runtime/pluginRuntime/protocol";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PluginCatalog } from "@t3tools/contracts/pluginCatalog";
import { msg } from "gt-i18n";
import { useLayoutEffect, useRef } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { alert, confirmAlert } from "../../ui/uikit.ts";
import type { SettingsSectionPageBody } from "./SettingsSectionViews.tsx";

/**
 * apps/mobile's usePluginsStartupBody: the plugins that need attention, for web's control on the
 * runtime page, with this connection's right to start plugins and their state read again per ask.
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
  // An action that arrives later checks the catalog shown then.
  const latestCatalog = useRef(catalog);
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
        alert(m(msg("Could not start the plugin.")), pluginCommandProblem(result, m) ?? "");
        return false;
      }
      case "openPluginWebsite": {
        const website = pluginWebsite(
          latestCatalog.current?.plugins.find((entry) => entry.pluginId === action.pluginId)
            ?.homepage,
        );
        if (website === null) return false;
        openUrl(website);
        return true;
      }
      default:
        return false;
    }
  };
  const confirm = async (action: SettingsSectionAction) => {
    const entry = latestCatalog.current?.plugins.find((plugin) =>
      "pluginId" in action ? plugin.pluginId === action.pluginId : false,
    );
    const question = pluginStartupQuestion(
      action,
      entry?.title ?? ("pluginId" in action ? action.pluginId : ""),
      pluginWebsite(entry?.homepage),
    );
    if (question === null) return false;
    return confirmAlert({
      title: m(question.title),
      message: question.url ?? (question.message === null ? "" : m(question.message)),
      confirmTitle: m(question.confirm),
    });
  };
  return {
    data: pluginsStartupBody({ featurePlugins, catalog, canRetry, pluginId }),
    readNow,
    perform,
    confirm,
  };
}
