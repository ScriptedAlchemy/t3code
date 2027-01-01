import type { UiCommandShortcut } from "@t3tools/plugin-api/ui";

import type { PluginRuntimeContribution } from "./contributions.ts";

/**
 * A declared plugin shortcut as the mobile clients' native key capture names it:
 * `plugin.shortcut.<key>.<shift><alt>`, with the key lowercased and each flag `1` or `0`. The
 * primary modifier (⌘ on Apple, Ctrl elsewhere) is always held. Native code parses this form.
 */
export type PluginShortcutCommand = `plugin.shortcut.${string}`;

const PREFIX = "plugin.shortcut.";

export function pluginShortcutCommand(shortcut: UiCommandShortcut): PluginShortcutCommand {
  const key = shortcut.code.replace(/^(?:Key|Digit)/, "").toLowerCase();
  return `${PREFIX}${key}.${shortcut.shift ? 1 : 0}${shortcut.alt ? 1 : 0}`;
}

export function isPluginShortcutCommand(command: string): command is PluginShortcutCommand {
  return command.startsWith(PREFIX);
}

const shortcut = (key: string, shift = false, alt = false) =>
  pluginShortcutCommand({
    code: /^[0-9]$/.test(key) ? `Digit${key}` : `Key${key.toUpperCase()}`,
    shift,
    alt,
  });

/**
 * Primary-modifier keys a plugin may not take on mobile: the clients' own shortcuts, which always
 * win as they do on web, and text editing, which a focused field needs even though the key
 * capture sees it first.
 */
const RESERVED: ReadonlySet<string> = new Set([
  // Built-in commands on either mobile client.
  ..."knf".split("").map((key) => shortcut(key)),
  ..."123456789".split("").map((key) => shortcut(key)),
  ..."ftrch".split("").map((key) => shortcut(key, true)),
  shortcut("i", false, true),
  // Text editing: select all, copy, cut, paste, undo, redo and formatting.
  ..."acvxzybiu".split("").map((key) => shortcut(key)),
  shortcut("z", true),
  // Paste as text in the composers and the Android terminal.
  shortcut("v", true),
  shortcut("v", true, true),
  shortcut("v", false, true),
]);

/**
 * Whether declared shortcuts bind on this screen. Android's primary modifier is Ctrl, and a
 * terminal sends Ctrl+letter to the shell as a control character, so there the shell keeps them.
 */
export function pluginShortcutsBindHere(platform: string, terminal: boolean): boolean {
  return !(terminal && platform === "android");
}

/**
 * The plugin commands each declared shortcut runs, from commands already offered for the scope.
 * As on web, a shortcut several of them declare runs none, and a reserved one never binds.
 */
export function pluginShortcutBindings<Command extends Pick<PluginRuntimeContribution, "shortcut">>(
  commands: ReadonlyArray<Command>,
): ReadonlyMap<PluginShortcutCommand, Command> {
  const byKey = new Map<PluginShortcutCommand, Command | null>();
  for (const command of commands) {
    if (command.shortcut === undefined) continue;
    const key = pluginShortcutCommand(command.shortcut);
    if (RESERVED.has(key)) continue;
    byKey.set(key, byKey.has(key) ? null : command);
  }
  const bindings = new Map<PluginShortcutCommand, Command>();
  for (const [key, command] of byKey) if (command !== null) bindings.set(key, command);
  return bindings;
}
