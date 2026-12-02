import { describe, expect, it } from "vite-plus/test";

import {
  decodeUiPluginSelection,
  validateUiPluginIdentity,
  validateUiReleaseCompatibility,
  type UiPluginRelease,
} from "./uiRelease.ts";

const release = (overrides: Partial<UiPluginRelease> = {}): UiPluginRelease => ({
  format: 1,
  pluginId: "example/layout",
  releaseId: "v1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  contributions: [
    { localId: "compact", kind: "replacement", order: 0, slots: ["controls", "toolbar"] },
  ],
  artifacts: { web: { entry: "/plugins/layout/mf-manifest.json", expose: "./ui" } },
  ...overrides,
});

describe("UI release selection", () => {
  it("accepts a web-only release without a provider or Node artifact and selects one replacement", () => {
    const selection = {
      format: 1,
      plugins: [{ enabled: true, release: release() }],
      selectedReplacement: "example/layout/compact",
    };
    expect(decodeUiPluginSelection(selection)).toEqual(selection);
    expect(() =>
      decodeUiPluginSelection({ ...selection, selectedReplacement: "other/layout/compact" }),
    ).toThrow("not declared");
    expect(() =>
      decodeUiPluginSelection({ ...selection, plugins: [{ enabled: false, release: release() }] }),
    ).toThrow("not declared");
  });

  it.each([
    { contributions: [] },
    { pluginId: "../layout" },
    { contributions: [{ localId: "bad/id", kind: "toolbar", order: 0 }] },
    { contributions: [{ localId: "toolbar", kind: "toolbar", order: Infinity }] },
    { contributions: [{ localId: "pane", kind: "workspace.panel", order: 0 }] },
    { contributions: [{ localId: "pane", kind: "workspace.panel", order: 0, title: "   " }] },
    {
      contributions: [
        { localId: "pane", kind: "workspace.panel", order: 0, title: "x".repeat(121) },
      ],
    },
    { contributions: [{ localId: "compact", kind: "replacement", order: 0, slots: ["toolbar"] }] },
    {
      contributions: [
        { localId: "compact", kind: "replacement", order: 0, slots: ["toolbar", "toolbar"] },
      ],
    },
    {
      contributions: [
        { localId: "same", kind: "toolbar", order: 0 },
        { localId: "same", kind: "decorator", order: 1 },
      ],
    },
    { artifacts: { node: { entry: "/node.js", expose: "./ui" } } },
  ])("rejects malformed declarations before activation: %j", (overrides) => {
    expect(() =>
      decodeUiPluginSelection({
        format: 1,
        plugins: [{ enabled: true, release: { ...release(), ...overrides } }],
      }),
    ).toThrow();
  });

  it("rejects duplicate releases and requires exact UI and React compatibility", () => {
    expect(() =>
      decodeUiPluginSelection({
        format: 1,
        plugins: [
          { enabled: false, release: release() },
          { enabled: true, release: release({ releaseId: "v2" }) },
        ],
      }),
    ).toThrow("more than one");
    const host = { hostApiVersion: "1", reactVersion: "19.3.0" };
    expect(() => validateUiReleaseCompatibility(release(), host)).not.toThrow();
    expect(() => validateUiReleaseCompatibility(release({ hostApiVersion: "2" }), host)).toThrow(
      "UI API version",
    );
    expect(() =>
      validateUiReleaseCompatibility(release({ reactVersion: "^19.3.0" }), host),
    ).toThrow("React version");
  });

  it("checks remote release identity and every declared implementation", () => {
    const uiPlugin = {
      pluginId: "example/layout",
      releaseId: "v1",
      hostApiVersion: "1",
      target: "web",
      contributions: [{ localId: "compact", kind: "replacement", Component: () => null }],
    };
    expect(validateUiPluginIdentity({ uiPlugin }, release())).toBe(uiPlugin);
    expect(() =>
      validateUiPluginIdentity({ uiPlugin: { ...uiPlugin, releaseId: "v2" } }, release()),
    ).toThrow("selected release");
    expect(() =>
      validateUiPluginIdentity({ uiPlugin: { ...uiPlugin, contributions: [] } }, release()),
    ).toThrow("invalid contributions");
    expect(() =>
      validateUiPluginIdentity(
        {
          uiPlugin: {
            ...uiPlugin,
            contributions: [{ localId: "compact", kind: "toolbar", Component: () => null }],
          },
        },
        release(),
      ),
    ).toThrow("undeclared");
    expect(() =>
      validateUiPluginIdentity(
        {
          uiPlugin: {
            ...uiPlugin,
            contributions: [{ localId: "compact", kind: "replacement", Component: {} }],
          },
        },
        release(),
      ),
    ).toThrow("invalid contribution implementation");
  });
});
