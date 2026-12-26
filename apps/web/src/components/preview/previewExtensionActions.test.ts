import { PREVIEW_URL_MAX_LENGTH } from "@t3tools/contracts/preview";
import { describe, expect, it, rs } from "@rstest/core";

import {
  createPreviewExtensionActions,
  type PreviewExtensionState,
} from "./previewExtensionActions";

function fixture(renderer: PreviewExtensionState["renderer"] = "native") {
  const binding = {
    key: "environment-a/thread-a/epoch-a/tab-a/native",
    runtimeTabId: "scoped-tab-a",
    connection: {},
  };
  let state: PreviewExtensionState = {
    binding,
    renderer,
    visible: true,
    canOperate: true,
    control: "human",
    hasPage: true,
    ready: true,
  };
  const native = {
    navigate: rs.fn(async (_id: string, _url: string) => {}),
    reload: rs.fn(async (_id: string) => {}),
  };
  const stream = {
    navigate: rs.fn((_url: string) => true),
    reload: rs.fn(() => true),
    withControl: rs.fn(async (signal: AbortSignal, run: () => boolean) => !signal.aborted && run()),
  };
  const lifetime = new AbortController();
  const listeners = new Set<() => void>();
  const deniesNavigation = rs.fn((_url: string) => false);
  const onNavigate = rs.fn();
  const actions = createPreviewExtensionActions(binding, () => state, {
    native,
    streamed: () => stream,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    deniesNavigation,
    onNavigate,
  });
  return {
    actions: {
      navigate: (url: string) => actions.navigate(url, lifetime.signal),
      reload: () => actions.reload(lifetime.signal),
    },
    native,
    stream,
    deniesNavigation,
    onNavigate,
    binding,
    listeners,
    deferControl: () => {
      const grant = Promise.withResolvers<boolean>();
      stream.withControl.mockImplementationOnce(async (signal, run) => {
        const cancel = () => grant.resolve(false);
        signal.addEventListener("abort", cancel, { once: true });
        try {
          return (await grant.promise) && !signal.aborted && run();
        } finally {
          signal.removeEventListener("abort", cancel);
        }
      });
      return () => grant.resolve(true);
    },
    update: (patch: Partial<PreviewExtensionState>) => {
      state = { ...state, ...patch };
      for (const listener of listeners) listener();
    },
  };
}

describe("preview extension host actions", () => {
  it("routes absolute navigation and reload to the captured native tab", async () => {
    const f = fixture();
    expect(await f.actions.navigate("https://example.com")).toEqual({ status: "dispatched" });
    expect(f.native.navigate).toHaveBeenCalledExactlyOnceWith(
      "scoped-tab-a",
      "https://example.com/",
    );
    expect(f.onNavigate).toHaveBeenCalledExactlyOnceWith("https://example.com/");
    expect(await f.actions.reload()).toEqual({ status: "dispatched" });
    expect(f.native.reload).toHaveBeenCalledExactlyOnceWith("scoped-tab-a");
    expect(f.stream.navigate).not.toHaveBeenCalled();
    expect(f.stream.reload).not.toHaveBeenCalled();
  });

  it.each([
    "/relative",
    "//example.com",
    "http:example.com",
    "file:///tmp/a",
    "javascript:alert(1)",
    "https://example.com/\nnext",
  ])("refuses non-absolute or unsafe protocol input %s before a host call", async (url) => {
    const f = fixture();
    expect(await f.actions.navigate(url)).toEqual({ status: "refused", reason: "invalid-url" });
    expect(f.native.navigate).not.toHaveBeenCalled();
  });

  it("applies the preview URL bound before native or streamed dispatch, including URL encoding", async () => {
    const prefix = "https://example.com/";
    const urls = [
      prefix + "a".repeat(PREVIEW_URL_MAX_LENGTH - prefix.length + 1),
      prefix + "é".repeat(400),
    ];
    for (const renderer of ["native", "streamed"] as const) {
      const f = fixture(renderer);
      for (const url of urls) {
        expect(await f.actions.navigate(url)).toEqual({ status: "refused", reason: "invalid-url" });
      }
      expect(f.native.navigate).not.toHaveBeenCalled();
      expect(f.stream.navigate).not.toHaveBeenCalled();
      expect(f.onNavigate).not.toHaveBeenCalled();
    }
  });

  it("checks the current target and transport rather than the rendered snapshot", async () => {
    for (const binding of [
      null,
      { key: "another-tab", runtimeTabId: "scoped-tab-a", connection: {} },
    ]) {
      const f = fixture();
      f.update({ binding });
      expect(await f.actions.reload()).toEqual({ status: "refused", reason: "stale-target" });
      expect(f.native.reload).not.toHaveBeenCalled();
    }
    const f = fixture();
    f.update({ binding: { ...f.binding, connection: {} } });
    expect(await f.actions.navigate("https://example.com/")).toEqual({
      status: "refused",
      reason: "stale-target",
    });
    expect(f.native.navigate).not.toHaveBeenCalled();
  });

  it("refuses revoked permission, hidden views and unavailable paths", async () => {
    for (const [patch, reason] of [
      [{ canOperate: false }, "permission-denied"],
      [{ visible: false }, "inactive"],
      [{ renderer: "unavailable" }, "unavailable"],
      [{ ready: false }, "unavailable"],
    ] as const) {
      for (const renderer of ["native", "streamed"] as const) {
        const f = fixture(renderer);
        f.update(patch);
        expect(await f.actions.reload()).toEqual({ status: "refused", reason });
        expect(f.native.reload).not.toHaveBeenCalled();
        expect(f.stream.withControl).not.toHaveBeenCalled();
      }
    }
  });

  it("reports a streamed send refusal without falling back to the desktop bridge", async () => {
    const f = fixture("streamed");
    f.stream.navigate.mockReturnValue(false);
    expect(await f.actions.navigate("https://example.com/")).toEqual({
      status: "refused",
      reason: "not-controlling",
    });
    expect(f.onNavigate).not.toHaveBeenCalled();
    f.stream.navigate.mockReturnValue(true);
    expect(await f.actions.navigate("https://example.com/")).toEqual({ status: "dispatched" });
    expect(await f.actions.reload()).toEqual({ status: "dispatched" });
    f.stream.withControl.mockResolvedValueOnce(false);
    expect(await f.actions.reload()).toEqual({ status: "refused", reason: "not-controlling" });
    expect(f.stream.reload).toHaveBeenCalledTimes(1);
    expect(f.native.navigate).not.toHaveBeenCalled();
    expect(f.native.reload).not.toHaveBeenCalled();
  });

  it("runs a native toolbar action on the first click while the agent is driving", async () => {
    // The desktop bridge acts on the webContents directly, so no control lease is needed.
    const f = fixture("native");
    f.update({ control: "agent" });
    expect(await f.actions.navigate("https://example.com/")).toEqual({ status: "dispatched" });
    expect(await f.actions.reload()).toEqual({ status: "dispatched" });
    expect(f.native.navigate).toHaveBeenCalledExactlyOnceWith(
      "scoped-tab-a",
      "https://example.com/",
    );
    expect(f.stream.withControl).not.toHaveBeenCalled();
  });

  it("records navigation after the first click receives control and dispatches", async () => {
    const f = fixture("streamed");
    const grant = f.deferControl();
    const pending = f.actions.navigate("https://example.com/");
    expect(f.stream.navigate).not.toHaveBeenCalled();
    expect(f.onNavigate).not.toHaveBeenCalled();
    grant();
    expect(await pending).toEqual({ status: "dispatched" });
    expect(f.stream.navigate).toHaveBeenCalledExactlyOnceWith("https://example.com/");
    expect(f.onNavigate).toHaveBeenCalledExactlyOnceWith("https://example.com/");
    expect(f.listeners.size).toBe(0);
  });

  it.each(["native", "streamed"] as const)(
    "refuses a denied origin before using the %s route",
    async (renderer) => {
      const f = fixture(renderer);
      f.deniesNavigation.mockImplementation((url) => url === "https://blocked.example/page");
      expect(await f.actions.navigate("https://BLOCKED.example:443/page")).toEqual({
        status: "refused",
        reason: "navigation-policy",
      });
      expect(f.native.navigate).not.toHaveBeenCalled();
      expect(f.stream.withControl).not.toHaveBeenCalled();
      expect(f.onNavigate).not.toHaveBeenCalled();
    },
  );

  it("rechecks a queued destination if its selection changes before control arrives", async () => {
    const f = fixture("streamed");
    const grant = f.deferControl();
    const pending = f.actions.navigate("https://blocked.example/");
    expect(f.stream.withControl).toHaveBeenCalledOnce();
    f.deniesNavigation.mockReturnValue(true);
    grant();
    expect(await pending).toEqual({ status: "refused", reason: "navigation-policy" });
    expect(f.stream.navigate).not.toHaveBeenCalled();
    expect(f.onNavigate).not.toHaveBeenCalled();
    expect(f.listeners.size).toBe(0);
  });

  it.each([
    ["permission-denied", { canOperate: false }],
    ["stale-target", { binding: null }],
  ] as const)("cancels a pending action when the route becomes %s", async (reason, patch) => {
    const f = fixture("streamed");
    const grant = f.deferControl();
    const pending = f.actions.reload();
    f.update(patch);
    expect(await pending).toEqual({ status: "refused", reason });
    grant();
    expect(f.stream.reload).not.toHaveBeenCalled();
    expect(f.listeners.size).toBe(0);
  });

  it("distinguishes a failed bridge call from a dispatched action", async () => {
    const f = fixture();
    f.native.navigate.mockRejectedValue(new Error("bridge unavailable"));
    expect(await f.actions.navigate("https://example.com/")).toEqual({ status: "failed" });
    expect(f.onNavigate).not.toHaveBeenCalled();
  });
});
