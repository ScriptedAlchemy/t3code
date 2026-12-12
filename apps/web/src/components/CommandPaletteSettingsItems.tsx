import type { PluginPageScope } from "@t3tools/plugin-api/ui";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { mFallback, useMessages } from "gt-react";
import { SettingsIcon } from "lucide-react";

import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "./CommandPalette.logic";
import {
  settingsForThisPlatform,
  SETTINGS_NAV_LABELS,
  SETTINGS_SECTION_LABELS,
} from "./settings/settingsSearch";
import { useAvailableSettingsSearchItems } from "./settings/useAvailableSettingsSearchItems";

import { usePluginPages } from "./plugins/PluginPageSurface";
import { usePaletteUiCommands } from "../federation/uiCommands";
import { getUiComposition } from "../federation/uiComposition";
import { usePluginSearch } from "./plugins/usePluginSearch";
import { pluginPageLink } from "./plugins/pluginPageNavigation";

const NO_SETTINGS_ITEMS: ReadonlyArray<CommandPaletteActionItem> = [];

/**
 * Every setting as a palette row, so settings get the palette's word starts and typo
 * tolerance. Its own hook so the compiler keeps the rows across keystrokes. Only a search
 * lists settings, so opening the palette does not translate them.
 */
export function useCommandPaletteSettingsItems(
  query: string,
  scope?: PluginPageScope,
): ReadonlyArray<CommandPaletteActionItem> {
  const messages = useMessages();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const availableSettingsSearchItems = useAvailableSettingsSearchItems();
  const pages = usePluginPages();
  const matches = usePluginSearch(query, scope);
  const { commands, runtime } = usePaletteUiCommands(scope);
  const commandItems = commands
    .filter(({ available }) => available)
    .map<CommandPaletteActionItem>(({ command }) => ({
      kind: "action",
      value: `plugin-command:${command.id}`,
      title: command.title,
      searchTerms: [command.title, ...command.searchTerms],
      icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await runtime.execute(command.id, command.instanceId);
      },
    }));
  if (!query.trim()) return commandItems.length ? commandItems : NO_SETTINGS_ITEMS;
  const settings = settingsForThisPlatform(
    availableSettingsSearchItems,
  ).map<CommandPaletteActionItem>((item) => ({
    kind: "action",
    value: `setting:${item.id}`,
    // Matches the English and the displayed language, like the settings search.
    searchTerms: [
      item.title,
      SETTINGS_SECTION_LABELS[item.to],
      SETTINGS_NAV_LABELS[item.to],
      ...(item.searchTerms ?? []),
    ].flatMap((term) => [messages(term), mFallback(term)]),
    title: messages(item.title),
    // The group is already headed "Settings"; the row names only its section.
    description: messages(SETTINGS_SECTION_LABELS[item.to]),
    ...(item.secondary ? { secondary: true } : {}),
    icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      await navigate({
        to: item.to,
        hash: item.targetId ?? item.id,
        replace: pathname === item.to,
        hashScrollIntoView: false,
      });
    },
  }));
  return [
    ...settings,
    ...commandItems,
    ...matches.flatMap<CommandPaletteActionItem>((match) => {
      const page = pages.find((entry) =>
        match.destination
          ? entry.id === match.destination.pageId && entry.pluginId === match.pluginId
          : entry.id === match.pageId,
      );
      if (!page) return [];
      return [
        {
          kind: "action",
          value: JSON.stringify(["plugin-search", match.sourceId, match.id]),
          title: match.title,
          searchTerms: [query],
          icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
          run: async () => {
            const current = getUiComposition().getSnapshot();
            if (
              current.searchSources.some(
                (source) => source.id === match.sourceId && source.instanceId === match.instanceId,
              ) &&
              current.pages.some(
                (target) => target.id === page.id && target.instanceId === page.instanceId,
              )
            ) {
              await navigate(pluginPageLink(page, scope, match.destination?.resultKey));
            }
          },
        },
      ];
    }),
    ...pages.map<CommandPaletteActionItem>((page) => ({
      kind: "action",
      value: `plugin-page:${page.id}`,
      title: page.title,
      searchTerms: [page.title, ...page.searchTerms],
      icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate(pluginPageLink(page, scope));
      },
    })),
  ];
}
