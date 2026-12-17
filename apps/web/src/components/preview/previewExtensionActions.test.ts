import { PREVIEW_URL_MAX_LENGTH } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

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
    navigate: vi.fn(async (_id: string, _url: string) => {}),
    reload: vi.fn(async (_id: string) => {}),
  };
  const stream = {
    navigate: vi.fn((_url: string) => true),
    reload: vi.fn(() => true),
    takeControl: vi.fn(() => true),
  };
  const deniesNavigation = vi.fn(() => false);
  const onNavigate = vi.fn();
  const actions = createPreviewExtensionActions(binding, () => state, {
    native,
    streamed: () => stream,
    deniesNavigation,
    onNavigate,
  });
  return {
    actions,
    native,
    stream,
    deniesNavigation,
    onNavigate,
    binding,
    update: (patch: Partial<PreviewExtensionState>) => {
      state = { ...state, ...patch };
    },
  };
}

describe("preview extension host actions", () => {
  it.each(["native", "streamed"] as const)(
    "checks deny-only rules before control or dispatch on %s",
    async (renderer) => {
      const f = fixture(renderer);
      f.update({ control: "other" });
      f.deniesNavigation.mockReturnValue(true);
      expect(await f.actions.navigate("https://blocked.example/private?q=1")).toEqual({
        status: "refused",
        reason: "navigation-policy",
      });
      expect(f.stream.takeControl).not.toHaveBeenCalled();
      expect(f.stream.navigate).not.toHaveBeenCalled();
      expect(f.native.navigate).not.toHaveBeenCalled();
      expect(f.onNavigate).not.toHaveBeenCalled();
      f.update({ canOperate: false });
      expect(await f.actions.navigate("https://blocked.example/")).toEqual({
        status: "refused",
        reason: "permission-denied",
      });
      expect(f.deniesNavigation).toHaveBeenCalledTimes(1);
    },
  );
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

  it("refuses revoked permission, hidden views, agent ownership and unavailable paths", async () => {
    for (const [patch, reason] of [
      [{ canOperate: false }, "permission-denied"],
      [{ visible: false }, "inactive"],
      [{ renderer: "unavailable" }, "unavailable"],
      [{ ready: false }, "unavailable"],
    ] as const) {
      const f = fixture();
      f.update(patch);
      expect(await f.actions.reload()).toEqual({ status: "refused", reason });
      expect(f.native.reload).not.toHaveBeenCalled();
      expect(f.stream.reload).not.toHaveBeenCalled();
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
    // Another viewer holds the lease and refuses to give it up.
    f.update({ control: "other" });
    f.stream.takeControl.mockReturnValue(false);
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
    expect(f.stream.takeControl).not.toHaveBeenCalled();
  });

  it("takes control and runs the streamed action on the first click", async () => {
    const f = fixture("streamed");
    f.update({ control: "agent" });
    // The server grants the lease to this viewer, as the real stream does.
    f.stream.takeControl.mockImplementation(() => {
      f.update({ control: "human" });
      return true;
    });
    expect(await f.actions.navigate("https://example.com/")).toEqual({ status: "dispatched" });
    expect(f.stream.takeControl).toHaveBeenCalledTimes(1);
    expect(f.stream.navigate).toHaveBeenCalledExactlyOnceWith("https://example.com/");
    expect(await f.actions.reload()).toEqual({ status: "dispatched" });
    // Already in control: the second action does not claim it again.
    expect(f.stream.takeControl).toHaveBeenCalledTimes(1);
    expect(f.stream.reload).toHaveBeenCalledTimes(1);
  });

  it("explains that the streamed action cannot run when control is refused", async () => {
    const f = fixture("streamed");
    f.update({ control: "other" });
    f.stream.takeControl.mockReturnValue(false);
    expect(await f.actions.reload()).toEqual({ status: "refused", reason: "not-controlling" });
    expect(f.stream.reload).not.toHaveBeenCalled();
  });

  it("distinguishes a failed bridge call from a dispatched action", async () => {
    const f = fixture();
    f.native.navigate.mockRejectedValue(new Error("bridge unavailable"));
    expect(await f.actions.navigate("https://example.com/")).toEqual({ status: "failed" });
    expect(f.onNavigate).not.toHaveBeenCalled();
  });
});
