import * as Schema from "effect/Schema";

export const UiCommandShortcut = Schema.Struct({
  code: Schema.String.check(Schema.isPattern(/^(?:Key[A-Z]|Digit[0-9])$/)),
  shift: Schema.Boolean,
  alt: Schema.Boolean,
});
export type UiCommandShortcut = typeof UiCommandShortcut.Type;

export const uiCommandFields = {
  kind: Schema.Literal("command"),
  title: Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty(), Schema.isMaxLength(120)),
  scope: Schema.Literals(["environment", "project", "thread", "composer"]),
  searchTerms: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(100))).check(Schema.isMaxLength(24)),
  ),
  shortcut: Schema.optionalKey(UiCommandShortcut),
};

export function uiCommandShortcutKey(shortcut: UiCommandShortcut): string {
  return `${shortcut.code}:${Number(shortcut.shift)}:${Number(shortcut.alt)}`;
}

export function matchesUiCommandShortcut(
  shortcut: UiCommandShortcut,
  event: {
    readonly code: string;
    readonly ctrlKey: boolean;
    readonly metaKey: boolean;
    readonly shiftKey: boolean;
    readonly altKey: boolean;
  },
  applePlatform: boolean,
): boolean {
  return (
    event.code === shortcut.code &&
    (applePlatform ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) &&
    event.shiftKey === shortcut.shift &&
    event.altKey === shortcut.alt
  );
}
