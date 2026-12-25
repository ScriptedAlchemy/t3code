import { describe, expect, it } from "@rstest/core";

import {
  decodeNativePageRouteParams,
  decodeNativePageTarget,
  decodeNativePluginSelection,
  nativePagePath,
  nativePageRouteParams,
  validateNativeCompatibility,
  type NativeHostCompatibility,
  type NativePageTarget,
  type NativePluginRelease,
} from "./nativeRelease.ts";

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
    requiredCapabilities: ["composer.tokens.v1"],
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

const host: NativeHostCompatibility = {
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  reactNativeVersion: "0.86.0",
  effectVersion: "4.0.0-beta.90",
  runtimeVersion: "native-runtime-a",
  platform: "ios",
  capabilities: ["navigation.pages.v1", "navigation.sheets.v1", "composer.tokens.v1"],
};

const selection = (selected: unknown) => ({
  format: 1,
  plugins: [{ enabled: true, release: selected }],
});

describe("native release admission", () => {
  it.each([
    "hostApiVersion",
    "reactVersion",
    "reactNativeVersion",
    "effectVersion",
    "runtimeVersion",
  ] as const)("requires exact %s instead of accepting a range or nearby build", (key) => {
    expect(() => validateNativeCompatibility(release(), host)).not.toThrow();
    expect(() => validateNativeCompatibility(release({ [key]: `^${host[key]}` }), host)).toThrow(
      /matching/,
    );
  });

  it("requires the installed capability, including implicit page presentation needs", () => {
    for (const missing of host.capabilities)
      expect(() =>
        validateNativeCompatibility(release(), {
          ...host,
          capabilities: host.capabilities.filter((capability) => capability !== missing),
        }),
      ).toThrow(/capability/);
    expect(() =>
      validateNativeCompatibility(
        release({ requiredCapabilities: ["native.filesystem.arbitrary"] }),
        host,
      ),
    ).toThrow(/capability/);
  });

  it("admits service declarations only at format 2 and requires their installed capability", () => {
    const token = { id: "example/notes", version: "1", scope: "thread", target: "native" } as const;
    const provided = [{ localId: "notes", token }];
    const needed = [{ localId: "notes", token, providers: ["example/provider"] }] as const;
    const decode = (overrides: object) =>
      decodeNativePluginSelection(selection({ ...release(), ...overrides })).plugins[0]!.release;
    for (const declaration of [
      { providedServices: provided },
      { requiredServices: needed },
      { optionalServices: needed },
      { pages: [], providedServices: provided },
    ]) {
      const admitted = decode({ format: 2, ...declaration });
      expect(() => validateNativeCompatibility(admitted, host)).toThrow(/services\.scoped\.v1/);
      expect(() =>
        validateNativeCompatibility(admitted, {
          ...host,
          capabilities: [...host.capabilities, "services.scoped.v1"],
        }),
      ).not.toThrow();
      expect(() => decode({ format: 1, ...declaration })).toThrow(/format 2/);
    }
    expect(() => validateNativeCompatibility(decode({ format: 2 }), host)).not.toThrow();
    expect(() => decode({ pages: [] })).toThrow(/declare a page/);
    expect(() => decode({ format: 2, pages: [], requiredServices: needed })).toThrow(
      /declare a page/,
    );
    expect(() =>
      decode({
        format: 2,
        providedServices: [{ localId: "a", token: { ...token, target: "web" } }],
      }),
    ).toThrow(/native-target/);
    expect(() => decode({ format: 2, requiredServices: needed, optionalServices: needed })).toThrow(
      /more than once/,
    );
  });

  it("rejects duplicate page IDs within a native release", () => {
    const page = release().pages[0]!;
    expect(() =>
      decodeNativePluginSelection(
        selection(release({ pages: [page, { ...page, title: "Other" }] })),
      ),
    ).toThrow(/page more than once/);
  });

  it("reserves plugin and container identities even when a conflicting release is disabled", () => {
    const selected = release();
    for (const other of [
      release({
        releaseId: "release-b",
        artifact: { ...selected.artifact, container: "anotherContainer" },
      }),
      release({ pluginId: "example/other" }),
    ]) {
      expect(() =>
        decodeNativePluginSelection({
          format: 1,
          plugins: [
            { enabled: true, release: selected },
            { enabled: false, release: other },
          ],
        }),
      ).toThrow(/duplicate identity/);
    }
  });

  it.each([
    "http://plugins.example.test/native/mf-manifest.json",
    "https://user:secret@plugins.example.test/native/mf-manifest.json",
    "file:///native/mf-manifest.json",
    "/native/mf-manifest.json",
  ])("refuses an unsafe executable manifest URL: %s", (entry) => {
    expect(() =>
      decodeNativePluginSelection(
        selection(release({ artifact: { ...release().artifact, entry } })),
      ),
    ).toThrow();
  });
});

describe("native page routes", () => {
  const target: NativePageTarget = {
    pluginId: "example/native",
    pageId: "dashboard",
    environmentId: "environment-a",
    projectId: "project-a",
    threadId: "thread-a",
    parameters: { query: "src/a b.ts?x=1&label=✓", view: "full" },
  };

  it("round trips exact scope and bounded plugin parameters through saved page and sheet routes", () => {
    expect(decodeNativePageRouteParams(nativePageRouteParams(target))).toEqual(target);
    for (const presentation of ["page", "sheet"] as const) {
      const url = new URL(nativePagePath(target, presentation), "https://native.example.test");
      expect(url.pathname).toBe(
        `/${presentation === "sheet" ? "extension-sheets" : "extensions"}/example%2Fnative/dashboard`,
      );
      expect(
        decodeNativePageRouteParams({
          pluginId: "example/native",
          pageId: "dashboard",
          ...Object.fromEntries(url.searchParams),
        }),
      ).toEqual(target);
    }
  });

  it("rejects unscoped project routes and malformed, oversized, or extra route data", () => {
    const settings = { pluginId: "example/native", pageId: "dashboard" };
    expect(() => decodeNativePageTarget({ ...settings, projectId: "project-a" })).toThrow(
      /environment/,
    );
    for (const malformed of [
      { ...target, pageId: "../dashboard" },
      { ...target, nativeCommand: "openFile" },
      { ...target, parameters: { "invalid/key": "value" } },
      { ...target, parameters: { query: "x".repeat(1025) } },
    ])
      expect(() => decodeNativePageTarget(malformed)).toThrow();
    const oversized = Object.fromEntries(
      Array.from({ length: 16 }, (_, index) => [`key${index}`, "x".repeat(512)]),
    );
    expect(() => nativePageRouteParams({ ...target, parameters: oversized })).toThrow(/large/);
    expect(() =>
      decodeNativePageRouteParams({
        ...nativePageRouteParams(target),
        parameters: JSON.stringify(oversized),
      }),
    ).toThrow(/large/);
  });
});
