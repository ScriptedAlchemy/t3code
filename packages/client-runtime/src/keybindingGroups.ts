/**
 * The groups web's Keybindings page lists, in order, by the id that names each one's settings
 * section (`keybindings-<id>`). Mobile shows each group's plugin contributions under the same ids.
 */
export const KEYBINDING_GROUP_IDS = [
  "navigation",
  "threads",
  "composer",
  "terminal",
  "preview",
  "appearance",
  "scripts",
  "other",
] as const;
export type KeybindingGroupId = (typeof KEYBINDING_GROUP_IDS)[number];
