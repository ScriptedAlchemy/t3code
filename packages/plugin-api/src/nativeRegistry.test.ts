import * as React from "react";
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  defineNativePlugin,
  nativeApiIdentity,
  type NativePlugin,
  type NativePluginPage,
} from "./native.ts";
import { createNativePluginRegistry } from "./nativeRegistry.ts";
import type {
  NativePageParameters,
  NativePluginRelease,
  NativePluginSelection,
} from "./nativeRelease.ts";

const runtime = {
  react: React,
  reactNative: Object.freeze({ nativeHost: "installed-react-native" }),
  effect: Effect,
};

function release(overrides: Partial<NativePluginRelease> = {}): NativePluginRelease {
  return {
    format: 1,
    pluginId: "example/native",
    releaseId: "release-a",
    hostApiVersion: "1",
    reactVersion: "19.3.0",
    reactNativeVersion: "0.86.0",
    effectVersion: "4.0.0-beta.90",
    runtimeVersion: "native-runtime-a",
    platforms: ["ios", "android"],
    requiredCapabilities: [],
    pages: [
      { localId: "dashboard", title: "Dashboard", presentation: "page", locations: ["settings"] },
      { localId: "insert", title: "Add context", presentation: "sheet", locations: ["composer"] },
    ],
    artifact: {
      entry: "https://plugins.example.test/native/mf-manifest.json",
      expose: "./native",
      container: "exampleNative",
    },
    ...overrides,
  };
}

function selection(selected: NativePluginRelease, enabled = true): NativePluginSelection {
  return { format: 1, plugins: [{ enabled, release: selected }] };
}

function moduleFor(selected: NativePluginRelease, overrides: Partial<NativePlugin> = {}) {
  const pages: NativePluginPage[] = selected.pages.map(({ localId }) => ({
    localId,
    Component: () => null,
  }));
  return { nativePlugin: { ...defineNativePlugin(selected, pages, runtime), ...overrides } };
}

describe("native page registry", () => {
  it("publishes declared pages in selection order regardless of module load or page implementation order", () => {
    const first = release();
    const second = release({ pluginId: "example/other", releaseId: "release-b" });
    const registry = createNativePluginRegistry(
      {
        format: 1,
        plugins: [
          { enabled: true, release: first },
          { enabled: true, release: second },
        ],
      },
      runtime,
    );
    expect(registry.getSnapshot().map((entry) => entry.status)).toEqual([
      "loading",
      "loading",
      "loading",
      "loading",
    ]);
    expect(registry.isActive(first.pluginId, first.releaseId)).toBe(false);
    const firstModule = moduleFor(first);
    const secondModule = moduleFor(second);
    registry.register(second, secondModule);
    registry.register(first, {
      nativePlugin: {
        ...firstModule.nativePlugin,
        pages: [...firstModule.nativePlugin.pages].reverse(),
      },
    });
    expect(
      registry
        .getSnapshot()
        .map((entry) => [entry.release.pluginId, entry.declaration.localId, entry.status]),
    ).toEqual([
      [first.pluginId, "dashboard", "available"],
      [first.pluginId, "insert", "available"],
      [second.pluginId, "dashboard", "available"],
      [second.pluginId, "insert", "available"],
    ]);
    expect(registry.getSnapshot()[0]!.page).toBe(firstModule.nativePlugin.pages[0]);
    expect(registry.isActive(first.pluginId, first.releaseId)).toBe(true);
    expect(registry.isActive(first.pluginId, "release-b")).toBe(false);
    registry.dispose();
  });

  it("requires the selected release object and never activates disabled or previous selections", () => {
    const selected = release();
    const enabled = createNativePluginRegistry(selection(selected), runtime);
    expect(() => enabled.register({ ...selected }, moduleFor(selected))).toThrow(/selection/);
    expect(
      enabled
        .getSnapshot()
        .every((entry) => entry.status === "loading" && entry.page === undefined),
    ).toBe(true);
    const disabled = createNativePluginRegistry(selection(selected, false), runtime);
    expect(disabled.getSnapshot()).toEqual([]);
    expect(() => disabled.register(selected, moduleFor(selected))).toThrow(/selection/);
    enabled.dispose();
    disabled.dispose();
  });

  it("requires the shared public SDK identity, not a second SDK object with the same version", () => {
    const selected = release();
    const registry = createNativePluginRegistry(selection(selected), runtime);
    const remote = moduleFor(selected);
    expect(remote.nativePlugin.api).toBe(nativeApiIdentity);
    expect(() =>
      registry.register(selected, moduleFor(selected, { api: { ...nativeApiIdentity } })),
    ).toThrow(/identity/);
    expect(registry.isActive(selected.pluginId, selected.releaseId)).toBe(false);
    registry.register(selected, remote);
    expect(registry.isActive(selected.pluginId, selected.releaseId)).toBe(true);
    registry.dispose();
  });

  it.each(["react", "reactNative", "effect"] as const)(
    "refuses a bundled second %s runtime before publishing a usable page",
    (key) => {
      const selected = release();
      const registry = createNativePluginRegistry(selection(selected), runtime);
      expect(() =>
        registry.register(
          selected,
          moduleFor(selected, { runtime: { ...runtime, [key]: { ...runtime[key] } } }),
        ),
      ).toThrow(/share the host/);
      expect(
        registry
          .getSnapshot()
          .every((entry) => entry.status === "loading" && entry.page === undefined),
      ).toBe(true);
      expect(registry.isActive(selected.pluginId, selected.releaseId)).toBe(false);
      registry.dispose();
    },
  );

  it.each([
    { pluginId: "example/different" },
    { releaseId: "other-release" },
    { hostApiVersion: "2" },
  ])("rejects remote identity drift: %j", (overrides) => {
    const selected = release();
    const registry = createNativePluginRegistry(selection(selected), runtime);
    expect(() => registry.register(selected, moduleFor(selected, overrides))).toThrow(/identity/);
    expect(registry.getSnapshot().some((entry) => entry.page !== undefined)).toBe(false);
    registry.dispose();
  });

  it("rejects malformed or undeclared pages atomically without running plugin code", () => {
    const selected = release();
    const Component = vi.fn(() => null);
    const decodeParameters = vi.fn((parameters: NativePageParameters) => parameters);
    const dashboard = { localId: "dashboard", Component, decodeParameters };
    const insert = { localId: "insert", Component };
    for (const pages of [
      [],
      [dashboard],
      [dashboard, dashboard],
      [dashboard, { ...insert, localId: "undeclared" }],
      [dashboard, { ...insert, Component: {} }],
      [dashboard, { ...insert, decodeParameters: "invalid" }],
    ]) {
      const registry = createNativePluginRegistry(selection(selected), runtime);
      expect(() =>
        registry.register(selected, {
          nativePlugin: { ...moduleFor(selected).nativePlugin, pages },
        }),
      ).toThrow(/page/);
      expect(registry.getSnapshot().every((entry) => entry.page === undefined)).toBe(true);
      registry.dispose();
    }
    expect(Component).not.toHaveBeenCalled();
    expect(decodeParameters).not.toHaveBeenCalled();
  });

  it("keeps unavailable declarations discoverable while removing their executable pages", () => {
    const selected = release();
    const unaffected = release({ pluginId: "example/other", releaseId: "release-b" });
    const registry = createNativePluginRegistry(
      {
        format: 1,
        plugins: [
          { enabled: true, release: selected },
          { enabled: true, release: unaffected },
        ],
      },
      runtime,
    );
    registry.register(selected, moduleFor(selected));
    registry.register(unaffected, moduleFor(unaffected));
    const notify = vi.fn();
    const unsubscribe = registry.subscribe(notify);
    registry.markUnavailable(selected.pluginId);
    expect(registry.getSnapshot().filter((entry) => entry.release === selected)).toEqual(
      selected.pages.map((declaration) => ({
        release: selected,
        declaration,
        status: "unavailable",
      })),
    );
    expect(registry.isActive(selected.pluginId, selected.releaseId)).toBe(false);
    expect(registry.isActive(unaffected.pluginId, unaffected.releaseId)).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);
    unsubscribe();
    registry.dispose();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("revokes every page once on disposal and rejects a late loading result", () => {
    const selected = release();
    const registry = createNativePluginRegistry(selection(selected), runtime);
    registry.register(selected, moduleFor(selected));
    const notify = vi.fn();
    registry.subscribe(notify);
    registry.dispose();
    const disposed = registry.getSnapshot();
    expect(
      disposed.every((entry) => entry.status === "unavailable" && entry.page === undefined),
    ).toBe(true);
    expect(registry.isActive(selected.pluginId, selected.releaseId)).toBe(false);
    registry.dispose();
    registry.markUnavailable(selected.pluginId);
    expect(() => registry.register(selected, moduleFor(selected))).toThrow(/selection/);
    expect(registry.getSnapshot()).toBe(disposed);
    expect(notify).toHaveBeenCalledTimes(1);
  });
});
