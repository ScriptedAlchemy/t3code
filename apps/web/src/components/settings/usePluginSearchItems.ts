import { usePrimaryEnvironment } from "../../state/environments";
import { usePluginSearchEntries } from "./pluginCatalog";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import type { SettingsSearchItem } from "./settingsSearch";

/**
 * `items` and, while a search is open, the installed plugins, found by name or by the options they
 * declare. A plugin that `items` already opens is not listed twice.
 */
export function useWithPluginSearchItems(
  items: ReadonlyArray<SettingsSearchItem>,
  searching: boolean,
): ReadonlyArray<SettingsSearchItem> {
  const primary = usePrimaryEnvironment();
  const environment = useOptionalSettingsScope()?.environment ?? primary;
  const entries = usePluginSearchEntries(
    searching && environment?.serverConfig?.environment.capabilities.pluginCatalog === true
      ? environment.environmentId
      : null,
  );
  if (entries.length === 0) return items;
  const listed = new Set(items.map((item) => item.pluginId));
  return [
    ...items,
    ...entries.flatMap(({ pluginId, title, terms }): SettingsSearchItem[] =>
      listed.has(pluginId)
        ? []
        : [
            {
              id: `plugin-${pluginId}`,
              title,
              to: "/settings/plugins",
              targetId: "plugin-summary",
              pluginId,
              searchTerms: terms,
            },
          ],
    ),
  ];
}
