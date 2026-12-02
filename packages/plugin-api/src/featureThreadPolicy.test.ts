import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { decodeFeaturePluginSelection, type FeaturePluginRelease } from "./featureRelease.ts";
import { validateServerFeaturePluginIdentity } from "./featureServer.ts";
import { featureHostCompatibility } from "./featureSharing.ts";
import {
  validateFeatureThreadKindImplementation,
  type FeatureThreadKindDeclaration,
} from "./featureThreadPolicy.ts";

const declaration: FeatureThreadKindDeclaration = {
  localId: "review",
  contractVersion: "1",
  configVersion: 1,
  routing: { type: "builtin", localId: "chat", contractVersion: "1" },
  continuation: { type: "builtin", localId: "chat", contractVersion: "1" },
};
const release: FeaturePluginRelease = {
  format: 7,
  pluginId: "example/thread-kinds",
  releaseId: "thread-kinds-v1",
  ...featureHostCompatibility,
  operations: [],
  contributions: [],
  threadKinds: [declaration],
  artifacts: {
    node: { entry: "https://example.com/thread-kinds/mf-manifest.json", expose: "./feature" },
  },
};
const implementation = {
  declaration,
  config: Schema.Struct({ label: Schema.String }),
};
const selection = (entry: unknown) => ({ format: 1, plugins: [{ enabled: true, release: entry }] });

describe("feature thread kind admission", () => {
  it("admits a Node-only format-7 kind with an exact implementation catalog", () => {
    expect(decodeFeaturePluginSelection(selection(release)).plugins[0]?.release).toEqual(release);
    const featurePlugin = {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "node",
      threadKinds: [implementation],
      activate: Effect.succeed([]),
    };
    expect(validateServerFeaturePluginIdentity({ featurePlugin }, release).threadKinds).toEqual([
      implementation,
    ]);
    expect(() =>
      validateServerFeaturePluginIdentity(
        {
          featurePlugin: { ...featurePlugin, threadKinds: [] },
        },
        release,
      ),
    ).toThrow();
    expect(() =>
      validateServerFeaturePluginIdentity(
        {
          featurePlugin: { ...featurePlugin, threadKinds: [implementation, implementation] },
        },
        release,
      ),
    ).toThrow();
  });

  it("rejects old formats, duplicate kind identities, and unsupported policy implementations", () => {
    for (const invalid of [
      { ...release, format: 6 },
      { ...release, threadKinds: [declaration, declaration] },
      { ...release, threadKinds: [{ ...declaration, configVersion: 0 }] },
      {
        ...release,
        threadKinds: [
          { ...declaration, routing: { type: "plugin", localId: "route", contractVersion: "1" } },
        ],
      },
      {
        ...release,
        threadKinds: [
          { ...declaration, continuation: { ...declaration.continuation, contractVersion: "2" } },
        ],
      },
    ])
      expect(() => decodeFeaturePluginSelection(selection(invalid))).toThrow();
    expect(() =>
      validateFeatureThreadKindImplementation(
        { ...implementation, routing: () => null },
        declaration,
      ),
    ).toThrow();
    expect(() =>
      validateFeatureThreadKindImplementation(
        { ...implementation, declaration: { ...declaration, contractVersion: "2" } },
        declaration,
      ),
    ).toThrow();
    expect(() =>
      validateFeatureThreadKindImplementation(
        { ...implementation, declaration: { ...declaration, configVersion: 2 } },
        declaration,
      ),
    ).toThrow();
    expect(() =>
      validateFeatureThreadKindImplementation({ ...implementation, config: {} }, declaration),
    ).toThrow();
  });
});
