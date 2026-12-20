import {
  isUiCommandAvailable,
  matchesUiCommandShortcut,
  runUiCommand,
  uiCommandSnapshot,
  type ComposerController,
  type PluginPageScope,
  type UiCommandResult,
} from "@t3tools/plugin-api/ui";
import type { RegisteredUiCommand } from "@t3tools/plugin-api/ui-registry";

import { hasCommandForKeyDown } from "../shortcuts/dispatcher";
import { getUiComposition } from "./uiComposition";

type Registry = ReturnType<typeof getUiComposition>;

// Composer surfaces publish their controller so composer-scoped commands can edit that draft.
const composers = new Set<ComposerController>();
const running = new Map<string, Promise<UiCommandResult>>();

export function registerComposerCommandTarget(controller: ComposerController) {
  composers.add(controller);
  return () => {
    composers.delete(controller);
  };
}

/** The one composer showing this scope. Two windows on one draft leave composer commands off. */
function composerFor(scope: PluginPageScope): ComposerController | undefined {
  if (!scope.environmentId) return undefined;
  let matching: ComposerController | undefined;
  for (const controller of composers) {
    const snapshot = controller.getSnapshot();
    if (
      snapshot.environmentId === scope.environmentId &&
      snapshot.threadId === (scope.threadId ?? null) &&
      (scope.threadId !== undefined || snapshot.projectId === (scope.projectId ?? null))
    ) {
      if (matching) return undefined;
      matching = controller;
    }
  }
  return matching;
}

export function availablePluginCommands(
  commands: ReadonlyArray<RegisteredUiCommand>,
  scope: PluginPageScope,
) {
  const snapshot = uiCommandSnapshot(scope, composerFor(scope));
  return commands.filter((command) => isUiCommandAvailable(command, snapshot));
}

/** Runs once per command and scope at a time; a second trigger joins the pending run. */
export function executePluginCommand(
  registry: Registry,
  command: RegisteredUiCommand,
  scope: PluginPageScope,
): Promise<UiCommandResult> {
  const key = JSON.stringify([
    command.id,
    command.instanceId,
    scope.environmentId,
    scope.projectId,
    scope.threadId,
  ]);
  const pending = running.get(key);
  if (pending) return pending;
  const composer = composerFor(scope);
  const isCurrent = () =>
    getUiComposition() === registry &&
    registry
      .getSnapshot()
      .commands.some(
        (entry) => entry.id === command.id && entry.instanceId === command.instanceId,
      ) &&
    (composer === undefined || composers.has(composer));
  const result = runUiCommand(command, scope, composer, isCurrent).finally(() => {
    running.delete(key);
  });
  running.set(key, result);
  return result;
}

const SKIPPED_TARGETS =
  '[role="dialog"], [role="alertdialog"], [data-keybinding-capture], .xterm, [data-preview-focus]';

/** Finds the plugin command a keydown triggers. Built-in keybindings always win. */
export function pluginCommandForKeyDown(
  registry: Registry,
  scope: PluginPageScope,
  event: KeyboardEvent,
  apple: boolean,
): RegisteredUiCommand | undefined {
  if (
    event.defaultPrevented ||
    event.repeat ||
    event.isComposing ||
    event.getModifierState("AltGraph")
  )
    return undefined;
  let snapshot: ReturnType<typeof uiCommandSnapshot> | undefined;
  for (const command of registry.getSnapshot().commands) {
    if (!command.shortcut || !matchesUiCommandShortcut(command.shortcut, event, apple)) continue;
    if (snapshot === undefined) {
      if (
        (event.target instanceof Element && event.target.closest(SKIPPED_TARGETS)) ||
        hasCommandForKeyDown(event)
      )
        return undefined;
      snapshot = uiCommandSnapshot(scope, composerFor(scope));
    }
    if (isUiCommandAvailable(command, snapshot)) return command;
  }
}
