import { describe, expect, it } from "vite-plus/test";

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

it("admits service-only native releases only with the new format and installed capability", () => {
  const token = {
    id: "example/native-notes",
    version: "1",
    target: "native" as const,
    scope: "project" as const,
  };
  const services = [{ localId: "notes", token }] as const;
  expect(() =>
    decodeNativePluginSelection(selection(release({ providedServices: services }))),
  ).toThrow(/format 2/);
  const provider = release({ format: 2, pages: [], providedServices: services });
  expect(decodeNativePluginSelection(selection(provider)).plugins[0]?.release.pages).toEqual([]);
  expect(() => validateNativeCompatibility(provider, host)).toThrow(
    /unavailable installed capability/,
  );
  expect(() =>
    validateNativeCompatibility(provider, {
      ...host,
      capabilities: [...host.capabilities, "services.scoped.v1"],
    }),
  ).not.toThrow();
  expect(() =>
    decodeNativePluginSelection(
      selection({
        ...provider,
        providedServices: [{ localId: "notes", token: { ...token, target: "web" } }],
      }),
    ),
  ).toThrow(/only native-target/);
});

describe("native release admission", () => {
  it("admits only native artifacts that match the installed runtime on both native platforms", () => {
    const decoded = decodeNativePluginSelection(selection(release()));
    expect(decoded.plugins[0]!.release.artifact).toEqual(release().artifact);
    expect(() => validateNativeCompatibility(decoded.plugins[0]!.release, host)).not.toThrow();
    expect(() =>
      validateNativeCompatibility(release(), { ...host, platform: "android" }),
    ).not.toThrow();
    expect(decodeNativePluginSelection({ format: 1, plugins: [] })).toEqual({
      format: 1,
      plugins: [],
    });
  });

  it.each([
    "hostApiVersion",
    "reactVersion",
    "reactNativeVersion",
    "effectVersion",
    "runtimeVersion",
  ] as const)("requires exact %s instead of accepting a range or nearby build", (key) => {
    expect(() => validateNativeCompatibility(release({ [key]: `^${host[key]}` }), host)).toThrow(
      /matching/,
    );
    expect(() =>
      validateNativeCompatibility(release({ [key]: `${host[key]}-other` }), host),
    ).toThrow(/matching/);
  });

  it("rejects an unconfigured installed runtime and unsupported native platforms", () => {
    expect(() => validateNativeCompatibility(release(), { ...host, runtimeVersion: null })).toThrow(
      /runtimeVersion/,
    );
    expect(() => validateNativeCompatibility(release(), { ...host, platform: "web" })).toThrow(
      /platform/,
    );
    expect(() =>
      validateNativeCompatibility(release({ platforms: ["ios"] }), {
        ...host,
        platform: "android",
      }),
    ).toThrow(/platform/);
  });

  it.each(["navigation.pages.v1", "navigation.sheets.v1", "composer.tokens.v1"])(
    "requires the installed %s capability, including implicit page presentation needs",
    (missing) => {
      expect(() =>
        validateNativeCompatibility(release(), {
          ...host,
          capabilities: host.capabilities.filter((capability) => capability !== missing),
        }),
      ).toThrow(/capability/);
    },
  );

  it("does not invent native access for an unknown required capability", () => {
    expect(() =>
      validateNativeCompatibility(
        release({ requiredCapabilities: ["native.filesystem.arbitrary"] }),
        host,
      ),
    ).toThrow(/capability/);
    expect(() =>
      decodeNativePluginSelection(
        selection({ ...release(), permissions: ["native.filesystem.arbitrary"] }),
      ),
    ).toThrow();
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

  it("rejects duplicate page routes and bounded metadata before loading any artifact", () => {
    const selected = release();
    expect(() =>
      decodeNativePluginSelection(
        selection(release({ pages: [selected.pages[0]!, selected.pages[0]!] })),
      ),
    ).toThrow(/page more than once/);
    for (const invalid of [
      { ...selected, pages: [] },
      { ...selected, pages: [{ ...selected.pages[0], localId: "../dashboard" }] },
      { ...selected, pages: [{ ...selected.pages[0], title: "x".repeat(121) }] },
      { ...selected, pages: [{ ...selected.pages[0], locations: [] }] },
      { ...selected, platforms: ["web"] },
      { ...selected, artifact: { ...selected.artifact, container: "bad/container" } },
      { ...selected, artifact: { ...selected.artifact, expose: "../../private" } },
      {
        ...selected,
        requiredCapabilities: Array.from({ length: 33 }, (_, index) => `capability-${index}`),
      },
    ])
      expect(() => decodeNativePluginSelection(selection(invalid))).toThrow();
  });

  it.each([
    "http://plugins.example.test/native/mf-manifest.json",
    "https://user:secret@plugins.example.test/native/mf-manifest.json",
    "file:///native/mf-manifest.json",
    "javascript:alert(1)",
    "/native/mf-manifest.json",
    "//plugins.example.test/native/mf-manifest.json",
  ])("refuses an unsafe executable manifest URL: %s", (entry) => {
    expect(() =>
      decodeNativePluginSelection(
        selection(release({ artifact: { ...release().artifact, entry } })),
      ),
    ).toThrow();
  });

  it("permits loopback development artifacts without weakening remote HTTPS admission", () => {
    for (const origin of ["http://localhost:4100", "http://127.0.0.1:4100", "http://[::1]:4100"]) {
      expect(() =>
        decodeNativePluginSelection(
          selection(
            release({ artifact: { ...release().artifact, entry: `${origin}/mf-manifest.json` } }),
          ),
        ),
      ).not.toThrow();
    }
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
    const params = nativePageRouteParams(target);
    expect(decodeNativePageRouteParams(params)).toEqual(target);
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

  it("supports settings-only pages while requiring an environment for project and thread scopes", () => {
    const settings = { pluginId: "example/native", pageId: "dashboard" };
    expect(decodeNativePageRouteParams(nativePageRouteParams(settings))).toEqual(settings);
    expect(nativePagePath(settings, "page")).not.toContain("?");
    expect(() => decodeNativePageTarget({ ...settings, projectId: "project-a" })).toThrow(
      /environment/,
    );
    expect(() => decodeNativePageTarget({ ...settings, threadId: "thread-a" })).toThrow(
      /environment/,
    );
  });

  it("rejects malformed, oversized, or extra route data before page activation", () => {
    for (const malformed of [
      { ...target, pageId: "../dashboard" },
      { ...target, environmentId: " " },
      { ...target, threadId: "x".repeat(129) },
      { ...target, nativeCommand: "openFile" },
      { ...target, parameters: { "invalid/key": "value" } },
      { ...target, parameters: { query: "x".repeat(1025) } },
      {
        ...target,
        parameters: Object.fromEntries(
          Array.from({ length: 17 }, (_, index) => [`key${index}`, "value"]),
        ),
      },
    ])
      expect(() => decodeNativePageTarget(malformed)).toThrow();
    for (const parameters of ["{", "null", "[]", JSON.stringify({ query: 1 }), " ".repeat(8193)]) {
      expect(() =>
        decodeNativePageRouteParams({ ...nativePageRouteParams(target), parameters }),
      ).toThrow();
    }
  });

  it("enforces the same serialized size boundary for emitted and restored routes", () => {
    const parameters = Object.fromEntries(
      Array.from({ length: 16 }, (_, index) => [`key${index}`, "x".repeat(512)]),
    );
    expect(JSON.stringify(parameters).length).toBeGreaterThan(8192);
    expect(() => nativePageRouteParams({ ...target, parameters })).toThrow(/large/);
    expect(() => nativePagePath({ ...target, parameters }, "sheet")).toThrow(/large/);
    expect(() =>
      decodeNativePageRouteParams({
        ...nativePageRouteParams(target),
        parameters: JSON.stringify(parameters),
      }),
    ).toThrow(/large/);
  });
});
