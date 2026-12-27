import { msg } from "gt-react";

import { useEnvironments, usePrimaryEnvironment } from "../../state/environments";
import { usePluginSearchEntries } from "./pluginCatalog";
import { PEEKABOO_PLUGIN_ID } from "@t3tools/client-runtime/pluginCatalog";
import { pluginWithModelRoles } from "./PluginModelRoles.logic";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import type { SettingsSearchItem } from "./settingsSearch";
import { useToolsSettingsEnvironments } from "./useAvailableSettingsSearchItems";

/**
 * `items` and, while a search is open, the plugins the machine has or can install, found by name
 * or by the options they declare. Those not installed come last. A plugin that `items` already
 * opens is not listed twice.
 */
export function useWithPluginSearchItems(
  items: ReadonlyArray<SettingsSearchItem>,
  searching: boolean,
  /** The machine the caller is about. Defaults to the one Settings shows. */
  machine?: string,
): ReadonlyArray<SettingsSearchItem> {
  const primary = usePrimaryEnvironment();
  const { environments } = useEnvironments();
  const scope = useOptionalSettingsScope();
  const environment =
    machine !== undefined
      ? environments.find(({ environmentId }) => environmentId === machine)
      : scope
        ? scope.environment
        : primary;
  const entries = usePluginSearchEntries(
    searching &&
      environment?.connection.phase === "connected" &&
      environment.serverConfig?.environment.capabilities.pluginCatalog === true
      ? environment.environmentId
      : null,
  );
  const peekabooMachines = useToolsSettingsEnvironments().get("peekaboo-access") ?? [];
  if (!searching) return items;
  const peekabooMachine =
    peekabooMachines.find((id) => id === environment?.environmentId) ?? peekabooMachines[0];
  const listed = new Set(items.map((item) => item.pluginId));
  return [
    // Only a Mac has Peekaboo's access, so its result can't open on whichever machine is shown.
    ...items.map((item) =>
      item.pluginId === PEEKABOO_PLUGIN_ID && peekabooMachine
        ? { ...item, machine: peekabooMachine }
        : item,
    ),
    ...entries.flatMap(({ pluginId, title, terms, installed }): SettingsSearchItem[] =>
      listed.has(pluginId)
        ? []
        : [
            {
              id: `plugin-${pluginId}`,
              title,
              to: "/settings/plugins",
              targetId: "plugin-summary",
              pluginId,
              ...(environment && { machine: environment.environmentId }),
              searchTerms: terms,
              ...(!installed && { secondary: true }),
            },
          ],
    ),
    ...entries.flatMap(({ pluginId, title, installed }): SettingsSearchItem[] => {
      const roles = installed
        ? pluginWithModelRoles(environment?.serverConfig ?? null, pluginId)?.modelRoles
        : undefined;
      return roles && environment
        ? [
            {
              id: `plugin-model-roles-${pluginId}`,
              title: msg`${{ plugin: title }} models`,
              to: "/settings/plugins",
              targetId: "plugin-model-roles",
              pluginId,
              machine: environment.environmentId,
              searchTerms: [
                msg("choose model provider reasoning effort level role agents rules"),
                ...roles.map((role) => role.title),
              ],
            },
          ]
        : [];
    }),
  ];
}
