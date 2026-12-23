import * as React from "react";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import { defineFeatureService, implementFeatureService } from "./featureServices.ts";
import { defineNativePlugin, type NativePlugin, type NativePluginPage } from "./native.ts";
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

  it("publishes a release only when its exported services match its declarations", () => {
    const service = implementFeatureService({
      localId: "notes",
      definition: defineFeatureService({
        id: "example/notes",
        version: "1",
        scope: "thread",
        target: "native",
        input: Schema.String,
        output: Schema.String,
        error: Schema.Never,
      }),
      acquire: Effect.succeed((input: string) => Effect.succeed(input)),
    });
    const selected = release({
      format: 2,
      pages: [],
      providedServices: [{ localId: service.localId, token: service.token }],
    });
    const registry = createNativePluginRegistry(selection(selected), runtime);
    for (const services of [[], [{ ...service, localId: "other" }], [service, service]]) {
      expect(() => registry.register(selected, moduleFor(selected, { services }))).toThrow(
        /service/,
      );
      expect(registry.isActive(selected.pluginId, selected.releaseId)).toBe(false);
    }
    expect(registry.register(selected, moduleFor(selected, { services: [service] }))).toMatchObject(
      [{ localId: "notes" }],
    );
    expect(registry.isActive(selected.pluginId, selected.releaseId)).toBe(true);
    registry.dispose();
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
