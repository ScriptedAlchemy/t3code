import type { PluginCatalogEntry, PluginSettings } from "@t3tools/contracts/pluginCatalog";
import type { ServerConfig } from "@t3tools/contracts/server";

import {
  isProviderPreparationLocked,
  providerPreparationPresetChoices,
} from "../providerPlugins.ts";
import { pluginAccountsState } from "./accountsRules.ts";

export { pluginRuns } from "./accountsRules.ts";

/**
 * A provider plugin's accounts section as a native client sends it for web's control: each account
 * the server lets the plugin prepare and no administrator locks, judged by this environment's
 * config. Connecting itself is done natively, on the account's Providers page.
 */
export function pluginAccountsBody(input: {
  readonly plugin: PluginCatalogEntry;
  readonly config: ServerConfig | null | undefined;
  /** Whether this connection may change the plugin's options, which reading them needs too. */
  readonly canChange: boolean;
  /** The plugin's options, when read; its list options decide whether setup is finished. */
  readonly settings: PluginSettings | null;
  readonly restartRequired: boolean;
}) {
  const { plugin, config } = input;
  const locked = config?.managedPolicy?.lockedSettings ?? [];
  return pluginAccountsState({
    plugin,
    addsProvider:
      config?.providerPlugins?.some(
        (entry) => entry.pluginId === plugin.pluginId && entry.driverKinds.length > 0,
      ) === true,
    candidates: (config?.providers ?? []).map((provider) => {
      const instance = config?.settings.providerInstances[provider.instanceId] ?? {
        driver: provider.driver,
      };
      return {
        instanceId: provider.instanceId,
        name: provider.displayName ?? provider.instanceId,
        prepares: providerPreparationPresetChoices(config?.providerPlugins, instance).some(
          ({ value }) => value.startsWith(`${plugin.pluginId}#`),
        ),
        locked:
          locked.includes("providerInstances") ||
          locked.includes(`providerInstances.${provider.instanceId}`) ||
          isProviderPreparationLocked(config?.managedPolicy, instance.driver),
      };
    }),
    canChange: input.canChange,
    settings: input.settings,
    restartRequired: input.restartRequired,
  });
}
