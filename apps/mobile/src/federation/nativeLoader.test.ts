import { defineNativePlugin } from "@t3tools/plugin-api/native";
import {
  NATIVE_PLUGIN_CAPABILITIES,
  type NativeHostCompatibility,
  type NativePluginRelease,
} from "@t3tools/plugin-api/native-release";
import { describe, expect, it, rs } from "@rstest/core";

import { initializeNativePluginRuntime } from "./nativeLoader";
import { resolveNativeRuntimeVersion } from "./runtimeVersion";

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

describe("native runtime version resolution", () => {
  it("uses an exact reported runtime version when one is loaded", () => {
    expect(
      resolveNativeRuntimeVersion({
        reported: "fingerprint-v9",
        configured: { policy: "appVersion" },
        appVersion: "2.6.2",
        isDev: false,
      }),
    ).toBe("fingerprint-v9");
  });

  it.each([null, undefined, "", "  "] as const)(
    "derives the embedded app version under the appVersion policy when OTA reports %j",
    (reported) => {
      expect(
        resolveNativeRuntimeVersion({
          reported,
          configured: { policy: "appVersion" },
          appVersion: "2.6.2",
          isDev: false,
        }),
      ).toBe("2.6.2");
    },
  );

  it("treats the dev launcher placeholder as the app version policy value", () => {
    expect(
      resolveNativeRuntimeVersion({
        reported: "1",
        configured: { policy: "appVersion" },
        appVersion: "2.6.2",
        isDev: true,
      }),
    ).toBe("2.6.2");
  });

  it("never substitutes the app version under the fingerprint policy", () => {
    for (const reported of [null, ""])
      expect(
        resolveNativeRuntimeVersion({
          reported,
          configured: { policy: "fingerprint" },
          appVersion: "2.6.2",
          isDev: false,
        }),
      ).toBeNull();
  });

  it.each([null, "", "1"] as const)(
    "uses the bundle-stamped fingerprint for embedded builds when OTA reports %j",
    (reported) => {
      expect(
        resolveNativeRuntimeVersion({
          reported,
          configured: { policy: "fingerprint" },
          appVersion: "2.6.2",
          isDev: reported === "1",
          embedded: "fingerprint-v9",
        }),
      ).toBe("fingerprint-v9");
    },
  );

  it("keeps a loaded update's reported version over the embedded stamp", () => {
    expect(
      resolveNativeRuntimeVersion({
        reported: "fingerprint-v10",
        configured: { policy: "fingerprint" },
        appVersion: "2.6.2",
        isDev: false,
        embedded: "fingerprint-v9",
      }),
    ).toBe("fingerprint-v10");
  });

  it("uses a literally configured runtime version for embedded builds", () => {
    expect(
      resolveNativeRuntimeVersion({
        reported: null,
        configured: "binary-v1",
        appVersion: "2.6.2",
        isDev: false,
      }),
    ).toBe("binary-v1");
  });
});

describe("native artifact loading", () => {
  it("shows no pages and contacts no origin for empty or disabled selections", async () => {
    const load = rs.fn(async () => remote());
    for (const selection of [{ format: 1, plugins: [] }, selected(false)]) {
      const runtime = initializeNativePluginRuntime(selection, host, identity, load);
      await runtime.ready;
      expect(runtime.registry.getSnapshot()).toEqual([]);
      runtime.dispose();
    }
    expect(load).not.toHaveBeenCalled();
  });

  it("refuses an incompatible installed binary before contacting the artifact origin", async () => {
    const load = rs.fn(async () => remote());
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

  it("bounds an unavailable origin without leaving the selection loading", async () => {
    rs.useFakeTimers();
    try {
      const runtime = initializeNativePluginRuntime(
        selected(),
        host,
        identity,
        () => new Promise(() => {}),
      );
      await rs.advanceTimersByTimeAsync(10_000);
      await runtime.ready;
      expect(runtime.registry.getSnapshot()[0]?.status).toBe("unavailable");
      runtime.dispose();
      expect(rs.getTimerCount()).toBe(0);
    } finally {
      rs.useRealTimers();
    }
  });
});
