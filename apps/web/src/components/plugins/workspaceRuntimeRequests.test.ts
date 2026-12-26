import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, NodeId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RuntimeRequest } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, rs } from "@rstest/core";

import {
  focusRuntimeRequest,
  pageRequestDestination,
  requestDestination,
  type RuntimeRequestFocusController,
} from "./workspaceRuntimeRequests";

const mainWindow = {} as Window;
const popoutWindow = {} as Window;

const target = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("request-owner"));
const request: OrchestrationV2RuntimeRequest = {
  id: RuntimeRequestId.make("approval"),
  nodeId: NodeId.make("command"),
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "command",
  status: "pending",
  responseCapability: { type: "not_resumable", reason: "Provider session ended" },
  createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00Z"),
  resolvedAt: null,
};

function setupFocus() {
  const controller = new AbortController();
  const document = {} as Document;
  const window = { document } as Window;
  const destination = { window, otherWindow: false, inPanel: false };
  const focus = rs.fn<RuntimeRequestFocusController>();
  rs.stubGlobal("CSS", { escape: (value: string) => value });
  return {
    input: {
      target,
      request,
      destination,
      focus,
      signal: controller.signal,
      open: rs.fn(),
      onUnavailable: rs.fn(),
    },
    controller,
    lifecycle: () => focus.mock.calls[0]![2],
    [Symbol.dispose]() {
      controller.abort();
      rs.unstubAllGlobals();
    },
  };
}

describe("runtime request destination", () => {
  it("uses the originating window for its own thread even if the thread has a pop-out", () => {
    expect(
      requestDestination({ ownThread: true, popout: popoutWindow, view: mainWindow, mainWindow }),
    ).toEqual({ window: mainWindow, otherWindow: false, inPanel: false });
  });

  it("routes another thread from a pop-out to the main window", () => {
    expect(
      requestDestination({ ownThread: false, popout: undefined, view: popoutWindow, mainWindow }),
    ).toEqual({ window: mainWindow, otherWindow: true, inPanel: false });
  });

  it("routes another thread from the main window to its existing pop-out", () => {
    expect(
      requestDestination({ ownThread: false, popout: popoutWindow, view: mainWindow, mainWindow }),
    ).toEqual({ window: popoutWindow, otherWindow: true, inPanel: false });
  });

  it("uses the workspace panel for another thread without a pop-out in the main window", () => {
    expect(
      requestDestination({ ownThread: false, popout: undefined, view: mainWindow, mainWindow }),
    ).toEqual({ window: mainWindow, otherWindow: false, inPanel: true });
  });
});

describe("project page request destination", () => {
  it("opens another thread in the page's window by route, outside any panel", () => {
    expect(pageRequestDestination({ popout: undefined, view: mainWindow })).toEqual({
      window: mainWindow,
      otherWindow: false,
      inPanel: false,
    });
  });

  it("opens a popped-out thread in its window and keeps the page's focus", () => {
    expect(pageRequestDestination({ popout: popoutWindow, view: mainWindow })).toEqual({
      window: popoutWindow,
      otherWindow: true,
      inPanel: false,
    });
  });
});

describe("runtime request focus", () => {
  it("waits for an asynchronous route and refuses if the request resolves during the transition", async () => {
    using fixture = setupFocus();
    const route = Promise.withResolvers<void>();
    let pending = true;
    const result = focusRuntimeRequest({
      ...fixture.input,
      open: () => route.promise,
      isAvailable: () => pending,
    });
    expect(fixture.input.focus).not.toHaveBeenCalled();
    pending = false;
    route.resolve();
    await expect(result).resolves.toEqual({ status: "refused", reason: "unavailable" });
    expect(fixture.input.focus).not.toHaveBeenCalled();
  });

  it("completes cross-window focus without returning focus to the origin", async () => {
    using fixture = setupFocus();
    const destination = requestDestination({
      ownThread: false,
      popout: undefined,
      view: popoutWindow,
      mainWindow: fixture.input.destination.window,
    });
    const result = focusRuntimeRequest({ ...fixture.input, destination, isAvailable: () => true });
    const lifecycle = fixture.lifecycle();
    expect(fixture.input.focus.mock.calls[0]![1]).toBe(destination.window.document);
    expect(lifecycle.isAvailable()).toBe(true);
    lifecycle.onSettled("focused");
    await expect(result).resolves.toEqual({ status: "completed", returnFocus: false });
    expect(lifecycle.isAvailable()).toBe(false);
    expect(fixture.input.onUnavailable).not.toHaveBeenCalled();
  });

  it("refuses a request that resolves while its destination is mounting", async () => {
    using fixture = setupFocus();
    let pending = true;
    const result = focusRuntimeRequest({ ...fixture.input, isAvailable: () => pending });
    pending = false;
    const lifecycle = fixture.lifecycle();
    expect(lifecycle.isAvailable()).toBe(false);
    lifecycle.onSettled("unavailable");
    await expect(result).resolves.toEqual({ status: "refused", reason: "unavailable" });
    expect(fixture.input.onUnavailable).toHaveBeenCalledOnce();
  });

  it("refuses focus after the host stops being current", async () => {
    using fixture = setupFocus();
    let current = true;
    const result = focusRuntimeRequest({
      ...fixture.input,
      isCurrent: () => current,
      isAvailable: () => true,
    });
    current = false;
    const lifecycle = fixture.lifecycle();
    expect(lifecycle.isAvailable()).toBe(false);
    lifecycle.onSettled("focused");
    await expect(result).resolves.toEqual({ status: "refused", reason: "inactive" });
    expect(fixture.input.onUnavailable).not.toHaveBeenCalled();
  });

  it("removes the abort listener and ignores late focus results after cancellation", async () => {
    using fixture = setupFocus();
    const { signal } = fixture.input;
    using addListener = rs.spyOn(signal, "addEventListener");
    using removeListener = rs.spyOn(signal, "removeEventListener");
    const result = focusRuntimeRequest({ ...fixture.input, isAvailable: () => true });
    expect(addListener).toHaveBeenCalledOnce();
    const listener = addListener.mock.calls[0]![1];
    fixture.controller.abort();
    await expect(result).resolves.toEqual({ status: "refused", reason: "inactive" });
    expect(removeListener).toHaveBeenCalledExactlyOnceWith("abort", listener);
    const lifecycle = fixture.lifecycle();
    expect(lifecycle.isAvailable()).toBe(false);
    lifecycle.onSettled("unavailable");
    lifecycle.onSettled("focused");
    expect(fixture.input.onUnavailable).not.toHaveBeenCalled();
  });

  it("refuses when the host cannot open the destination", async () => {
    using fixture = setupFocus();
    const result = focusRuntimeRequest({
      ...fixture.input,
      open: () => false,
      isAvailable: () => true,
    });
    await expect(result).resolves.toEqual({ status: "refused", reason: "unavailable" });
    expect(fixture.input.focus).not.toHaveBeenCalled();
    expect(fixture.input.onUnavailable).toHaveBeenCalledOnce();
  });
});
