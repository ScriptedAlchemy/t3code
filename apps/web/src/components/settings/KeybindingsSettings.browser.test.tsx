import "~/index.css";

import { RegistryProvider } from "@effect/atom-react";
import { expect, it, rs } from "@rstest/core";

import { render } from "../../../test/render";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import * as atomCommands from "../../state/use-atom-command";

rs.mock(import("../../state/session"), () => ({
  ...actualStateSession,
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: ((environments: ReadonlyArray<{ environmentId: string }>) =>
    new Set(environments.map(({ environmentId }) => environmentId))) as never,
  readEnvironmentScope: () => true,
}));
rs.mock(import("../../state/use-atom-command"), () => ({
  ...actualStateUseAtomCommand,
  useAtomCommand: rs.fn(() => rs.fn()) as never,
}));
rs.mock(import("./SettingsScopeContext"), () => ({
  ...actualSettingsScopeContext,
  useSettingsScope: (() => {
    const environment = {
      environmentId: "env",
      label: "Build workstation",
      serverConfig: {
        keybindings: compileResolvedKeybindingsConfig([
          { command: "composer.sendBackground", key: "mod+alt+enter", when: "false" },
        ]),
        keybindingsConfigPath: null,
        availableEditors: [],
      },
    };
    return {
      scope: { kind: "environment" },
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
  const logic = actualKeybindingsSettingsLogic;
  return {
    ...logic,
    buildKeybindingRows: (...args) =>
      logic.buildKeybindingRows(...args).filter((row) => shownCommands.has(row.command)),
  };
});
import { KeybindingsSettingsPanel } from "./KeybindingsSettings";
import * as actualStateSession from "../../state/session" with { rstest: "importActual" };
import * as actualStateUseAtomCommand from "../../state/use-atom-command" with {
  rstest: "importActual",
};
import * as actualSettingsScopeContext from "./SettingsScopeContext" with {
  rstest: "importActual",
};
import * as actualKeybindingsSettingsLogic from "./KeybindingsSettings.logic" with {
  rstest: "importActual",
};
import { pressKeys, typeKeys } from "../../../test/browserActions";

it("unassigns a default shortcut and restores its condition when one is assigned again", async () => {
  const mutate = rs.fn(async () => ({ _tag: "Success", value: [] }));
  await rs.mocked(atomCommands.useAtomCommand).withImplementation(
    () => mutate as never,
    async () => {
      await using screen = await render(<KeybindingsSettingsPanel />);

      await screen.getByRole("button", { name: "Actions for Sidebar: Toggle" }).click();
      await screen.getByRole("menuitem", { name: "Unassign" }).click();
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
      const save = screen.getByRole("button", { name: "Save" });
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
      await screen.getByRole("button", { name: "Save" }).click();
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
  const expression = screen.getByRole("textbox", { name: "When expression" });

  await whenTrigger.click();
  await typeKeys(expression, "terminalFocus");
  await typeKeys(expression, " &&");
  await expect.element(screen.getByRole("button", { name: "Save" })).toBeDisabled();

  await pressKeys("{Escape}");
  await whenTrigger.click();

  await expect.element(expression).toHaveValue("terminalFocus");
  await expect.element(screen.getByRole("button", { name: "Save" })).toBeEnabled();
});
