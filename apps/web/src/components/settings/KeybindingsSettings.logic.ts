import {
  STATIC_KEYBINDING_COMMANDS,
  type KeybindingCommand,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts/keybindings";
import {
  buildKeybindingRows as sharedBuildKeybindingRows,
  commandLabel as sharedCommandLabel,
  keybindingConflictLabels as sharedKeybindingConflictLabels,
  KEYBINDING_SOURCE_LABELS,
  parseWhenExpressionDraft as sharedParseWhenExpressionDraft,
  shortcutToKeybindingParts,
  whenAstToExpression,
  type KeybindingRow,
} from "@t3tools/client-runtime/keybinding-settings";
import type { ClientSettings } from "@t3tools/contracts/settings";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  createKeybindingShortcutMatcher,
  ctrlShiftPunctuationKey,
  duplicateSymbolLetterKey,
  normalizeEventKey,
  US_SHIFTED_TO_UNSHIFTED_KEYS,
} from "@t3tools/shared/keybindings";
import { foldSearchText } from "@t3tools/shared/path";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import {
  formatShortcutKeyParts,
  formatShortcutLabel,
  shortcutConflictKey,
  shortcutForContext,
  shortcutKeyFromEvent,
} from "../../keybindings";
import { getKeyboardLayoutMap } from "@t3tools/shared/keyboardLayout";
import { isMacPlatform } from "../../lib/utils";
import { METRIC_OPTIONS, WINDOW_OPTIONS } from "../usage/usageShortcuts";

export {
  groupKeybindingRows,
  KEYBINDING_GROUP_ORDER,
  KEYBINDING_SOURCE_LABELS,
  shortcutToKeybindingInput,
  whenAstToExpression,
  type KeybindingGroup,
  type KeybindingRow,
  type KeybindingSource,
} from "@t3tools/client-runtime/keybinding-settings";

// Rank every usage command; mixing rank and alphabetical comparisons makes order input-dependent.
const usageCommandOrder = new Map<KeybindingCommand, number>(
  [
    "usage.open" as const,
    ...[...METRIC_OPTIONS, ...WINDOW_OPTIONS].map((option) => option.command),
  ].map((command, index) => [command, index]),
);

const firstUsageCommand = METRIC_OPTIONS[0].command;

function compareCommands(
  left: KeybindingCommand,
  right: KeybindingCommand,
  key: (command: KeybindingCommand) => string,
): number {
  const leftRank = usageCommandOrder.get(left);
  const rightRank = usageCommandOrder.get(right);
  if (leftRank !== undefined && rightRank !== undefined) return leftRank - rightRank;
  return key(leftRank === undefined ? left : firstUsageCommand).localeCompare(
    key(rightRank === undefined ? right : firstUsageCommand),
  );
}

export type WhenVariableOption = string;
export type KeybindingCommandOption = KeybindingCommand;

const CORE_WHEN_VARIABLES = [
  "terminalFocus",
  "terminalOpen",
  "previewOpen",
  "composerEmpty",
  "isWeb",
  "isDesktop",
  "true",
  "false",
] as const;

const DEFAULT_WHEN_VARIABLES = new Set<string>(CORE_WHEN_VARIABLES);
for (const binding of DEFAULT_RESOLVED_KEYBINDINGS) {
  collectWhenIdentifiersFromNode(binding.whenAst, DEFAULT_WHEN_VARIABLES);
}

export const DEFAULT_WHEN_VARIABLE =
  [...DEFAULT_WHEN_VARIABLES].find(
    (identifier) => identifier !== "true" && identifier !== "false",
  ) ?? "terminalFocus";
const KNOWN_WHEN_VARIABLES = new Set(DEFAULT_WHEN_VARIABLES);

export function whenNodeRemoveLabel(
  node: KeybindingWhenNode,
  depth: number,
  resolve: MessageResolver = mSource,
): string {
  if (depth === 0) return resolve(msg("Clear all conditions"));
  if (node.type === "identifier" || (node.type === "not" && node.node.type === "identifier")) {
    return resolve(msg("Remove condition"));
  }
  return resolve(msg("Remove group and its conditions"));
}

export function parseWhenExpressionDraft(
  expression: string,
  resolve: MessageResolver = mSource,
): { ok: true; value: KeybindingWhenNode | undefined } | { ok: false; message: string } {
  return sharedParseWhenExpressionDraft(expression, resolve);
}

export function keybindingConflictLabels(
  rows: ReadonlyArray<KeybindingRow>,
  input: { readonly rowId: string; readonly key: string; readonly when: string },
  platform = navigator.platform,
  resolve: MessageResolver = mSource,
): ReadonlyArray<string> {
  return sharedKeybindingConflictLabels(rows, input, isMacPlatform(platform), resolve);
}

export function buildKeybindingRows(
  keybindings: ResolvedKeybindingsConfig,
  platform = navigator.platform,
  sendShortcut: ClientSettings["sendShortcut"] = "enter",
  resolve: MessageResolver = mSource,
): ReadonlyArray<KeybindingRow> {
  // Multiline sending can use either shortcut; settings have no active composer prompt.
  const modifierModes =
    sendShortcut === "mod-enter-multiline" ? [false, true] : [sendShortcut === "mod-enter"];
  const previewLabels = keybindings.map(() => new Set<string>());
  for (const composerRequiresModifier of modifierModes) {
    const laterBindings = new Set<string>();
    for (let index = keybindings.length - 1; index >= 0; index--) {
      const binding = keybindings[index]!;
      const when = whenAstToExpression(binding.whenAst);
      if (when === "false") continue;
      const shortcut = shortcutForContext(binding, { composerRequiresModifier });
      const key = shortcutConflictKey(shortcut, platform);
      const conditionKey = `${key}:${when === "true" ? "" : when}`;
      // Distinct conditions may still apply in other focus contexts.
      if (!laterBindings.has(`${key}:`) && !laterBindings.has(conditionKey)) {
        previewLabels[index]!.add(formatShortcutLabel(shortcut, platform));
      }
      laterBindings.add(conditionKey);
    }
  }
  return sharedBuildKeybindingRows(keybindings, {
    useMetaForMod: isMacPlatform(platform),
    resolve,
    previewLabels: previewLabels.map((labels) => [...labels]),
    compareCommands: (left, right) => compareCommands(left, right, (command) => command),
  });
}

// Queries often omit accents and labels can arrive decomposed, so "creer" and "cre\u0301er" match "Créer".
function matchesSearchQuery(text: string, query: string): boolean {
  return foldSearchText(text).includes(foldSearchText(query.trim()));
}

export function commandMatchesQuery(
  command: KeybindingCommand,
  query: string,
  resolve: MessageResolver = mSource,
): boolean {
  return matchesSearchQuery(`${command} ${commandLabel(command, resolve)}`, query);
}

const shortcutSearchAliases = new Map([
  ["cmd", "meta"],
  ["command", "meta"],
  ["⌘", "meta"],
  ["control", "ctrl"],
  ["⌃", "ctrl"],
  ["option", "alt"],
  ["⌥", "alt"],
  ["⇧", "shift"],
  ["escape", "esc"],
]);

function shortcutSearchToken(part: string): string {
  const token = foldSearchText(part);
  return shortcutSearchAliases.get(token) ?? token;
}

function shortcutMatchesQuery(
  shortcut: KeybindingShortcut,
  tokens: ReadonlyArray<string>,
  platform: string,
): boolean {
  if (tokens.length === 0) return false;
  const parts = [
    ...shortcutToKeybindingParts(shortcut),
    ...formatShortcutKeyParts(shortcut, platform),
  ].map(shortcutSearchToken);
  return tokens.every((token) => parts.includes(token));
}

export function filterKeybindingRows(
  rows: ReadonlyArray<KeybindingRow>,
  query: string,
  resolve: MessageResolver = mSource,
  platform = navigator.platform,
): ReadonlyArray<KeybindingRow> {
  const textQuery = foldSearchText(query.trim());
  if (textQuery.length === 0) return rows;
  if (textQuery === "+") {
    return rows.filter((row) => !row.isUnassigned && row.binding?.shortcut.key === "+");
  }
  const matches = (text: string) => foldSearchText(text).includes(textQuery);
  const matchesUnassigned = matches(
    resolve(msg({ context: "keyboard shortcut with no key assigned" })`Unassigned`),
  );
  const matchesAlways = matches(resolve(msg("Always")));
  const shortcutTokens = textQuery
    .replace(/[⌘⌃⌥⇧]/g, " $& ")
    .split(/[+\s]+/)
    .filter(Boolean)
    .map(shortcutSearchToken);
  // A leading +, a doubled separator (cmd++), or a trailing + in ⌘+ denotes the key itself.
  if (/^\+|\+\s*\+|[⌘⌃⌥⇧]\s*\+$/.test(textQuery)) shortcutTokens.push("+");
  return rows.filter((row) => {
    return (
      matches(row.command) ||
      matches(commandLabel(row.command, resolve)) ||
      // An unassigned row hides its old shortcut and condition, so neither may match.
      (row.isUnassigned
        ? matchesUnassigned
        : matches(row.key) ||
          matches(row.when) ||
          (!row.when && matchesAlways) ||
          (row.binding !== null &&
            (matches(formatShortcutLabel(row.binding.shortcut, platform)) ||
              shortcutMatchesQuery(row.binding.shortcut, shortcutTokens, platform)))) ||
      matches(row.source) ||
      (row.source !== "Default" && matches(resolve(KEYBINDING_SOURCE_LABELS[row.source])))
    );
  });
}

function collectWhenIdentifiersFromNode(
  node: KeybindingWhenNode | undefined,
  identifiers: Set<string>,
): void {
  if (!node) return;
  switch (node.type) {
    case "identifier":
      identifiers.add(node.name);
      return;
    case "not":
      collectWhenIdentifiersFromNode(node.node, identifiers);
      return;
    case "and":
    case "or":
      collectWhenIdentifiersFromNode(node.left, identifiers);
      collectWhenIdentifiersFromNode(node.right, identifiers);
      return;
  }
}

export function isKnownWhenVariable(identifier: string): boolean {
  return KNOWN_WHEN_VARIABLES.has(identifier);
}

export function unknownWhenVariables(node: KeybindingWhenNode | undefined): ReadonlyArray<string> {
  const identifiers = new Set<string>();
  collectWhenIdentifiersFromNode(node, identifiers);
  return [...identifiers].filter((identifier) => !isKnownWhenVariable(identifier)).toSorted();
}

export function buildWhenVariableOptions(): ReadonlyArray<WhenVariableOption> {
  return [...KNOWN_WHEN_VARIABLES].toSorted((left, right) => {
    const leftCoreIndex = CORE_WHEN_VARIABLES.indexOf(left as (typeof CORE_WHEN_VARIABLES)[number]);
    const rightCoreIndex = CORE_WHEN_VARIABLES.indexOf(
      right as (typeof CORE_WHEN_VARIABLES)[number],
    );
    if (leftCoreIndex !== -1 || rightCoreIndex !== -1) {
      return (
        (leftCoreIndex === -1 ? Number.MAX_SAFE_INTEGER : leftCoreIndex) -
        (rightCoreIndex === -1 ? Number.MAX_SAFE_INTEGER : rightCoreIndex)
      );
    }
    return left.localeCompare(right);
  });
}

export function buildKeybindingCommandOptions(
  keybindings: ResolvedKeybindingsConfig,
  resolve: MessageResolver = mSource,
): ReadonlyArray<KeybindingCommandOption> {
  const commands = new Set<KeybindingCommand>(STATIC_KEYBINDING_COMMANDS);
  for (const binding of keybindings) {
    commands.add(binding.command);
  }
  const labels = new Map<KeybindingCommand, string>();
  const label = (command: KeybindingCommand) => {
    const cached = labels.get(command);
    if (cached !== undefined) return cached;
    const text = commandLabel(command, resolve);
    labels.set(command, text);
    return text;
  };
  return [...commands].toSorted((left, right) => compareCommands(left, right, label));
}

export function commandLabel(
  command: KeybindingCommand,
  resolve: MessageResolver = mSource,
): string {
  return sharedCommandLabel(command, resolve);
}

function recordedLayoutShortcutKey(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  platform: string,
): string {
  const letterKey = duplicateSymbolLetterKey(event, getKeyboardLayoutMap());
  if (letterKey) return letterKey;
  const physicalKey = shortcutKeyFromEvent(event, platform);
  const layoutKey = ctrlShiftPunctuationKey(event) ?? normalizeEventKey(event.key);
  if (layoutKey.length !== 1 || (event.altKey && isMacPlatform(platform))) return physicalKey;
  // A non-Latin letter (Cyrillic, Greek, ...) stops matching once the user switches to a Latin layout.
  if (/^\p{L}$/u.test(layoutKey) && !/\p{Script=Latin}/u.test(layoutKey)) {
    return /^Key[A-Z]$/.test(event.code) ? event.code.slice(3).toLowerCase() : physicalKey;
  }
  if (event.altKey) return physicalKey;
  // Normalize only US shifted glyphs at their US position. Other layouts can
  // produce the same glyph without Shift or at a different position.
  const unshiftedKey = event.shiftKey ? US_SHIFTED_TO_UNSHIFTED_KEYS.get(layoutKey) : undefined;
  return unshiftedKey === physicalKey ? physicalKey : layoutKey;
}

function normalizeShortcutKeyToken(key: string): string | null {
  const normalized = key.toLowerCase();
  if (
    normalized === "meta" ||
    normalized === "control" ||
    normalized === "ctrl" ||
    normalized === "shift" ||
    normalized === "alt" ||
    normalized === "option"
  ) {
    return null;
  }
  if (normalized === " ") return "space";
  if (normalized === "escape") return "esc";
  if (normalized === "arrowup") return "arrowup";
  if (normalized === "arrowdown") return "arrowdown";
  if (normalized === "arrowleft") return "arrowleft";
  if (normalized === "arrowright") return "arrowright";
  if (normalized.length === 1) return normalized;
  if (/^f\d{1,2}$/.test(normalized)) return normalized;
  if (normalized === "enter" || normalized === "tab" || normalized === "backspace") {
    return normalized;
  }
  if (normalized === "delete" || normalized === "home" || normalized === "end") {
    return normalized;
  }
  if (normalized === "insert") return normalized;
  if (normalized === "pageup" || normalized === "pagedown") return normalized;
  return null;
}

export function keybindingFromKeyboardEvent(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"> &
    Partial<Pick<KeyboardEvent, "getModifierState">>,
  platform: string,
  options?: {
    readonly layoutCharacter?: boolean;
  },
): string | null {
  // AltGr text can look like a plain letter or Ctrl+Alt chord that will never match this press.
  if (createKeybindingShortcutMatcher(event, platform).keys.size === 0) return null;
  const key = options?.layoutCharacter
    ? recordedLayoutShortcutKey(event, platform)
    : shortcutKeyFromEvent(event, platform);
  // Matching resolves a dead letter key (US Mac Option+E) to its letter.
  const deadLetter =
    key === "dead" && (event.altKey || event.metaKey || event.ctrlKey)
      ? event.code.match(/^Key([A-Z])$/)?.[1]
      : undefined;
  const keyToken = normalizeShortcutKeyToken(deadLetter ?? key);
  if (!keyToken) return null;

  const parts: string[] = [];
  if (isMacPlatform(platform)) {
    if (event.metaKey) parts.push("mod");
    if (event.ctrlKey) parts.push("ctrl");
  } else {
    if (event.ctrlKey) parts.push("mod");
    if (event.metaKey) parts.push("meta");
  }
  if (event.altKey) parts.push("alt");
  if (event.shiftKey) parts.push("shift");
  parts.push(keyToken);
  return parts.join("+");
}
