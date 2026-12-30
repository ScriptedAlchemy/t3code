import { pluginWithModelRoles } from "@t3tools/client-runtime/pluginCatalog/modelRoles";
import { msg } from "gt-react";

import { useEnvironments, usePrimaryEnvironment } from "../../state/environments";
import { useSettingsPages } from "../plugins/pluginPageSettings";
import { usePluginSearchEntries } from "./pluginCatalog";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import type { SettingsSearchItem } from "./settingsSearch";
import { useAvailableSettingsSearchItems } from "./useAvailableSettingsSearchItems";

/** Search the same machine for installed pages and catalog listings, even outside Settings. */
export function useSettingsSearchItems(searching: boolean, machine?: string) {
  const primary = usePrimaryEnvironment();
  const { environments } = useEnvironments();
  const scope = useOptionalSettingsScope();
  const environment =
    machine !== undefined
      ? (environments.find(({ environmentId }) => environmentId === machine) ?? null)
      : scope
        ? scope.environment
        : primary;
  const pages = useSettingsPages(environment);
  const catalogId =
    searching &&
    environment?.connection.phase === "connected" &&
    environment.serverConfig?.environment.capabilities.pluginCatalog === true
      ? environment.environmentId
      : null;
  const entries = usePluginSearchEntries(catalogId);
  const settingsPages =
    catalogId === null
      ? pages
      : pages.filter((page) =>
          entries.some((entry) => entry.installed && entry.pluginId === page.pluginId),
        );
  const items = useAvailableSettingsSearchItems(settingsPages.length > 0, machine);
  if (!environment || entries.length === 0) return { items, settingsPages, environment };
  const results = [
    ...items,
    ...entries.map(({ pluginId, title, terms, installed }): SettingsSearchItem => ({
      id: `plugin-${pluginId}`,
      title,
      to: "/settings/plugins",
      targetId: "plugin-summary",
      pluginId,
      machine: environment.environmentId,
      searchTerms: terms,
      ...(!installed && { secondary: true }),
    })),
    ...entries.flatMap(({ pluginId, title, installed }): SettingsSearchItem[] => {
      const roles = installed
        ? pluginWithModelRoles(environment.serverConfig, pluginId)?.modelRoles
        : undefined;
      return roles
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
  return { items: results, settingsPages, environment };
}
