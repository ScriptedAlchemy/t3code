import { describe, expect, it } from "@rstest/core";
import { mSource } from "gt-i18n";
import type { KeybindingCommand, KeybindingRule } from "@t3tools/contracts/keybindings";
import {
  compileResolvedKeybindingsConfig,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";

import {
  buildKeybindingRows,
  keybindingRowActions,
  keybindingRowSaveInput,
  keybindingRowTarget,
  keybindingWhenForNewKey,
  resetKeybindingInput,
  unassignKeybindingInput,
  type KeybindingRow,
} from "./keybindingSettings.ts";

const rowsFor = (overrides: ReadonlyArray<KeybindingRule>) =>
  buildKeybindingRows(mergeWithDefaultKeybindings(compileResolvedKeybindingsConfig(overrides)), {
    useMetaForMod: true,
    resolve: mSource,
  });
const rowFor = (rows: ReadonlyArray<KeybindingRow>, command: string) => {
  const row = rows.find((candidate) => candidate.command === command);
  if (!row) throw new Error(`No row for ${command}`);
  return row;
};

describe("keybinding settings", () => {
  it("unassigns a default, resets it, and saves an edit in place of the rule it shows", () => {
    const row = rowFor(rowsFor([]), "commandPalette.toggle");
    expect(row.source).toBe("Default");
    expect(keybindingRowActions(row)).toEqual({
      canReset: false,
      canUnassign: true,
      canRemove: false,
    });
    const unassign = unassignKeybindingInput(row)!;
    expect(unassign).toMatchObject({ command: "commandPalette.toggle", when: "false" });
    expect(unassign.replace).toEqual(keybindingRowTarget(row));
    expect(row.when).toBe("!terminalFocus");

    const edited = keybindingRowSaveInput(row, { key: "mod+shift+p", when: "" });
    expect(edited).toEqual({
      command: "commandPalette.toggle",
      key: "mod+shift+p",
      replace: { command: row.command, key: row.key, when: "!terminalFocus" },
    });
    expect(keybindingRowSaveInput(row, { key: "mod+shift+p", when: "" }, true)).toEqual({
      command: "commandPalette.toggle",
      key: "mod+shift+p",
    });
  });

  it("offers a changed default its reset and an unassigned one its condition back", () => {
    const custom = rowFor(
      rowsFor([{ key: "mod+shift+p", command: "commandPalette.toggle" }]).filter(
        (row) => row.key === "mod+shift+p",
      ),
      "commandPalette.toggle",
    );
    expect(custom.source).toBe("Custom");
    expect(keybindingRowActions(custom)).toEqual({
      canReset: true,
      canUnassign: false,
      canRemove: true,
    });
    expect(resetKeybindingInput(custom)).toMatchObject({
      command: "commandPalette.toggle",
      replace: { command: "commandPalette.toggle", key: "mod+shift+p" },
    });

    const unassigned: KeybindingRow = {
      ...custom,
      isUnassigned: true,
      defaultWhen: "!terminalFocus",
    };
    expect(keybindingWhenForNewKey(unassigned, "false")).toBe("!terminalFocus");
    expect(keybindingWhenForNewKey(custom, "false")).toBe("false");
  });

  it("lists commands with no shortcut and names collisions by command", () => {
    const rows = rowsFor([]);
    const unbound = rows.find((row) => row.binding === null);
    expect(unbound?.isUnassigned).toBe(true);

    const paletteKey = rowFor(rows, "commandPalette.toggle").key;
    const stop = rowsFor([{ key: paletteKey, command: "thread.stop" }]).find(
      (row) => row.command === ("thread.stop" as KeybindingCommand) && row.key === paletteKey,
    );
    expect(stop?.conflicts).toContain("Command Palette: Toggle");
  });
});
