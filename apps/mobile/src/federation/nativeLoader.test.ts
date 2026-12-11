import { defineNativePlugin } from "@t3tools/plugin-api/native";
import {
  NATIVE_PLUGIN_CAPABILITIES,
  type NativeHostCompatibility,
  type NativePluginRelease,
} from "@t3tools/plugin-api/native-release";
import { describe, expect, it, vi } from "vite-plus/test";

import { initializeNativePluginRuntime } from "./nativeLoader";

const identity = { react: {}, reactNative: {}, effect: {} };
const host: NativeHostCompatibility = {
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  reactNativeVersion: "0.88.1",
  effectVersion: "4.1.6",
  runtimeVersion: "binary-v1",
  platform: "ios",
  capabilities: NATIVE_PLUGIN_CAPABILITIES,
};
const release: NativePluginRelease = {
  format: 1,
  pluginId: "example/native",
  releaseId: "v1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  reactNativeVersion: "0.88.1",
  effectVersion: "4.1.6",
  runtimeVersion: "binary-v1",
  platforms: ["ios"],
  requiredCapabilities: [],
  pages: [{ localId: "notes", title: "Notes", presentation: "page", locations: ["settings"] }],
  artifact: {
    entry: "https://plugins.example/native/mf-manifest.json",
    expose: "./native",
    container: "native_notes",
  },
};
const selected = (enabled = true) => ({ format: 1, plugins: [{ enabled, release }] });
const remote = () => ({
  nativePlugin: defineNativePlugin(
    release,
    [{ localId: "notes", Component: () => null }],
    identity,
  ),
});

describe("native artifact loading", () => {
  it("keeps the default app independent and does not fetch disabled selections", async () => {
    const load = vi.fn(async () => remote());
    for (const selection of [{ format: 1, plugins: [] }, selected(false)]) {
      const runtime = initializeNativePluginRuntime(selection, host, identity, load);
      await runtime.ready;
      expect(runtime.registry.getSnapshot()).toEqual([]);
      runtime.dispose();
    }
    expect(load).not.toHaveBeenCalled();
  });

  it("refuses an incompatible installed binary before contacting the artifact origin", async () => {
    const load = vi.fn(async () => remote());
    for (const incompatible of [
      { ...host, runtimeVersion: null },
      { ...host, capabilities: [] },
      { ...host, platform: "web" },
    ]) {
      const runtime = initializeNativePluginRuntime(selected(), incompatible, identity, load);
      await runtime.ready;
      expect(runtime.registry.getSnapshot()).toMatchObject([
        { status: "unavailable", declaration: { localId: "notes" } },
      ]);
      runtime.dispose();
    }
    expect(load).not.toHaveBeenCalled();
  });

  it("retains route metadata on network and public singleton failures", async () => {
    for (const load of [
      () => Promise.reject(new Error("offline")),
      async () => ({ nativePlugin: { ...remote().nativePlugin, api: { version: "1" } } }),
    ]) {
      const runtime = initializeNativePluginRuntime(selected(), host, identity, load);
      await runtime.ready;
      expect(runtime.registry.getSnapshot()).toMatchObject([
        { status: "unavailable", declaration: { title: "Notes" } },
      ]);
      runtime.dispose();
    }
  });

  it("revokes the pending load immediately and cannot register a late remote", async () => {
    const artifact = Promise.withResolvers<unknown>();
    const runtime = initializeNativePluginRuntime(
      selected(),
      host,
      identity,
      () => artifact.promise,
    );
    expect(runtime.registry.getSnapshot()[0]?.status).toBe("loading");
    runtime.dispose();
    await runtime.ready;
    artifact.resolve(remote());
    await artifact.promise;
    expect(runtime.registry.getSnapshot()).toMatchObject([{ status: "unavailable" }]);
    expect(runtime.registry.isActive(release.pluginId, release.releaseId)).toBe(false);
  });

  it("activates a compatible public module and releases all actions on teardown", async () => {
    const runtime = initializeNativePluginRuntime(selected(), host, identity, async () => remote());
    await runtime.ready;
    expect(runtime.registry.getSnapshot()[0]?.status).toBe("available");
    runtime.dispose();
    expect(runtime.registry.getSnapshot()[0]?.status).toBe("unavailable");
  });

  it("bounds an unavailable origin without leaving the selection loading", async () => {
    vi.useFakeTimers();
    try {
      const runtime = initializeNativePluginRuntime(
        selected(),
        host,
        identity,
        () => new Promise(() => {}),
      );
      await vi.advanceTimersByTimeAsync(10_000);
      await runtime.ready;
      expect(runtime.registry.getSnapshot()[0]?.status).toBe("unavailable");
      runtime.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
