import { describe, expect, it } from "@rstest/core";

import {
  pluginShortcutBindings,
  pluginShortcutCommand,
  pluginShortcutsBindHere,
} from "./shortcuts.ts";

interface Command {
  readonly title: string;
  readonly shortcut?: { readonly code: string; readonly shift: boolean; readonly alt: boolean };
}

const command = (title: string, code: string, shift = false, alt = false): Command => ({
  title,
  shortcut: { code, shift, alt },
});

describe("plugin shortcuts", () => {
  it("names a shortcut in the form native key capture parses", () => {
    expect(pluginShortcutCommand({ code: "KeyK", shift: true, alt: false })).toBe(
      "plugin.shortcut.k.10",
    );
    expect(pluginShortcutCommand({ code: "Digit0", shift: false, alt: true })).toBe(
      "plugin.shortcut.0.01",
    );
  });

  it("binds each unshared shortcut and never a built-in or text editing key", () => {
    const bindings = pluginShortcutBindings<Command>([
      { title: "None" },
      command("Run", "KeyK", true),
      command("Palette", "KeyK"),
      command("Copy", "KeyC"),
      command("Redo", "KeyZ", true),
      command("Paste as text", "KeyV", true),
      command("Jump", "Digit3"),
      command("Review", "KeyR", true),
      command("Inspector", "KeyI", false, true),
      command("First", "KeyJ"),
      command("Second", "KeyJ"),
      command("Zero", "Digit0"),
    ]);
    expect([...bindings].map(([key, { title }]) => [key, title])).toEqual([
      ["plugin.shortcut.k.10", "Run"],
      ["plugin.shortcut.0.00", "Zero"],
    ]);
  });

  it("leaves the Android terminal's Ctrl keys to the shell", () => {
    expect(pluginShortcutsBindHere("android", true)).toBe(false);
    expect(pluginShortcutsBindHere("android", false)).toBe(true);
    expect(pluginShortcutsBindHere("ios", true)).toBe(true);
  });
});
