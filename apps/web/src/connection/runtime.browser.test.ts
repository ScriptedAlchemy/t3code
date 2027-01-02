import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, rs } from "@rstest/core";

import { pluginRuntimeUrl } from "@t3tools/client-runtime/pluginRuntime/protocol";

import { PLUGIN_RUNTIME_PAGE_PATH } from "../pluginRuntime/runtimePage";
import { connectionAtomRuntime } from "./runtime";

function visit(path: string): Disposable {
  const previous = `${window.location.pathname}${window.location.search}`;
  window.history.replaceState(window.history.state, "", path);
  return {
    [Symbol.dispose]: () => window.history.replaceState(window.history.state, "", previous),
  };
}

describe("connectionAtomRuntime", () => {
  it("connects to no environment on the guest page", async () => {
    using _page = visit("/guest?share=share-1");
    using socket = rs.spyOn(window, "WebSocket");
    const registry = AtomRegistry.make();
    using _mounted = { [Symbol.dispose]: registry.mount(connectionAtomRuntime) };
    await rs.waitFor(() => {
      const result = registry.get(connectionAtomRuntime);
      expect(AsyncResult.isFailure(result) && String(Cause.squash(result.cause))).toContain(
        "The guest page has no environment connection.",
      );
    });
    expect(socket).not.toHaveBeenCalled();
  });

  // regression: a phone's plugin page opened /ws and was refused 78 times in 20 minutes
  it("connects to no environment on the plugin runtime page", async () => {
    expect(new URL(pluginRuntimeUrl("https://env.example/")!).pathname).toBe(
      PLUGIN_RUNTIME_PAGE_PATH,
    );
    using _page = visit(PLUGIN_RUNTIME_PAGE_PATH);
    using socket = rs.spyOn(window, "WebSocket");
    using fetched = rs.spyOn(window, "fetch");
    const registry = AtomRegistry.make();
    using _mounted = { [Symbol.dispose]: registry.mount(connectionAtomRuntime) };
    await rs.waitFor(() => {
      const result = registry.get(connectionAtomRuntime);
      expect(AsyncResult.isFailure(result) && String(Cause.squash(result.cause))).toContain(
        "The plugin runtime page has no environment connection.",
      );
    });
    expect(socket).not.toHaveBeenCalled();
    // Neither does it ask which environment its origin is.
    expect(fetched).not.toHaveBeenCalled();
  });
});
