import type { PreviewViewportPresetId, PreviewViewportSetting } from "@t3tools/contracts/preview";
import { useState } from "react";
import { page } from "@rstest/browser";
import { expect, it, rs } from "@rstest/core";

import { render } from "../../test/render";
import { BrowserDeviceToolbar } from "./BrowserDeviceToolbar";
import { asLocator, typeKeys } from "../../test/browserActions";
import { within } from "@testing-library/dom";

function Viewport({
  width = 1920,
  height = 1080,
  presetId,
}: {
  width?: number;
  height?: number;
  presetId?: PreviewViewportPresetId;
}) {
  const [setting, setSetting] = useState<PreviewViewportSetting>(
    presetId ? { _tag: "preset", presetId, width, height } : { _tag: "freeform", width, height },
  );
  const [aspectRatio, setAspectRatio] = useState<number | null>(width / height);
  if (setting._tag === "fill") throw new Error("Expected fixed viewport");
  return (
    <>
      <BrowserDeviceToolbar
        setting={setting}
        width={800}
        aspectRatio={aspectRatio}
        onAspectRatioChange={setAspectRatio}
        onChange={async (next) => setSetting(next)}
      />
      <output aria-label="Saved viewport">
        {setting.width} × {setting.height}
      </output>
      <button type="button">Leave toolbar</button>
    </>
  );
}

it.each([{ width: 1920, height: 1080, axis: "width", typed: "2560", expected: "2560 × 1440" }])(
  "keeps each typed $axis digit until the locked size is committed",
  async (testCase) => {
    await using screen = await render(<Viewport {...testCase} />);
    const input = screen.getByRole("spinbutton", { name: `Viewport ${testCase.axis}` });
    await asLocator(input).clear();
    await typeKeys(input, testCase.typed);
    await expect.element(input).toHaveValue(String(Number(testCase.typed)));
    await screen.getByRole("button", { name: "Leave toolbar" }).click();
    await expect
      .element(screen.getByRole("status", { name: "Saved viewport" }))
      .toHaveText(testCase.expected);
  },
);

it("keeps another client's resize when an untouched field loses focus", async () => {
  const onChange = rs.fn(async () => {});
  const toolbar = (width: number, height: number) => (
    <>
      <BrowserDeviceToolbar
        setting={{ _tag: "freeform", width, height }}
        width={800}
        aspectRatio={null}
        onAspectRatioChange={() => {}}
        onChange={onChange}
      />
      <button type="button">Leave toolbar</button>
    </>
  );
  await using screen = await render(toolbar(1280, 720));
  const input = screen.getByRole("spinbutton", { name: "Viewport width" });
  (
    within(screen.container).getByRole("spinbutton", {
      name: "Viewport width",
    }) as HTMLInputElement
  ).focus();
  await screen.rerender(toolbar(1024, 768));
  await expect.element(input).toHaveValue("1024");
  (
    within(screen.container).getByRole("button", {
      name: "Leave toolbar",
    }) as HTMLButtonElement
  ).focus();
  await expect.element(input).toHaveValue("1024");
  expect(onChange).not.toHaveBeenCalled();
});

it("applies a typed size when Enter is pressed", async () => {
  await using screen = await render(<Viewport width={1280} height={720} />);
  const input = screen.getByRole("spinbutton", { name: "Viewport width" });
  await input.fill("");
  await typeKeys(input, "1024{Enter}");
  await expect.element(input).toBeFocused();
  await expect
    .element(screen.getByRole("status", { name: "Saved viewport" }))
    .toHaveText("1024 × 576");
});

it("keeps a typed size when switching a preset to Responsive", async () => {
  await using screen = await render(<Viewport presetId="iphone-se" width={375} height={667} />);
  const input = screen.getByRole("spinbutton", { name: "Viewport width" });
  const preset = screen.getByRole("combobox", { name: "Browser device preset" });
  await input.clear();
  await typeKeys(input, "750");
  await preset.click();
  await page.getByRole("option", { name: "Responsive" }).click();
  await expect.element(preset).toContainText("Responsive");
  await expect.element(input).toHaveValue("750");
  await expect
    .element(screen.getByRole("status", { name: "Saved viewport" }))
    .toContainText("750 × 1334");
});
