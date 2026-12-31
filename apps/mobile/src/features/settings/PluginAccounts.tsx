import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { pluginAccountsBody, pluginRuns } from "@t3tools/client-runtime/pluginCatalog/accounts";
import type { SettingsSectionAction } from "@t3tools/client-runtime/pluginRuntime/protocol";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PluginCatalogEntry, PluginSettings } from "@t3tools/contracts/pluginCatalog";
import { useLayoutEffect, useRef } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { SettingsSectionViews } from "./components/SettingsSectionViews";
import { pushSettingsPage } from "./settings-navigation";

interface Props {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginCatalogEntry;
  readonly restartRequired: boolean;
}

/**
 * A provider plugin's accounts, drawn by the runtime page with web's control. Each account opens in
 * Providers, whose native controls connect it; reading the plugin's options needs the same grant
 * as changing them, so a connection without it reads none.
 */
export function PluginAccounts(props: Props) {
  const canChange = useAtomValue(
    serverEnvironment.changePluginSettings.permissionAtom(props.environmentId),
  );
  return canChange && props.plugin.hasSettings && pluginRuns(props.plugin) ? (
    <WithOptions {...props} />
  ) : (
    <Accounts {...props} settings={null} />
  );
}

function WithOptions(props: Props) {
  const query = useEnvironmentQuery(
    serverEnvironment.pluginSettings({
      environmentId: props.environmentId,
      input: { pluginId: props.plugin.pluginId },
    }),
  );
  return <Accounts {...props} settings={query.data ?? null} />;
}

function Accounts(props: Props & { readonly settings: PluginSettings | null }) {
  const { environmentId } = props;
  const navigation = useNavigation();
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const permission = serverEnvironment.changePluginSettings.permissionAtom(environmentId);
  const config = useAtomValue(configAtom);
  const canChange = useAtomValue(permission);
  // An action that arrives later checks the plugin and options shown then.
  const shown = useRef(props);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an action that arrives later checks the plugin shown then
  useLayoutEffect(() => {
    shown.current = props;
  });
  const readNow = () =>
    pluginAccountsBody({
      plugin: shown.current.plugin,
      config: appAtomRegistry.get(configAtom),
      canChange: appAtomRegistry.get(permission),
      settings: shown.current.settings,
      restartRequired: shown.current.restartRequired,
    });
  const perform = async (action: SettingsSectionAction) => {
    if (action._tag === "openProviders") {
      pushSettingsPage(navigation, "SettingsProviderAccounts");
      return true;
    }
    if (action._tag !== "openAccount") return false;
    // The account as this client lists it, never an id taken from the page as is.
    const provider = appAtomRegistry
      .get(configAtom)
      ?.providers.find((entry) => entry.instanceId === action.instanceId);
    if (provider === undefined) return false;
    pushSettingsPage(navigation, "SettingsProvider", {
      environmentId,
      instanceId: provider.instanceId,
    });
    return true;
  };
  return (
    <SettingsSectionViews
      sectionId="plugin-accounts"
      environmentId={environmentId}
      body={{
        data: pluginAccountsBody({
          plugin: props.plugin,
          config,
          canChange,
          settings: props.settings,
          restartRequired: props.restartRequired,
        }),
        readNow,
        perform,
      }}
    />
  );
}
