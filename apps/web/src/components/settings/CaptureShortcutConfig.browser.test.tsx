import {
  DEFAULT_CLIENT_SETTINGS,
  type DesktopCaptureConfigPreview,
  type DesktopSnapShotState,
} from "@t3tools/contracts";

import { expect, it, rs } from "@rstest/core";

import { act, render } from "../../../test/render";

const bridge = rs.hoisted(() => ({
  previewSnapShotConfig: rs.fn(),
  applySnapShotConfig: rs.fn(),
  setSnapShotShortcutSuppressed: rs.fn(),
}));
const toast = rs.hoisted(() => rs.fn());
rs.mock(import("../../lib/desktopSnapShot"), () => ({
  ...actualLibDesktopSnapShot,
  getDesktopSnapShotBridge: () => bridge as never,
}));
rs.mock(import("../ui/toast"), () => {
  const actual = {
    ToastProvider: actualToastProvider,
    toastManager: actualToastManager,
    AnchoredToastProvider: actualAnchoredToastProvider,
    anchoredToastManager: actualAnchoredToastManager,
    stackedThreadToast: actualStackedThreadToast,
  };
  return { ...actual, toastManager: { ...actual.toastManager, add: toast } };
});

import { CaptureShortcutConfig } from "./CaptureShortcutConfig";
import * as actualLibDesktopSnapShot from "../../lib/desktopSnapShot" with {
  rstest: "importActual",
};
import {
  ToastProvider as actualToastProvider,
  toastManager as actualToastManager,
  AnchoredToastProvider as actualAnchoredToastProvider,
  anchoredToastManager as actualAnchoredToastManager,
  stackedThreadToast as actualStackedThreadToast,
} from "../ui/toast" with { rstest: "importActual" };
import { asLocator, pressKeys } from "../../../test/browserActions";

const preview: DesktopCaptureConfigPreview = {
  id: "approved-snapshot",
  path: "/config/niri/config.kdl",
  resolvedPath: "/config/niri/config.kdl",
  before: "binds {\n}\n",
  after: 'binds {\n    Ctrl+Shift+2 { spawn "gdbus"; }\n}\n',
  shortcut: "Ctrl+Shift+2",
  operation: "install",
};
const complete = rs.fn<() => Promise<void>>();

function setup() {
  const platform = rs.spyOn(navigator, "platform", "get").mockReturnValue("Linux");
  bridge.setSnapShotShortcutSuppressed.mockReset().mockResolvedValue(undefined);
  bridge.previewSnapShotConfig.mockReset().mockResolvedValue(preview);
  bridge.applySnapShotConfig
    .mockReset()
    .mockResolvedValue({ backupPath: "/config/backup", warning: null });
  complete.mockReset().mockResolvedValue(undefined);
  toast.mockClear();
  return { [Symbol.dispose]: () => platform.mockRestore() };
}

async function renderConfig(desktop: "niri" | "hyprland" = "niri") {
  const state: DesktopSnapShotState = {
    mode: "portal",
    linuxBackend: desktop,
    shortcut: DEFAULT_CLIENT_SETTINGS.snapShotShortcut,
    shortcutRegistered: false,
    shortcutActionRegistered: true,
    shortcutMessage: null,
    message: null,
    shortcutConfigPath: preview.path,
    shortcutBinding: "manual binding",
  };
  const screen = await render(<CaptureShortcutConfig state={state} onComplete={complete} />);
  const { container } = screen;
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((element) => element.textContent === label);
  const recorder = () => container.querySelector<HTMLButtonElement>("button[aria-pressed]")!;
  return Object.assign(screen, {
    button,
    recorder,
    diff: () => container.querySelector('[aria-label="Shortcut changes"]'),
    alert: () => container.querySelector('[role="alert"]'),
    advanced: () => container.querySelector("details")!,
    async click(label: string) {
      const target = button(label);
      expect(target, `button ${label}`).toBeDefined();
      await act(async () => target!.click());
    },
    async recordKeys(keys: string) {
      await asLocator(recorder()).click();
      await pressKeys(keys);
    },
  });
}

it.each(["niri"] as const)(
  "shows the fallback before review and requires separate read and write approval on %s",
  async (desktop) => {
    using _env = setup();
    await using screen = await renderConfig(desktop);
    expect(screen.recorder().getAttribute("aria-label")).toBe(
      "Record snapshot shortcut, currently Ctrl+Shift+2",
    );
    await expect.element(screen.recorder()).not.toHaveAttribute("data-keybinding-capture");
    await asLocator(screen.recorder()).click();
    await expect.element(screen.recorder()).toHaveAttribute("data-keybinding-capture", "");
    await pressKeys("{Escape}");
    await expect.element(screen.recorder()).not.toHaveAttribute("data-keybinding-capture");
    expect(screen.advanced().textContent).toContain("manual binding");
    expect(bridge.previewSnapShotConfig).not.toHaveBeenCalled();
    await screen.click("Review changes");
    expect(screen.recorder().getAttribute("aria-label")).toBe(
      "Record snapshot shortcut, currently Ctrl+Shift+2",
    );
    expect(bridge.applySnapShotConfig).not.toHaveBeenCalled();
    expect(screen.diff()).not.toBeNull();
    await screen.click("Save shortcut");
    expect(bridge.applySnapShotConfig).toHaveBeenCalledExactlyOnceWith(preview.id);
    expect(complete).toHaveBeenCalledOnce();
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: "success" }));
  },
);
