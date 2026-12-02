import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { defineFeatureOperation } from "./feature.ts";
import {
  decodeFeaturePluginSelection,
  toFeatureUiRelease,
  validateFeatureReleaseCompatibility,
  type FeaturePluginRelease,
} from "./featureRelease.ts";
import {
  implementFeatureOperation,
  validateFeatureOperationHandlers,
  validateServerFeaturePluginIdentity,
} from "./featureServer.ts";

const operation = defineFeatureOperation({
  localId: "summary",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({}),
  output: Schema.String,
  error: Schema.Never,
});

const release: FeaturePluginRelease = {
  format: 1,
  pluginId: "example/thread-context",
  releaseId: "v1",
  hostApiVersion: "1",
  effectVersion: "4.1.6",
  reactVersion: "19.3.0",
  operations: [{ localId: "summary", version: "1", scope: "thread", access: "read" }],
  contributions: [{ localId: "append", kind: "toolbar", order: 0 }],
  artifacts: {
    node: { entry: "https://plugins.example/node/mf-manifest.json", expose: "./feature" },
    web: { entry: "/federation/context/mf-manifest.json", expose: "./ui" },
  },
};

describe("paired feature release admission", () => {
  it("admits a feature without provider ownership and composes its existing UI declarations", () => {
    const selection = { format: 1, plugins: [{ enabled: true, release }] };
    expect(decodeFeaturePluginSelection(selection)).toEqual(selection);
    expect(toFeatureUiRelease(release)).toEqual({
      format: 1,
      pluginId: "example/thread-context",
      releaseId: "v1",
      hostApiVersion: "1",
      reactVersion: "19.3.0",
      contributions: [{ localId: "append", kind: "toolbar", order: 0 }],
      artifacts: { web: { entry: "/federation/context/mf-manifest.json", expose: "./ui" } },
    });
    expect(() => validateFeatureReleaseCompatibility(release, release)).not.toThrow();
    for (const field of ["hostApiVersion", "effectVersion"] as const) {
      expect(() =>
        validateFeatureReleaseCompatibility({ ...release, [field]: "incompatible" }, release),
      ).toThrow();
    }
  });

  it.each([
    { operations: [] },
    { operations: [release.operations[0], release.operations[0]] },
    { operations: [{ ...release.operations[0], access: "write" }] },
    { operations: [{ ...release.operations[0], scope: "environment" }] },
    { operations: [{ ...release.operations[0], localId: "../summary" }] },
    { operations: [{ ...release.operations[0], version: "" }] },
    { contributions: [release.contributions[0], release.contributions[0]] },
    { artifacts: { web: release.artifacts.web } },
  ])("rejects invalid ownership and unsupported access before loading: %j", (invalid) => {
    expect(() =>
      decodeFeaturePluginSelection({
        format: 1,
        plugins: [{ enabled: true, release: { ...release, ...invalid } }],
      }),
    ).toThrow();
  });

  it("reserves a plugin identity even while its selected release is disabled", () => {
    expect(() =>
      decodeFeaturePluginSelection({
        format: 1,
        plugins: [
          { enabled: false, release },
          { enabled: true, release: { ...release, releaseId: "v2" } },
        ],
      }),
    ).toThrow();
  });

  it("admits only the selected module identity and declared operation handlers", () => {
    const handler = implementFeatureOperation(operation, () => Effect.succeed("summary"));
    const featurePlugin = {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "node",
      activate: Effect.succeed([handler]),
    };
    validateServerFeaturePluginIdentity({ featurePlugin }, release);
    expect(() => validateFeatureOperationHandlers([handler], release)).not.toThrow();
    for (const invalid of [
      { releaseId: "v2" },
      { pluginId: "other/context" },
      { hostApiVersion: "2" },
      { target: "web" },
      { activate: () => [] },
    ]) {
      expect(() =>
        validateServerFeaturePluginIdentity(
          { featurePlugin: { ...featurePlugin, ...invalid } },
          release,
        ),
      ).toThrow();
    }
    for (const handlers of [
      [],
      [handler, handler],
      [{ ...handler, definition: { ...operation, version: "2" } }],
      [{ ...handler, definition: { ...operation, localId: "hidden" } }],
      [{ ...handler, definition: { ...operation, output: {} } }],
      [{ ...handler, handle: "not callable" }],
    ]) {
      expect(() => validateFeatureOperationHandlers(handlers, release)).toThrow();
    }
  });
});
