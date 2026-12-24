import { expect, it, rs } from "@rstest/core";
import { page } from "@rstest/browser";

import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { act, render } from "../../../test/render";
import { VoiceInputSetup } from "./VoiceInputSetup";

function wizard(open: boolean) {
  return (
    <VoiceInputSetup
      open={open}
      step={1}
      environmentId={null}
      status={null}
      model={null}
      language={null}
      downloading={false}
      error={null}
      onOpenChange={() => {}}
      onRetryCatalog={null}
      onDownload={() => {}}
      onCancelDownload={() => {}}
      onStartRecording={() => {}}
    />
  );
}

it.each([
  {
    name: "a saved microphone",
    settings: {
      voiceMicrophone: "",
      voiceMicrophones: [
        { kind: "device" as const, deviceId: "usb-mic-1", label: "USB Mic" },
        { kind: "default" as const },
      ],
    },
    pendingLabel: "USB Mic",
  },
] as const)(
  "keeps $name selectable before device ids are known",
  async ({ settings, pendingLabel }) => {
    const previous = getClientSettings();
    using cleanup = new DisposableStack();
    cleanup.defer(() => __setClientSettingsForTests(previous));
    __setClientSettingsForTests({ ...previous, ...settings });

    const pending = Promise.withResolvers<MediaDeviceInfo[]>();
    const mediaDevices = navigator.mediaDevices;
    using enumeration = rs
      .spyOn(mediaDevices, "enumerateDevices")
      .mockReturnValueOnce(pending.promise);

    await using _screen = await render(wizard(true));
    const picker = page.getByRole("combobox", { name: "Microphone", exact: true });
    const unplugged = page.getByText("That microphone is unplugged. Pick another one.");

    await expect.element(picker).toBeDisabled();
    await expect.element(picker).toContainText(pendingLabel);
    await expect.element(unplugged).not.toBeAttached();

    await act(async () => {
      pending.resolve([
        { deviceId: "", label: "", groupId: "", kind: "audioinput" } as MediaDeviceInfo,
      ]);
    });
    await expect.element(picker).toBeEnabled();
    await expect.element(picker).toContainText(pendingLabel);
    await expect.element(unplugged).not.toBeAttached();

    await picker.click();
    const savedOption = page.getByRole("option", { name: pendingLabel, exact: true });
    await expect.element(savedOption).toBeVisible();
    await expect.element(savedOption).toHaveAttribute("aria-selected", "true");
    await savedOption.click();
    await expect.element(savedOption).not.toBeAttached();
    await expect.element(picker).toContainText(pendingLabel);

    enumeration.mockResolvedValueOnce([
      {
        deviceId: "usb-mic-1",
        label: "USB Mic (Live)",
        groupId: "usb",
        kind: "audioinput",
      } as MediaDeviceInfo,
    ]);
    await act(async () => {
      mediaDevices.dispatchEvent(new Event("devicechange"));
    });
    await expect.element(picker).toContainText("USB Mic (Live)");
    await expect.element(unplugged).not.toBeAttached();

    enumeration.mockResolvedValueOnce([
      {
        deviceId: "built-in",
        label: "Built-in Mic",
        groupId: "built-in",
        kind: "audioinput",
      } as MediaDeviceInfo,
    ]);
    await act(async () => {
      mediaDevices.dispatchEvent(new Event("devicechange"));
    });
    await expect.element(picker).toContainText("System default");
    await expect.element(unplugged).not.toBeAttached();
  },
);
