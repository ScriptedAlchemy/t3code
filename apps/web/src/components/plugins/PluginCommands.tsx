import { useLocation } from "@tanstack/react-router";
import type { PluginPageScope, UiCommandResult, UiCommandShortcut } from "@t3tools/plugin-api/ui";
import type { RegisteredUiCommand } from "@t3tools/plugin-api/ui-registry";
import { useGT } from "gt-react";
import { PuzzleIcon } from "lucide-react";
import { useEffect, useSyncExternalStore } from "react";

import {
  executePluginCommand,
  isPluginCommandAvailable,
  pluginCommandForKeyDown,
} from "~/federation/uiCommands";
import { useUiComposition } from "~/federation/uiComposition";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { useThreadRouteTarget } from "~/hooks/useThreadRouteTarget";
import { formatShortcutLabel } from "~/keybindings";
import { registerCommands } from "~/shortcuts/dispatcher";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "../CommandPalette.logic";
import { CommandShortcut } from "../ui/command";
import { toastManager } from "../ui/toastManager";
import { pluginPaletteScope } from "./pluginPageNavigation";

function useCommands() {
  const registry = useUiComposition();
  const commands = useSyncExternalStore(registry.subscribe, () => registry.getSnapshot().commands);
  return { registry, commands };
}

function shortcutLabel(shortcut: UiCommandShortcut) {
  return formatShortcutLabel({
    key: shortcut.code.replace(/^(?:Key|Digit)/, "").toLowerCase(),
    modKey: true,
    metaKey: false,
    ctrlKey: false,
    shiftKey: shortcut.shift,
    altKey: shortcut.alt,
  });
}

function useReportCommandResult() {
  const gt = useGT();
  return (command: RegisteredUiCommand, result: UiCommandResult) => {
    if (result === "failed")
      toastManager.add({ type: "error", title: gt`${{ title: command.title }} failed` });
  };
}

/** Available plugin commands for the palette's scope, with their declared shortcut shown. */
export function usePluginCommandItems(
  scope: PluginPageScope | undefined,
): ReadonlyArray<CommandPaletteActionItem> {
  const { registry, commands } = useCommands();
  const report = useReportCommandResult();
  if (!scope || commands.length === 0) return [];
  return commands
    .filter((command) => isPluginCommandAvailable(command, scope))
    .map((command) => ({
      kind: "action",
      value: `plugin-command:${command.id}`,
      title: command.title,
      searchTerms: [command.title, ...command.searchTerms],
      icon: <PuzzleIcon className={ITEM_ICON_CLASS} />,
      ...(command.shortcut && {
        titleTrailingContent: <CommandShortcut>{shortcutLabel(command.shortcut)}</CommandShortcut>,
      }),
      run: async () => {
        report(command, await executePluginCommand(registry, command, scope));
      },
    }));
}

/** Listens for declared plugin shortcuts only while some active command declares one. */
export function PluginCommandShortcuts() {
  const { commands } = useCommands();
  return commands.some((command) => command.shortcut) ? <PluginCommandShortcutScope /> : null;
}

function PluginCommandShortcutScope() {
  const { registry } = useCommands();
  const report = useReportCommandResult();
  const { activeThread, activeDraftThread, defaultProjectRef } = useHandleNewThread();
  const route = useThreadRouteTarget();
  const extensionLocation = useLocation({
    select: (location) =>
      location.pathname.startsWith("/extensions/") ? location.search : undefined,
  });
  const scope: PluginPageScope | undefined = pluginPaletteScope({
    extensionLocation,
    route,
    activeThread,
    activeDraftThread,
    defaultProjectRef,
  });
  const environmentId = scope?.environmentId;
  const projectId = scope?.projectId;
  const threadId = scope?.threadId;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Owns one keyboard scope for the current route; re-registers when the route scope changes.
  useEffect(() => {
    if (!environmentId) return;
    const captured = Object.freeze({
      environmentId,
      ...(projectId && { projectId }),
      ...(threadId && { threadId }),
    });
    return registerCommands(
      {},
      {
        onKeyDown: (event) => {
          const command = pluginCommandForKeyDown(registry, captured, event);
          if (!command) return false;
          event.preventDefault();
          void executePluginCommand(registry, command, captured).then((result) =>
            report(command, result),
          );
          return true;
        },
      },
    );
  }, [registry, report, environmentId, projectId, threadId]);
  return null;
}
