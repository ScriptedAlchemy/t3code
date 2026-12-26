import { act, render, type Screen } from "../../test/render";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProjectScript } from "@t3tools/contracts/project";
import { StrictMode } from "react";
import { describe, expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";
import { isMacPlatform } from "~/lib/utils";

rs.mock(import("~/state/session"), () => ({
  ...rs.requireActual<typeof import("~/state/session")>("~/state/session"),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));

import {
  EMPTY_PROJECT_SCRIPT_INPUT,
  ProjectScriptEditorDialog,
  type ProjectScriptEditorRequest,
} from "./projectScriptEditor";

import { pressKeys, accessibleName } from "../../test/browserActions";
import { within } from "@testing-library/dom";

const onSubmit = rs.fn<Parameters<typeof ProjectScriptEditorDialog>[0]["onSubmit"]>();
const onClose = rs.fn();
const onDelete = rs.fn();

const open = (screen: Screen, nextRequest: ProjectScriptEditorRequest) =>
  screen.rerender(
    <StrictMode>
      <ProjectScriptEditorDialog
        environmentId={EnvironmentId.make("test")}
        request={nextRequest}
        scripts={[]}
        onSubmit={onSubmit}
        onClose={onClose}
        onDelete={onDelete}
      />
    </StrictMode>,
  );

function setup() {
  onSubmit.mockReset();
  onClose.mockReset();
  onDelete.mockReset();
}

describe("project action editor keybinding capture", () => {
  it("captures modified shortcuts, clears on bare Backspace/Delete, ignores IME composition, and lets bare Escape close", async () => {
    setup();
    await using screen = await render(null);
    await open(screen, { scriptId: null, initial: EMPTY_PROJECT_SCRIPT_INPUT });
    await expect.element(page.getByRole("dialog")).toBeVisible();

    const field = page.getByLabel("Keybinding");
    await expect.element(field).toHaveAttribute("data-keybinding-capture", "");
    await field.click();
    await expect.element(field).toBeFocused();

    const mod = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    await pressKeys(`{${mod}>}{Backspace}{/${mod}}`);
    await expect.element(field).toHaveValue("mod+backspace");
    await pressKeys("{Backspace}");
    await expect.element(field).toHaveValue("");

    await pressKeys("{Alt>}{Delete}{/Alt}");
    await expect.element(field).toHaveValue("alt+delete");
    await pressKeys("{Delete}");
    await expect.element(field).toHaveValue("");

    const metaKey = mod === "Meta";
    for (const [key, code, expected] of [
      ["л", "KeyK", "mod+k"],
      ["#", "Backslash", "mod+#"],
    ] as const) {
      const keydown = new KeyboardEvent("keydown", {
        key,
        code,
        metaKey,
        ctrlKey: !metaKey,
        bubbles: true,
      });
      await act(() => {
        within(document.body).getByLabelText("Keybinding", { exact: false }).dispatchEvent(keydown);
      });
      await expect.element(field).toHaveValue(expected);
    }

    await pressKeys("{Shift>}{Escape}{/Shift}");
    await expect.element(field).toHaveValue("shift+esc");
    expect(onClose).not.toHaveBeenCalled();

    for (const composition of [
      { key: "a", isComposing: true },
      { key: "a", isComposing: false, keyCode: 229 },
    ]) {
      const keydown = new KeyboardEvent("keydown", {
        ...composition,
        bubbles: true,
        cancelable: true,
      });
      await act(() => {
        within(document.body).getByLabelText("Keybinding", { exact: false }).dispatchEvent(keydown);
      });
      expect(keydown.defaultPrevented).toBe(false);
      await expect.element(field).toHaveValue("shift+esc");
    }

    await pressKeys("{Escape}");
    await expect.element(field).toHaveValue("shift+esc");
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("project action editor icon picker", () => {
  it("marks only the selected icon as pressed", async () => {
    setup();
    await using screen = await render(null);
    await open(screen, { scriptId: null, initial: EMPTY_PROJECT_SCRIPT_INPUT });
    const trigger = page.getByRole("button", { name: "Choose icon" });

    await trigger.click();
    await expect
      .element(page.getByRole("button", { name: "Play", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(page.getByRole("button", { name: "Build", exact: true }))
      .toHaveAttribute("aria-pressed", "false");
    await page.getByRole("button", { name: "Build", exact: true }).click();

    await trigger.click();
    await expect
      .element(page.getByRole("button", { name: "Build", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(page.getByRole("button", { name: "Play", exact: true }))
      .toHaveAttribute("aria-pressed", "false");
  });
});

describe("project action editor delete", () => {
  it("names the saved action in the delete confirmation after the name was edited", async () => {
    setup();
    await using screen = await render(null);
    await open(screen, {
      scriptId: "test",
      initial: { ...EMPTY_PROJECT_SCRIPT_INPUT, name: "Test", command: "bun test" },
    });
    await expect.element(page.getByRole("dialog")).toBeVisible();
    const nameField = page.getByLabel("Name");
    await expect.element(nameField).toHaveValue("Test");
    await nameField.fill("Lint");
    (
      within(document.body).getByRole("button", {
        name: accessibleName("Delete", true),
      }) as HTMLElement
    ).click();

    await expect.element(page.getByText('Delete action "Test"?')).toBeVisible();
  });
});

describe("project action editor removed elsewhere", () => {
  it("does not save over an action re-added elsewhere with the same name", async () => {
    setup();
    await using screen = await render(null);
    const request: ProjectScriptEditorRequest = {
      scriptId: "build",
      initial: { ...EMPTY_PROJECT_SCRIPT_INPUT, name: "Build", command: "bun run build" },
    };
    const show = (scripts: ProjectScript[]) =>
      screen.rerender(
        <StrictMode>
          <ProjectScriptEditorDialog
            environmentId={EnvironmentId.make("test")}
            request={request}
            scripts={scripts}
            onSubmit={onSubmit}
            onClose={onClose}
            onDelete={onDelete}
          />
        </StrictMode>,
      );
    const build = (command: string): ProjectScript => ({
      id: "build",
      name: "Build",
      command,
      icon: "build",
      runOnWorktreeCreate: false,
    });
    await show([build("bun run build")]);
    await expect.element(page.getByRole("dialog")).toBeVisible();
    // Another window deletes the action, then adds a new one with the same name.
    await show([]);
    await show([build("bun run build:prod")]);
    (
      within(document.body).getByRole("button", {
        name: accessibleName("Save changes", false),
      }) as HTMLElement
    ).click();

    await expect.element(page.getByRole("alert").getByText("Script not found.")).toBeVisible();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
