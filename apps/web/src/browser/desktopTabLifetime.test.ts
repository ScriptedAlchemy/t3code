import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";

const { closeTab, createTab, stopBrowserRecording } = rs.hoisted(() => ({
  closeTab: rs.fn<(tabId: string) => Promise<void>>(async () => undefined),
  createTab: rs.fn<() => Promise<void>>(),
  stopBrowserRecording: rs.fn(async () => null),
}));

rs.mock("~/components/preview/previewBridge", () => ({
  previewBridge: { closeTab, createTab },
}));

rs.mock("./browserRecording", () => ({
  stopBrowserRecording,
}));

import { acquireDesktopTab } from "./desktopTabLifetime";
import { __setClientSettingsForTests } from "~/hooks/useSettings";

describe("desktopTabLifetime", () => {
  beforeEach(() => {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    closeTab.mockClear();
    createTab.mockClear();
    stopBrowserRecording.mockClear();
    rs.stubGlobal("window", globalThis);
  });

  afterEach(() => {
    rs.useRealTimers();
    rs.unstubAllGlobals();
    rs.restoreAllMocks();
  });

  it("waits for an in-flight close before recreating a reacquired tab", async () => {
    rs.useFakeTimers();
    let resolveClose: (() => void) | undefined;
    createTab.mockResolvedValue(undefined);
    closeTab.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveClose = resolve;
      }),
    );

    const initial = acquireDesktopTab("tab_close_reacquire");
    await initial.ready;
    initial.release();
    await rs.advanceTimersByTimeAsync(0);

    expect(closeTab).toHaveBeenCalledWith("tab_close_reacquire");

    const reacquired = acquireDesktopTab("tab_close_reacquire");
    expect(createTab).toHaveBeenCalledTimes(1);

    resolveClose?.();
    await reacquired.ready;
    expect(createTab).toHaveBeenCalledTimes(2);
  });
});
