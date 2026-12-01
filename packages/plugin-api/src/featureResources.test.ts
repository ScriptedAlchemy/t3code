import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  FeatureResourceDeclaration,
  assertFeatureResourcePaths,
  featureResourceDirectory,
} from "./featureResources.ts";

const resource: FeatureResourceDeclaration = {
  localId: "helper",
  kind: "node-script",
  path: "helper.mjs",
  sha256: "0".repeat(64),
  platforms: ["linux", "darwin", "win32"],
  architectures: ["x64", "arm64"],
  maxInputBytes: 1_024,
  maxOutputBytes: 1_024,
  timeoutMs: 5_000,
};

describe("portable feature resource identity", () => {
  it("keeps case, separators, dots and lone surrogate identifiers distinct", () => {
    const identifiers = [
      "A",
      "a",
      "v1.",
      "v1",
      "con",
      "CON",
      "a/b",
      "a\\b",
      "\ud800",
      "\ud801",
      "\ufffd",
    ];
    const plugins = identifiers.map((id) => featureResourceDirectory(id, "v1"));
    const releases = identifiers.map((id) => featureResourceDirectory("test/plugin", id));
    expect(new Set(plugins.map((value) => value.toLowerCase())).size).toBe(identifiers.length);
    expect(new Set(releases.map((value) => value.toLowerCase())).size).toBe(identifiers.length);
    expect(featureResourceDirectory("a/b", "c")).not.toBe(featureResourceDirectory("a", "b/c"));
  });

  it("bounds every Windows-safe path component for maximum-length Unicode identifiers", () => {
    for (const identifier of [
      "A".repeat(128),
      "\uffff".repeat(128),
      "\ud800".repeat(128),
      "😀".repeat(64),
    ]) {
      const directory = featureResourceDirectory(identifier, identifier);
      expect(directory.length).toBeLessThan(1_024);
      expect(directory).not.toMatch(/[<>:"\\|?*]/);
      for (const component of directory.split("/")) {
        expect(component.length).toBeGreaterThan(0);
        expect(component.length).toBeLessThanOrEqual(255);
        expect(component).not.toMatch(/[. ]$/);
        expect(component).not.toMatch(/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i);
      }
    }
  });

  it("rejects nonportable filenames and aliases before resource staging", () => {
    const isResource = Schema.is(FeatureResourceDeclaration);
    expect(isResource(resource)).toBe(true);
    for (const path of ["helper.", "CON.mjs", "nested/Lpt1", "x".repeat(256), "../helper.mjs"]) {
      expect(isResource({ ...resource, path })).toBe(false);
    }
    for (const path of ["helper.mjs", "HELPER.MJS", "helper.mjs/child.mjs"]) {
      expect(() =>
        assertFeatureResourcePaths([resource, { ...resource, localId: "other", path }]),
      ).toThrow();
    }
    expect(() =>
      assertFeatureResourcePaths([
        { ...resource, path: "nested/child.mjs" },
        { ...resource, localId: "other", path: "NESTED" },
      ]),
    ).toThrow();
    expect(() =>
      assertFeatureResourcePaths([resource, { ...resource, localId: "other", path: "other.mjs" }]),
    ).not.toThrow();
  });
});
