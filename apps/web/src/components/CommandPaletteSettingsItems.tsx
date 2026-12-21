import { useLocation, useNavigate } from "@tanstack/react-router";
import type { PluginPageScope } from "@t3tools/plugin-api/ui";
import { mSource, useGT, useMessages } from "gt-react";
import { PuzzleIcon, SettingsIcon } from "lucide-react";

import { getUiComposition, useUiComposition } from "../federation/uiComposition";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "./CommandPalette.logic";
import {
  settingsForThisPlatform,
  SETTINGS_NAV_LABELS,
  SETTINGS_SECTION_LABELS,
} from "./settings/settingsSearch";
import { useAvailableSettingsSearchItems } from "./settings/useAvailableSettingsSearchItems";
import { readPluginSettingsWorld } from "./plugins/openSiblingPage";
import {
  pluginSettingsPageLink,
  pluginSettingsSearch,
  useSettingsPages,
} from "./plugins/pluginPageSettings";

const NO_SETTINGS_ITEMS: ReadonlyArray<CommandPaletteActionItem> = [];

/**
 * Every setting as a palette row, so settings get the palette's word starts and typo
 * tolerance. Its own hook so the compiler keeps the rows across keystrokes. Only a search
 * lists settings, so opening the palette does not translate them.
 */
export function useCommandPaletteSettingsItems(
  searching: boolean,
  /** The palette's validated page scope; a plugin's Settings page opens on it. */
  scope?: PluginPageScope,
): ReadonlyArray<CommandPaletteActionItem> {
  const messages = useMessages();
  const navigate = useNavigate();
  const registry = useUiComposition();
  const pathname = useLocation({ select: (location) => location.pathname });
  const availableSettingsSearchItems = useAvailableSettingsSearchItems();
  const settingsPages = useSettingsPages();
  const gt = useGT();
  if (!searching) return NO_SETTINGS_ITEMS;
  const pluginItems = settingsPages.map<CommandPaletteActionItem>((page) => ({
    kind: "action",
    value: `plugin-settings:${page.id}`,
    searchTerms: [page.title, ...page.searchTerms],
    title: page.title,
    description: gt`Extensions`,
    icon: <PuzzleIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      // A row kept open while its release unloads or is replaced must not navigate.
      if (
        getUiComposition() !== registry ||
        !registry
          .getSnapshot()
          .settingsPages.some(
            (entry) => entry.id === page.id && entry.instanceId === page.instanceId,
          )
      )
        return;
      // An unvouched scope opens the page unscoped, as before, on the user's own Settings target.
      const search = scope ? pluginSettingsSearch(scope, readPluginSettingsWorld()) : null;
      await navigate(pluginSettingsPageLink(page, search ?? undefined));
    },
  }));
  const builtIn = settingsForThisPlatform(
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
    ].flatMap((term) => [messages(term), mSource(term)]),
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
  return [...builtIn, ...pluginItems];
}
