import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";

const { closeDevTools, closeTab, createTab, stopBrowserRecording } = rs.hoisted(() => ({
  closeDevTools: rs.fn(async () => undefined),
  closeTab: rs.fn<(tabId: string) => Promise<void>>(async () => undefined),
  createTab: rs.fn<() => Promise<void>>(),
  stopBrowserRecording: rs.fn(async () => null),
}));

rs.mock("~/components/preview/previewBridge", () => ({
  previewBridge: { closeDevTools, closeTab, createTab, openDevTools: async () => undefined },
}));

rs.mock("./browserRecording", () => ({
  stopBrowserRecording,
}));

import { acquireDesktopTab, toggleDesktopTabDevTools } from "./desktopTabLifetime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentShell } from "~/state/shell";
import { environmentThreadShells } from "~/state/threads";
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

  it("closes DevTools for a removed thread but not for one whose row is only unlisted", async () => {
    const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("subagent") };
    const shell = Atom.make<object | null>({ archivedAt: null, settledOverride: null });
    const state = Atom.make({ removedAt: new Map<ThreadId, number>() });
    rs.spyOn(environmentThreadShells, "quietThreadShellAtom").mockReturnValue(shell as never);
    rs.spyOn(environmentShell, "stateValueAtom").mockReturnValue(state as never);
    await toggleDesktopTabDevTools(ref, "tab-devtools");

    appAtomRegistry.set(shell, null);
    expect(closeDevTools).not.toHaveBeenCalled();

    appAtomRegistry.set(state, { removedAt: new Map([[ref.threadId, 1]]) });
    await rs.waitFor(() => expect(closeDevTools).toHaveBeenCalledWith("tab-devtools"));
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
