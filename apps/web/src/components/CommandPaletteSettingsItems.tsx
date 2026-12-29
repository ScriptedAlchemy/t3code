import { useLocation, useNavigate } from "@tanstack/react-router";
import { composerRequiresModifier } from "@t3tools/client-runtime/composer-shortcut-context";
import type { PluginPageScope } from "@t3tools/plugin-api/ui";
import { useAtomValue } from "@effect/atom-react";
import { mSource, useMessages } from "gt-react";
import { PuzzleIcon, SettingsIcon } from "lucide-react";

import { getUiComposition, useUiComposition } from "../federation/uiComposition";
import { useClientSettings } from "../hooks/useSettings";
import { shortcutContextForCommand } from "../keybindings";
import { readEnvironment } from "../state/environments";
import { primaryServerKeybindingsAtom } from "../state/server";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "./CommandPalette.logic";
import {
  settingsForThisPlatform,
  settingsSearchItemLocation,
  SETTINGS_NAV_LABELS,
  SETTINGS_SECTION_LABELS,
} from "./settings/settingsSearch";
import { useSettingsSearchItems } from "./settings/usePluginSearchItems";
import { readPluginSettingsWorld } from "./plugins/openSiblingPage";
import {
  pluginSettingsPageLink,
  pluginSettingsSearch,
  settingsPageGeneration,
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
  // The palette is outside Settings, so it reads the machine an open Settings page shows.
  const settingsMachine = useLocation({
    select: ({ pathname, search }) =>
      pathname.startsWith("/settings/") ? search.machine : undefined,
  });
  const { items, settingsPages, environment } = useSettingsSearchItems(
    searching,
    settingsMachine ?? scope?.environmentId,
  );
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const requiresModifier = useClientSettings((settings) =>
    composerRequiresModifier(settings.sendShortcut, ""),
  );
  if (!searching) return NO_SETTINGS_ITEMS;
  const pluginItems = settingsPages.map<CommandPaletteActionItem>((page) => ({
    kind: "action",
    value: `plugin-settings:${page.id}`,
    searchTerms: [page.title, ...page.searchTerms],
    title: page.title,
    description: messages(SETTINGS_SECTION_LABELS["/settings/plugins"]),
    icon: <PuzzleIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      // A row kept open while its release unloads or is replaced must not navigate.
      if (
        !environment ||
        settingsPageGeneration(readEnvironment(environment.environmentId), page) !==
          settingsPageGeneration(environment, page) ||
        getUiComposition() !== registry ||
        !registry
          .getSnapshot()
          .settingsPages.some(
            (entry) => entry.id === page.id && entry.instanceId === page.instanceId,
          )
      )
        return;
      const search =
        settingsMachine === undefined && scope
          ? pluginSettingsSearch(scope, readPluginSettingsWorld())
          : undefined;
      if (search === null) return;
      await navigate(pluginSettingsPageLink(page, search));
    },
  }));
  const builtIn = settingsForThisPlatform(items).map<CommandPaletteActionItem>((item) => ({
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
    ...(item.keybindingCommand
      ? {
          shortcutCommand: item.keybindingCommand,
          shortcutContext: shortcutContextForCommand(keybindings, item.keybindingCommand, {
            context: { composerRequiresModifier: requiresModifier },
          }),
        }
      : {}),
    icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      await navigate({
        ...settingsSearchItemLocation(item),
        hash: item.targetId ?? item.id,
        replace: pathname === item.to,
        hashScrollIntoView: false,
      });
    },
  }));
  return [...builtIn, ...pluginItems];
}
