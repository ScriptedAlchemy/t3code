import { page } from "@rstest/browser";
import "~/index.css";

import { RegistryProvider } from "@effect/atom-react";
import { expect, it, rs } from "@rstest/core";

import { render } from "../../../test/render";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import * as atomCommands from "../../state/use-atom-command";

rs.mock(import("../../state/session"), () => ({
  ...rs.requireActual<typeof import("../../state/session")>("../../state/session"),
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: ((environments: ReadonlyArray<{ environmentId: string }>) =>
    new Set(environments.map(({ environmentId }) => environmentId))) as never,
  readEnvironmentScope: () => true,
}));
rs.mock(import("../../state/use-atom-command"), () => ({
  ...rs.requireActual<typeof import("../../state/use-atom-command")>(
    "../../state/use-atom-command",
  ),
  useAtomCommand: rs.fn(() => rs.fn()) as never,
}));
const settingsScope = rs.hoisted(() => ({ kind: "environment" }));
rs.mock(import("./SettingsScopeContext"), () => ({
  ...rs.requireActual<typeof import("./SettingsScopeContext")>("./SettingsScopeContext"),
  useSettingsScope: (() => {
    const environment = {
      environmentId: "env",
      label: "Build workstation",
      serverConfig: {
        issues: [],
        keybindings: compileResolvedKeybindingsConfig([
          { command: "composer.sendBackground", key: "mod+alt+enter", when: "false" },
        ]),
        keybindingsConfigPath: null,
        availableEditors: [],
      },
    };
    return {
      scope: { kind: settingsScope.kind, members: [] },
      environment,
      environments: [environment],
      connectedEnvironments: [environment],
      targets: [],
      target: null,
    };
  }) as never,
}));
// Mounting every default row takes seconds on a loaded CI runner and timed these tests out.
const shownCommands = new Set([
  "sidebar.toggle",
  "composer.sendBackground",
  "chat.citeSelection",
  "terminal.toggle",
]);
rs.mock(import("./KeybindingsSettings.logic"), () => {
  const logic = rs.requireActual<typeof import("./KeybindingsSettings.logic")>(
    "./KeybindingsSettings.logic",
  );
  return {
    ...logic,
    buildKeybindingRows: (...args) =>
      logic.buildKeybindingRows(...args).filter((row) => shownCommands.has(row.command)),
  };
});
import { KeybindingsSettingsPanel } from "./KeybindingsSettings";

import { pressKeys, typeKeys } from "../../../test/browserActions";

it("unassigns a default shortcut and restores its condition when one is assigned again", async () => {
  const mutate = rs.fn(async () => ({ _tag: "Success", value: [] }));
  await rs.mocked(atomCommands.useAtomCommand).withImplementation(
    () => mutate as never,
    async () => {
      await using screen = await render(<KeybindingsSettingsPanel />);

      await screen.getByRole("button", { name: "Actions for Sidebar: Toggle" }).click();
      await page.getByRole("menuitem", { name: "Unassign" }).click();
      expect(mutate).toHaveBeenLastCalledWith({
        environmentId: "env",
        input: {
          command: "sidebar.toggle",
          key: "mod+b",
          when: "false",
          replace: { command: "sidebar.toggle", key: "mod+b" },
        },
      });

      const unassigned = screen.getByRole("button", {
        name: "Edit shortcut for Composer: Start in Background: Unassigned",
      });
      const save = page.getByRole("button", { name: "Save", exact: true });
      await unassigned.click();
      await pressKeys("{Control>}{Alt>}j{/Alt}{/Control}");
      await expect.element(save).toBeVisible();
      await pressKeys("{Escape}");
      await expect.element(save).not.toBeAttached();

      await unassigned.click();
      await pressKeys("{Control>}{Alt>}j{/Alt}{/Control}");
      await save.click();
      expect(mutate).toHaveBeenLastCalledWith({
        environmentId: "env",
        input: expect.objectContaining({
          command: "composer.sendBackground",
          when: "composerFocus && draftThreadRoute",
          replace: { command: "composer.sendBackground", key: "mod+alt+enter", when: "false" },
        }),
      });
    },
  );
});

it("keeps environment-wide keybindings read-only while a project is selected", async () => {
  settingsScope.kind = "project";
  try {
    await using screen = await render(<KeybindingsSettingsPanel />);

    await expect.element(screen.getByRole("button", { name: "Add keybinding" })).toBeDisabled();
    await expect
      .element(screen.getByText("Environment-wide setting. Select All projects to change it."))
      .toBeVisible();
  } finally {
    settingsScope.kind = "environment";
  }
});

it("finds a command with no shortcut in search and assigns one", async () => {
  const mutate = rs.fn(async () => ({ _tag: "Success", value: [] }));
  await rs.mocked(atomCommands.useAtomCommand).withImplementation(
    () => mutate as never,
    async () => {
      await using screen = await render(<KeybindingsSettingsPanel />);

      await typeKeys(screen.getByRole("searchbox", { name: "Search keybindings" }), "cite");
      await screen
        .getByRole("button", { name: "Edit shortcut for Chat: Cite Selection: Unassigned" })
        .click();
      await pressKeys("{Control>}{Alt>}j{/Alt}{/Control}");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      expect(mutate).toHaveBeenLastCalledWith({
        environmentId: "env",
        input: { command: "chat.citeSelection", key: expect.any(String) },
      });
    },
  );
});

it("re-enables Save when a When editor closes on an expression it could not parse", async () => {
  await using screen = await render(
    <RegistryProvider>
      <KeybindingsSettingsPanel />
    </RegistryProvider>,
  );
  const whenTrigger = screen.getByRole("button", { name: "Edit when clause for Terminal: Toggle" });
  const expression = page.getByRole("textbox", { name: "When expression" });

  await whenTrigger.click();
  await typeKeys(expression, "terminalFocus");
  await typeKeys(expression, " &&");
  await expect.element(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();

  await pressKeys("{Escape}");
  await whenTrigger.click();

  await expect.element(expression).toHaveValue("terminalFocus");
  await expect.element(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
});

it("adds a condition row that changes nothing until a variable is picked", async () => {
  await using screen = await render(
    <RegistryProvider>
      <KeybindingsSettingsPanel />
    </RegistryProvider>,
  );
  const expression = page.getByRole("textbox", { name: "When expression" });

  await screen.getByRole("button", { name: "Edit when clause for Terminal: Toggle" }).click();
  await typeKeys(expression, "!terminalFocus");
  await page.getByRole("button", { name: "Condition" }).first().click();

  await expect.element(expression).toHaveValue("!terminalFocus");
  await expect.element(page.getByRole("button", { name: "Negate condition" })).toBeVisible();

  await page.getByRole("combobox").last().click();
  await page.getByRole("option", { name: "terminalOpen" }).click();

  await expect.element(expression).toHaveValue("!terminalFocus && terminalOpen");
});
