import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  FeatureContextItems,
  validateFeatureContextImplementation,
  type FeatureContextDeclaration,
} from "./featureContext.ts";
import { decodeFeaturePluginSelection, type FeaturePluginRelease } from "./featureRelease.ts";
import { featureHostCompatibility } from "./featureSharing.ts";
import { validateServerFeaturePluginIdentity } from "./featureServer.ts";

const declaration: FeatureContextDeclaration = {
  localId: "policy",
  version: 1,
  order: 10,
  policy: "required",
  maxTokens: 1024,
  phases: ["start", "steer"],
};
const release: FeaturePluginRelease = {
  format: 6,
  pluginId: "example/context",
  releaseId: "context-v1",
  ...featureHostCompatibility,
  operations: [],
  contributions: [],
  contexts: [declaration],
  artifacts: {
    node: { entry: "https://example.com/context/mf-manifest.json", expose: "./feature" },
  },
};
const selection = (entry: FeaturePluginRelease) => ({
  format: 1,
  plugins: [{ enabled: true, release: entry }],
});
const implementation = {
  declaration,
  collect: () => Effect.succeed([]),
  revalidate: () => Effect.succeed(true),
};

describe("feature context contracts", () => {
  it("admits a context-only Node release without inventing UI or RPC contributions", () => {
    expect(
      decodeFeaturePluginSelection(selection(release)).plugins[0]!.release.artifacts.web,
    ).toBeUndefined();
    expect(
      validateServerFeaturePluginIdentity(
        {
          featurePlugin: {
            pluginId: release.pluginId,
            releaseId: release.releaseId,
            hostApiVersion: release.hostApiVersion,
            target: "node",
            contexts: [implementation],
            activate: Effect.succeed([]),
          },
        },
        release,
      ).contexts?.length,
    ).toBe(1);
  });

  it("retains older manifest invariants and requires a browser artifact for UI", () => {
    expect(() => decodeFeaturePluginSelection(selection({ ...release, format: 5 }))).toThrow();
    expect(() =>
      decodeFeaturePluginSelection(
        selection({
          ...release,
          contributions: [{ localId: "toolbar", kind: "toolbar", order: 1 }],
        }),
      ),
    ).toThrow();
  });

  it("rejects duplicate contributors, phases, and empty capability catalogs", () => {
    expect(() =>
      decodeFeaturePluginSelection(selection({ ...release, contexts: [declaration, declaration] })),
    ).toThrow();
    expect(() =>
      decodeFeaturePluginSelection(
        selection({ ...release, contexts: [{ ...declaration, phases: ["start", "start"] }] }),
      ),
    ).toThrow();
    const { contexts: _, ...empty } = release;
    expect(() => decodeFeaturePluginSelection(selection(empty))).toThrow();
  });

  it("requires implementation policy and version to match the selected declaration", () => {
    const transition = { ...declaration, sessionTransition: "1" as const };
    expect(() =>
      validateFeatureContextImplementation(
        { ...implementation, declaration: transition },
        transition,
      ),
    ).toThrow();
    expect(() =>
      decodeFeaturePluginSelection(selection({ ...release, contexts: [transition] })),
    ).toThrow();
    expect(() =>
      decodeFeaturePluginSelection(selection({ ...release, format: 25, contexts: [transition] })),
    ).toThrow();
    expect(
      decodeFeaturePluginSelection(
        selection({ ...release, format: 25, evidence: { version: "1" }, contexts: [transition] }),
      ).plugins,
    ).toHaveLength(1);
    expect(() =>
      validateFeatureContextImplementation(
        { ...implementation, declaration: { ...declaration, policy: "optional" } },
        declaration,
      ),
    ).toThrow();
    expect(() =>
      validateFeatureContextImplementation(
        { ...implementation, declaration: { ...declaration, version: 2 } },
        declaration,
      ),
    ).toThrow();
  });

  it("bounds serialized contribution data, including source metadata", () => {
    const decode = Schema.decodeUnknownSync(FeatureContextItems);
    const items = Array.from({ length: 32 }, (_, index) => ({
      localId: `item${index}`,
      sourceId: "s".repeat(1_024),
      sourceRevision: "1",
      text: "small",
    }));
    expect(decode(items)).toEqual(items);
    expect(() => decode(items.map((item) => ({ ...item, sourceId: "é".repeat(1_024) })))).toThrow();
  });
});
