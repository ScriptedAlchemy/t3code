import { within } from "@testing-library/dom";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@t3tools/contracts/settings";
import { useSyncExternalStore } from "react";
import { describe, expect, it, rs } from "@rstest/core";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import { TYPOGRAPHY_ADVANCED_STORAGE_KEY } from "../../appearanceFonts";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { TypographySection } from "./TypographySettings";
import * as actualUseScopedSettings from "./useScopedSettings" with { rstest: "importActual" };
import * as actualSettingsLayout from "./settingsLayout" with { rstest: "importActual" };
import { pressKeys } from "../../../test/browserActions";
import { page } from "@rstest/browser";

const state = rs.hoisted(() => ({
  searchTargetId: null as string | null,
  settings: null as UnifiedSettings | null,
  listeners: new Set<() => void>(),
}));

rs.mock(import("./useScopedSettings"), () => ({
  ...actualUseScopedSettings,
  useScopedSettings: (() =>
    useSyncExternalStore(
      (listener) => {
        state.listeners.add(listener);
        return () => state.listeners.delete(listener);
      },
      () => state.settings ?? DEFAULT_UNIFIED_SETTINGS,
    )) as never,
  useUpdateScopedSettings: (() => (patch: Partial<UnifiedSettings>) => {
    state.settings = { ...(state.settings ?? DEFAULT_UNIFIED_SETTINGS), ...patch };
    for (const listener of state.listeners) listener();
  }) as never,
}));
// The previews mount Ghostty and Shiki, which this test does not exercise.
rs.mock(import("./SettingsFontPreviews"), () => ({
  CodeFontPreview: () => <div />,
  PromptFontPreview: () => <div />,
  TerminalFontPreview: () => <div />,
}));
rs.mock(import("./settingsLayout"), () => ({
  ...actualSettingsLayout,
  useSettingsSearchTargetId: () => state.searchTargetId,
}));

function setup(searchTargetId: string | null) {
  state.searchTargetId = searchTargetId;
  state.settings = DEFAULT_UNIFIED_SETTINGS;
  state.listeners.clear();
  removeLocalStorageItem(TYPOGRAPHY_ADVANCED_STORAGE_KEY);
  return {
    [Symbol.dispose]: () => {
      state.settings = DEFAULT_UNIFIED_SETTINGS;
      state.listeners.clear();
      removeLocalStorageItem(TYPOGRAPHY_ADVANCED_STORAGE_KEY);
    },
  };
}

async function dispatchEscape(input: HTMLElement) {
  const event = new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
  });
  let propagated = false;
  const onDocumentKeyDown = (received: KeyboardEvent) => {
    if (received === event) propagated = true;
  };
  document.addEventListener("keydown", onDocumentKeyDown);
  try {
    await act(() => input.dispatchEvent(event));
  } finally {
    document.removeEventListener("keydown", onDocumentKeyDown);
  }
  return { defaultPrevented: event.defaultPrevented, propagated };
}

describe("TypographySection", () => {
  it("trims whitespace from font family input before saving", async () => {
    using _storage = setup(null);
    await using screen = await render(<TypographySection />);
    using _timers = fakeTimers();
    const input = screen.getByRole("textbox", { name: "Interface font family" });
    const resetButton = screen.getByRole("button", { name: "Reset interface font to default" });

    const initialSettings = state.settings;
    await input.fill("   ");
    await pressKeys("{Enter}");
    await expect.element(input).toHaveValue("");
    await expect.element(resetButton).not.toBeAttached();
    expect(state.settings).toBe(initialSettings);

    await input.fill("  monospace  ");
    await pressKeys("{Enter}");
    await expect.element(input).toHaveValue("monospace");
    expect(state.settings?.fontFamilySans).toBe("monospace");

    // A debounced save of the trimmed value must not strip the space the user is typing.
    const savedSettings = state.settings;
    await pressKeys(" ");
    await act(() => rs.advanceTimersByTime(400));
    expect(state.settings).toBe(savedSettings);
    await expect.element(input).toHaveValue("monospace ");
    expect(
      await dispatchEscape(
        within(screen.container).getByRole("textbox", { name: /Interface font family/i }),
      ),
    ).toEqual({ defaultPrevented: false, propagated: true });
    await page.keyboard.tab();
    await expect.element(input).toHaveValue("monospace");

    await input.fill("  NoSuchFont  ");
    await page.keyboard.tab();
    await expect.element(input).toHaveValue("  NoSuchFont  ");
    await expect.element(input).toHaveAttribute("aria-invalid", "true");
    expect(state.settings).toBe(savedSettings);
  });
});
