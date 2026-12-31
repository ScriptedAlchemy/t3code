import { useAtomValue } from "@effect/atom-react";
import { pluginAccountsBody, pluginRuns } from "@t3tools/client-runtime/pluginCatalog/accounts";
import type { SettingsSectionAction } from "@t3tools/client-runtime/pluginRuntime/protocol";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PluginCatalogEntry, PluginSettings } from "@t3tools/contracts/pluginCatalog";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { useLayoutEffect, useRef } from "react";

import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { SettingsSectionViews } from "./SettingsSectionViews.tsx";

interface Props {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginCatalogEntry;
  readonly restartRequired: boolean;
}

/**
 * apps/mobile's PluginAccounts: a provider plugin's accounts, drawn by the runtime page with web's
 * control, each opening in Providers, whose native controls connect it.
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
  const result = useAtomValue(
    serverEnvironment.pluginSettings({
      environmentId: props.environmentId,
      input: { pluginId: props.plugin.pluginId },
    }),
  );
  return <Accounts {...props} settings={AsyncResult.getOrElse(result, () => null)} />;
}

function Accounts(props: Props & { readonly settings: PluginSettings | null }) {
  const { environmentId } = props;
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const permission = serverEnvironment.changePluginSettings.permissionAtom(environmentId);
  const config = useAtomValue(configAtom);
  const canChange = useAtomValue(permission);
  // An action that arrives later checks the plugin and options shown then.
  const shown = useRef(props);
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
      navigation.push("Providers");
      return true;
    }
    if (action._tag !== "openAccount") return false;
    // The account as this client lists it, never an id taken from the page as is.
    const provider = appAtomRegistry
      .get(configAtom)
      ?.providers.find((entry) => entry.instanceId === action.instanceId);
    if (provider === undefined) return false;
    navigation.push("Provider", { environmentId, instanceId: provider.instanceId });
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
