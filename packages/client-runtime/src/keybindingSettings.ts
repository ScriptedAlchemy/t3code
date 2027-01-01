/**
 * The Keybindings settings rows every client lists and edits: which rule is a default, which a
 * user's, what it replaced, how they group and which collide. Web's page and both mobile apps
 * read these, and save through `server.upsertKeybinding` / `server.removeKeybinding`.
 */
import {
  STATIC_KEYBINDING_COMMANDS,
  type KeybindingCommand,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  type ResolvedKeybindingRule,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts/keybindings";
import type {
  ServerRemoveKeybindingInput,
  ServerUpsertKeybindingInput,
} from "@t3tools/contracts/server";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  parseKeybindingShortcut,
  parseKeybindingWhenExpression,
} from "@t3tools/shared/keybindings";
import { type M, msg, type Msg } from "gt-i18n";

import type { KeybindingGroupId } from "./keybindingGroups.ts";

export type KeybindingSource = "Default" | "Custom" | "Project";

export interface KeybindingRow {
  readonly id: string;
  readonly command: KeybindingCommand;
  readonly key: string;
  readonly when: string;
  readonly source: KeybindingSource;
  readonly isUnassigned: boolean;
  readonly defaultKey: string | null;
  readonly defaultWhen: string;
  /** Null for a command that has no shortcut at all. */
  readonly binding: ResolvedKeybindingRule | null;
  readonly conflicts: ReadonlyArray<string>;
  readonly previewLabels: ReadonlyArray<string>;
}

export function shortcutToKeybindingParts(shortcut: KeybindingShortcut): ReadonlyArray<string> {
  const parts: string[] = [];
  if (shortcut.modKey) parts.push("mod");
  if (shortcut.metaKey) parts.push("meta");
  if (shortcut.ctrlKey) parts.push("ctrl");
  if (shortcut.altKey) parts.push("alt");
  if (shortcut.shiftKey) parts.push("shift");
  parts.push(shortcut.key === " " ? "space" : shortcut.key === "escape" ? "esc" : shortcut.key);
  return parts;
}

export function shortcutToKeybindingInput(shortcut: KeybindingShortcut): string {
  return shortcutToKeybindingParts(shortcut).join("+");
}

export function whenAstToExpression(node: KeybindingWhenNode | undefined): string {
  if (!node) return "";
  switch (node.type) {
    case "identifier":
      return node.name;
    case "not":
      return `!${wrapWhenExpression(node.node)}`;
    case "and":
      return `${wrapWhenExpression(node.left)} && ${wrapWhenExpression(node.right)}`;
    case "or":
      return `${wrapWhenExpression(node.left)} || ${wrapWhenExpression(node.right)}`;
  }
}

function wrapWhenExpression(node: KeybindingWhenNode): string {
  if (node.type === "identifier" || node.type === "not") return whenAstToExpression(node);
  return `(${whenAstToExpression(node)})`;
}

/** A typed condition: empty means always; anything else must parse. */
export function parseWhenExpressionDraft(
  expression: string,
  resolve: M,
): { ok: true; value: KeybindingWhenNode | undefined } | { ok: false; message: string } {
  const trimmed = expression.trim();
  if (trimmed.length === 0) return { ok: true, value: undefined };

  const ast = parseKeybindingWhenExpression(trimmed);
  if (!ast) {
    return {
      ok: false,
      message: resolve(msg("Use variables with !, &&, ||, and parentheses.")),
    };
  }

  return { ok: true, value: ast };
}

export const KEYBINDING_SOURCE_LABELS = {
  Custom: msg({ context: "keybinding source badge" })`Custom`,
  Project: msg({ context: "keybinding source badge" })`Project`,
};

function sourceForBinding(binding: ResolvedKeybindingRule): KeybindingSource {
  if (String(binding.command).startsWith("script.")) {
    const source: KeybindingSource = "Project";
    return source;
  }

  const bindingKey = shortcutToKeybindingInput(binding.shortcut);
  const bindingWhen = whenAstToExpression(binding.whenAst);
  const isDefault = DEFAULT_RESOLVED_KEYBINDINGS.some(
    (entry) =>
      entry.command === binding.command &&
      shortcutToKeybindingInput(entry.shortcut) === bindingKey &&
      whenAstToExpression(entry.whenAst) === bindingWhen,
  );

  const source: KeybindingSource = isDefault ? "Default" : "Custom";
  return source;
}

function defaultBindingForBinding(
  binding: ResolvedKeybindingRule,
  keybindings: ResolvedKeybindingsConfig,
): ResolvedKeybindingRule | undefined {
  const bindingKey = shortcutToKeybindingInput(binding.shortcut);
  const bindingWhen = whenAstToExpression(binding.whenAst);
  const isBound = (entry: ResolvedKeybindingRule) =>
    keybindings.some(
      (other) =>
        other.command === entry.command &&
        shortcutToKeybindingInput(other.shortcut) === shortcutToKeybindingInput(entry.shortcut) &&
        [whenAstToExpression(entry.whenAst), "false"].includes(whenAstToExpression(other.whenAst)),
    );
  // An edited row does not record which default it replaced; a default the command still has,
  // or that is unassigned, cannot be it.
  const findDefault = (matches: (entry: ResolvedKeybindingRule) => boolean) =>
    DEFAULT_RESOLVED_KEYBINDINGS.find((entry) => matches(entry) && !isBound(entry)) ??
    DEFAULT_RESOLVED_KEYBINDINGS.find(matches);

  return (
    DEFAULT_RESOLVED_KEYBINDINGS.find(
      (entry) =>
        entry.command === binding.command &&
        shortcutToKeybindingInput(entry.shortcut) === bindingKey &&
        whenAstToExpression(entry.whenAst) === bindingWhen,
    ) ??
    (bindingWhen === "false"
      ? DEFAULT_RESOLVED_KEYBINDINGS.find(
          (entry) =>
            entry.command === binding.command &&
            shortcutToKeybindingInput(entry.shortcut) === bindingKey,
        )
      : undefined) ??
    findDefault(
      (entry) =>
        entry.command === binding.command && whenAstToExpression(entry.whenAst) === bindingWhen,
    ) ??
    findDefault((entry) => entry.command === binding.command)
  );
}

function keybindingRowId(command: KeybindingCommand, key: string, when: string): string {
  return `${command}\u0000${key}\u0000${when}`;
}

/** The chord a shortcut presses here, so mod+k and ctrl+k collide where mod is Ctrl. */
export function shortcutConflictKey(shortcut: KeybindingShortcut, useMetaForMod: boolean): string {
  const metaKey = shortcut.metaKey || (shortcut.modKey && useMetaForMod);
  const ctrlKey = shortcut.ctrlKey || (shortcut.modKey && !useMetaForMod);
  return [
    shortcut.key,
    metaKey ? "meta" : "",
    ctrlKey ? "ctrl" : "",
    shortcut.shiftKey ? "shift" : "",
    shortcut.altKey ? "alt" : "",
  ].join("|");
}

export function formatShortcutKeyLabel(key: string): string {
  if (key === " ") return "Space";
  if (key.length === 1) return key.toUpperCase();
  if (key === "escape") return "Esc";
  if (key === "arrowup") return "Up";
  if (key === "arrowdown") return "Down";
  if (key === "arrowleft") return "Left";
  if (key === "arrowright") return "Right";
  if (key === "pageup") return "PageUp";
  if (key === "pagedown") return "PageDown";
  return key.slice(0, 1).toUpperCase() + key.slice(1);
}

export function formatShortcutKeyParts(
  shortcut: KeybindingShortcut,
  useMetaForMod: boolean,
): readonly string[] {
  const showCtrl = shortcut.ctrlKey || (shortcut.modKey && !useMetaForMod);
  const showAlt = shortcut.altKey;
  const showShift = shortcut.shiftKey;
  const showMeta = shortcut.metaKey || (shortcut.modKey && useMetaForMod);
  const parts: string[] = [];
  if (showCtrl) parts.push(useMetaForMod ? "\u2303" : "Ctrl");
  if (showAlt) parts.push(useMetaForMod ? "\u2325" : "Alt");
  if (showShift) parts.push(useMetaForMod ? "\u21e7" : "Shift");
  if (showMeta) parts.push(useMetaForMod ? "\u2318" : "Meta");
  parts.push(formatShortcutKeyLabel(shortcut.key));
  return parts;
}

export function formatShortcutLabel(shortcut: KeybindingShortcut, useMetaForMod: boolean): string {
  const parts = formatShortcutKeyParts(shortcut, useMetaForMod);
  return useMetaForMod ? parts.join("") : parts.join("+");
}

function conflictsWithWhen(leftWhen: string, rightWhen: string): boolean {
  if (leftWhen === "false" || rightWhen === "false") return false;
  // An empty condition and "true" are both always active.
  const always = (when: string) => when.length === 0 || when === "true";
  return always(leftWhen) || always(rightWhen) || leftWhen === rightWhen;
}

/** The commands another row already presses this key for, where both conditions can hold. */
export function keybindingConflictLabels(
  rows: ReadonlyArray<KeybindingRow>,
  input: { readonly rowId: string; readonly key: string; readonly when: string },
  useMetaForMod: boolean,
  resolve: M,
): ReadonlyArray<string> {
  if (input.key.trim().length === 0) return [];
  const shortcut = parseKeybindingShortcut(input.key);
  if (!shortcut) return [];
  const conflictKey = shortcutConflictKey(shortcut, useMetaForMod);
  const conflicts: Array<string> = [];
  for (const candidate of rows) {
    if (
      candidate.id !== input.rowId &&
      candidate.binding &&
      shortcutConflictKey(candidate.binding.shortcut, useMetaForMod) === conflictKey &&
      conflictsWithWhen(candidate.when, input.when)
    ) {
      conflicts.push(commandLabel(candidate.command, resolve));
    }
  }
  return [...new Set(conflicts)].sort();
}

export interface KeybindingGroup {
  readonly id: KeybindingGroupId;
  readonly title: string | Msg;
  readonly rows: ReadonlyArray<KeybindingRow>;
}

const KEYBINDING_GROUPS = [
  {
    id: "navigation",
    title: msg("Navigation"),
    prefixes: [
      "navigation",
      "sidebar",
      "rightPanel",
      "commandPalette",
      "filePicker",
      "projectSearch",
      "editor",
    ],
  },
  { id: "threads", title: msg("Threads"), prefixes: ["thread", "chat", "pullRequest"] },
  { id: "composer", title: msg("Composer"), prefixes: ["composer", "modelPicker"] },
  { id: "terminal", title: msg("Terminal"), prefixes: ["terminal"] },
  { id: "preview", title: msg("Preview & diff"), prefixes: ["preview", "diff"] },
  {
    id: "appearance",
    title: msg("Appearance"),
    prefixes: ["theme", "appearance", "themeEditor"],
  },
  { id: "scripts", title: msg("Project scripts"), prefixes: ["script"] },
] as const satisfies ReadonlyArray<{
  readonly id: KeybindingGroupId;
  readonly title: string | Msg;
  readonly prefixes: ReadonlyArray<string>;
}>;
const OTHER_KEYBINDING_GROUP = {
  id: "other",
  title: msg({ context: "keybinding group" })`Other`,
} as const satisfies { readonly id: KeybindingGroupId; readonly title: string | Msg };

/** The groups in the order the Keybindings page lists them. */
export const KEYBINDING_GROUP_ORDER: ReadonlyArray<KeybindingGroupId> = [
  ...KEYBINDING_GROUPS,
  OTHER_KEYBINDING_GROUP,
].map(({ id }) => id);

function keybindingGroupFor(command: KeybindingCommand): {
  id: KeybindingGroupId;
  title: string | Msg;
} {
  const prefix = String(command).split(".")[0] ?? "";
  return (
    KEYBINDING_GROUPS.find((group) => (group.prefixes as ReadonlyArray<string>).includes(prefix)) ??
    OTHER_KEYBINDING_GROUP
  );
}

export function groupKeybindingRows(
  rows: ReadonlyArray<KeybindingRow>,
): ReadonlyArray<KeybindingGroup> {
  const rowsByGroup = new Map<string, Array<KeybindingRow>>();
  for (const row of rows) {
    const group = keybindingGroupFor(row.command);
    const bucket = rowsByGroup.get(group.id);
    if (bucket) bucket.push(row);
    else rowsByGroup.set(group.id, [row]);
  }
  return [...KEYBINDING_GROUPS, OTHER_KEYBINDING_GROUP].flatMap((group) => {
    const groupRows = rowsByGroup.get(group.id);
    return groupRows ? [{ id: group.id, title: group.title, rows: groupRows }] : [];
  });
}

/**
 * Every rule as a row, and a row for each command with no shortcut, so it can be assigned in
 * place. Web adds the labels each rule shows in menus as `previewLabels`, by rule index.
 */
export function buildKeybindingRows(
  keybindings: ResolvedKeybindingsConfig,
  options: {
    readonly useMetaForMod: boolean;
    readonly resolve: M;
    readonly previewLabels?: ReadonlyArray<ReadonlyArray<string>>;
    readonly compareCommands?: (left: KeybindingCommand, right: KeybindingCommand) => number;
  },
): ReadonlyArray<KeybindingRow> {
  const rowsById = new Map<string, KeybindingRow>();
  for (const [index, binding] of keybindings.entries()) {
    const defaultBinding = defaultBindingForBinding(binding, keybindings);
    const key = shortcutToKeybindingInput(binding.shortcut);
    const when = whenAstToExpression(binding.whenAst);
    const id = keybindingRowId(binding.command, key, when);
    rowsById.set(id, {
      id,
      command: binding.command,
      key,
      when,
      source: sourceForBinding(binding),
      isUnassigned:
        when === "false" &&
        defaultBinding !== undefined &&
        key === shortcutToKeybindingInput(defaultBinding.shortcut),
      defaultKey: defaultBinding ? shortcutToKeybindingInput(defaultBinding.shortcut) : null,
      defaultWhen: whenAstToExpression(defaultBinding?.whenAst),
      binding,
      conflicts: [],
      previewLabels: [...(options.previewLabels?.[index] ?? [])],
    });
  }
  // List commands with no shortcut so search finds them and they can be assigned in place.
  const boundCommands = new Set(keybindings.map((binding) => binding.command));
  for (const command of STATIC_KEYBINDING_COMMANDS) {
    if (boundCommands.has(command)) continue;
    const id = keybindingRowId(command, "", "");
    rowsById.set(id, {
      id,
      command,
      key: "",
      when: "",
      source: "Default",
      isUnassigned: true,
      defaultKey: null,
      defaultWhen: "",
      binding: null,
      conflicts: [],
      previewLabels: [],
    });
  }
  const rows = [...rowsById.values()];

  const rowsWithConflicts = rows.map((row) => {
    const conflicts = keybindingConflictLabels(
      rows,
      { rowId: row.id, key: row.key, when: row.when },
      options.useMetaForMod,
      options.resolve,
    );
    return conflicts.length > 0
      ? Object.assign({}, row, { conflicts: [...new Set(conflicts)].sort() })
      : row;
  });

  const compareCommands =
    options.compareCommands ??
    ((left: KeybindingCommand, right: KeybindingCommand) => left.localeCompare(right));
  rowsWithConflicts.sort((left, right) => {
    const commandCompare = compareCommands(left.command, right.command);
    if (commandCompare !== 0) return commandCompare;
    return left.key.localeCompare(right.key);
  });

  return rowsWithConflicts;
}

/** The rule a row stands for, as the server names it to replace or remove it. */
export function keybindingRowTarget(row: KeybindingRow): ServerRemoveKeybindingInput {
  return {
    command: row.command,
    key: row.key,
    ...(row.when.trim().length > 0 ? { when: row.when } : {}),
  };
}

/** A save as the server takes it: trimmed, and with an empty condition left out. */
export function keybindingSaveInput(
  input: ServerUpsertKeybindingInput,
): ServerUpsertKeybindingInput {
  return {
    command: input.command,
    key: input.key.trim(),
    ...(input.when?.trim() ? { when: input.when.trim() } : {}),
    ...(input.replace ? { replace: input.replace } : {}),
  };
}

/** Turns a default off by keeping its key under a condition that never holds; null for others. */
export function unassignKeybindingInput(row: KeybindingRow): ServerUpsertKeybindingInput | null {
  if (row.source !== "Default") return null;
  return { command: row.command, key: row.key, when: "false", replace: keybindingRowTarget(row) };
}

/** Puts a changed or unassigned default back; null for a row with no default. */
export function resetKeybindingInput(row: KeybindingRow): ServerUpsertKeybindingInput | null {
  if (!row.defaultKey) return null;
  return {
    command: row.command,
    key: row.defaultKey,
    ...(row.defaultWhen.trim().length > 0 ? { when: row.defaultWhen } : {}),
    replace: {
      command: row.command,
      key: row.key,
      ...(row.when.trim().length > 0 ? { when: row.when } : {}),
    },
  };
}

const COMMAND_LABELS: Partial<Record<KeybindingCommand, string>> = {
  "workspace.focusNext": msg("Focus Next Workspace Area"),
  "workspace.focusPrevious": msg("Focus Previous Workspace Area"),
  "composer.sendAlternate": msg("Composer: Opposite Queue or Steer Action"),
  "composer.sendBackground": msg("Composer: Start in Background"),
  "composer.sendAndNewThread": msg("Composer: Send and Start New Thread"),
  "composer.sendAndNextThread": msg("Composer: Send and Go to Next Thread"),
  "composer.dictation": msg("Composer: Start or Finish Dictation"),
  "thread.steerQueuedMessage": msg("Queue: Send First Queued Message"),
  "thread.editQueuedMessage": msg("Queue: Edit Last Queued Message"),
  "thread.copyReference": msg("Copy Link: Right Panel or Thread"),
  "thread.recent.next": msg("Recent Threads: Next"),
  "thread.recent.previous": msg("Recent Threads: Previous"),
  "sidebar.toggle": msg("Sidebar: Toggle"),
  "navigation.back": msg("Navigation: Back"),
  "navigation.forward": msg("Navigation: Forward"),
  "terminal.toggle": msg("Terminal: Toggle"),
  "terminal.split": msg("Terminal: Split"),
  "terminal.splitVertical": msg("Terminal: Split Vertical"),
  "terminal.new": msg("Terminal: New"),
  "terminal.close": msg("Terminal: Close"),
  "terminal.previous": msg("Terminal: Previous"),
  "terminal.next": msg("Terminal: Next"),
  "rightPanel.toggle": msg("Right Panel: Toggle"),
  "rightPanel.new": msg("Right Panel: New"),
  "threadPanel.toggle": msg("Thread Panel: Toggle"),
  "rightPanel.toggleMaximized": msg("Right Panel: Toggle Maximized"),
  "rightPanel.close": msg("Right Panel: Close"),
  "pullRequest.copyNumber": msg("Pull Request: Copy Number"),
  "diff.toggle": msg("Diff: Toggle"),
  "preview.toggle": msg("Preview: Toggle"),
  "preview.refresh": msg("Preview: Refresh"),
  "preview.zoomIn": msg("Preview: Zoom In"),
  "preview.zoomOut": msg("Preview: Zoom Out"),
  "preview.resetZoom": msg("Preview: Reset Zoom"),
  "commandPalette.toggle": msg("Command Palette: Toggle"),
  "filePicker.toggle": msg("File Picker: Toggle"),
  "projectSearch.toggle": msg("Project Search: Toggle"),
  "usage.open": msg("Usage: Toggle"),
  "theme.select": msg("Theme: Select"),
  "appearance.cycle": msg("Appearance: Cycle"),
  "themeEditor.toggle": msg("Theme Editor: Toggle"),
  "composer.stash": msg("Composer: Stash"),
  "composer.host": msg("Composer: Host"),
  "composer.cycleHost": msg("Composer: Cycle Host"),
  "composer.effort": msg("Composer: Effort"),
  "composer.increaseEffort": msg("Composer: Increase Effort"),
  "composer.decreaseEffort": msg("Composer: Decrease Effort"),
  "composer.mode": msg("Composer: Mode"),
  "composer.workspace": msg("Composer: Workspace"),
  "composer.previousWorktree": msg("Composer: Previous Worktree"),
  "composer.branch": msg("Composer: Branch"),
  "chat.new": msg("Chat: New"),
  "chat.newLocal": msg("Chat: New Local"),
  "chat.newWithoutProject": msg("Chat: New Without Project"),
  "chat.find": msg("Chat: Find"),
  "chat.citeSelection": msg("Chat: Cite Selection"),
  "editor.openFavorite": msg("Editor: Open Favorite"),
  "modelPicker.toggle": msg("Model Picker: Toggle"),
  "modelPicker.previousProvider": msg("Model Picker: Previous Provider"),
  "modelPicker.nextProvider": msg("Model Picker: Next Provider"),
  "thread.stop": msg("Thread: Stop"),
  "thread.previous": msg("Thread: Previous"),
  "thread.next": msg("Thread: Next"),
  "thread.previousTurn": msg("Thread: Previous Turn"),
  "thread.nextTurn": msg("Thread: Next Turn"),
  "thread.toggleRead": msg("Thread: Toggle Read/Unread"),
  "thread.settle": msg("Thread: Settle"),
  "thread.pin": msg("Thread: Pin"),
  "thread.popout": msg("Thread: Pop Out into Window"),
  "thread.regenerateTitle": msg("Thread: Regenerate Title"),
  "thread.undo": msg("Thread: Undo"),
};

// Whole labels: search titles keep the encoded message, which cannot nest another one.
const USAGE_COMMAND_LABELS: Partial<Record<KeybindingCommand, string>> = {
  "usage.cost": msg("Usage: Cost"),
  "usage.tokens": msg("Usage: Tokens"),
  "usage.limits": msg("Usage: Limits"),
  "usage.period.day": msg("Usage: Period: Past 24h"),
  "usage.period.week": msg("Usage: Period: 7 days"),
  "usage.period.month": msg("Usage: Period: 30 days"),
  "usage.period.quarter": msg("Usage: Period: 90 days"),
};

const LATE_COMMAND_LABELS: Partial<Record<KeybindingCommand, string>> = {
  "view.reopenClosed": msg("Reopen Closed Tab"),
  "preview.focusUrl": msg("Preview: Focus URL"),
  "preview.find": msg("Preview: Find on Page"),
  "projectFind.toggle": msg("Search Conversations and Symbols"),
};

export function commandLabel(command: KeybindingCommand, resolve: M): string {
  const label = COMMAND_LABELS[command];
  if (label) return resolve(label);
  const usageLabel = USAGE_COMMAND_LABELS[command];
  if (usageLabel) return resolve(usageLabel);
  const lateLabel = LATE_COMMAND_LABELS[command];
  if (lateLabel) return resolve(lateLabel);
  const raw = String(command);
  if (raw.startsWith("thread.jump.")) {
    return resolve(msg`Thread: Jump: ${{ n: raw.slice("thread.jump.".length) }}`);
  }
  if (raw.startsWith("modelPicker.jump.")) {
    return resolve(msg`Model Picker: Jump: ${{ n: raw.slice("modelPicker.jump.".length) }}`);
  }
  if (raw.startsWith("script.") && raw.endsWith(".run")) {
    return resolve(
      msg`Run Script: ${{ name: titleCaseCommandSegment(raw.slice("script.".length, -".run".length)) }}`,
    );
  }
  return raw.split(".").map(titleCaseCommandSegment).join(": ");
}

function titleCaseCommandSegment(segment: string): string {
  const words: Array<string> = [];
  for (const part of segment.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[-_\s]+/)) {
    if (part.length > 0) {
      words.push(part.slice(0, 1).toUpperCase() + part.slice(1));
    }
  }
  return words.join(" ");
}

/** What a row's menu offers, as web's offers it. */
export function keybindingRowActions(row: KeybindingRow): {
  readonly canReset: boolean;
  readonly canUnassign: boolean;
  readonly canRemove: boolean;
} {
  return {
    canReset: row.source === "Custom" && row.defaultKey !== null,
    canUnassign: row.source === "Default" && row.binding !== null,
    // Reset to default is the way back; removing would drop the default for good.
    canRemove: row.source !== "Default" && !row.isUnassigned,
  };
}

/** Giving an unassigned row a key brings back its default condition. */
export function keybindingWhenForNewKey(row: KeybindingRow, whenDraft: string): string {
  return row.isUnassigned && whenDraft.trim() === "false" ? row.defaultWhen : whenDraft;
}

/**
 * Saves a row's edited key and condition in place of the rule it shows, or as a new rule for a
 * command with no shortcut. `asNew` adds another shortcut and leaves the shown one alone.
 */
export function keybindingRowSaveInput(
  row: KeybindingRow,
  draft: { readonly key: string; readonly when: string },
  asNew = false,
): ServerUpsertKeybindingInput {
  return {
    command: row.command,
    key: draft.key,
    ...(draft.when.trim().length > 0 ? { when: draft.when } : {}),
    ...(row.binding && !asNew ? { replace: keybindingRowTarget(row) } : {}),
  };
}
