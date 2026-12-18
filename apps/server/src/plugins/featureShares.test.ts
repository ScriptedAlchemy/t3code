import { createInstance } from "@module-federation/runtime";
import {
  featureClientShareKeys,
  featureHostCompatibility,
  featureNodeShareKeys,
  featureShareConfig,
} from "@t3tools/plugin-api/feature-sharing";
import * as EffectModules from "effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { featureNodeShares } from "./featureShares.ts";

describe("feature Effect federation", () => {
  it("matches the package and its subpaths with one version and no eager remote fallback", () => {
    for (const keys of [featureNodeShareKeys, featureClientShareKeys]) {
      expect(keys.filter((key) => key === "effect" || key.startsWith("effect/"))).toEqual([
        "effect",
        "effect/",
      ]);
    }
    for (const key of ["effect", "effect/", "effect/Schema"]) {
      expect(featureShareConfig(key)).toEqual({
        requiredVersion: featureHostCompatibility.effectVersion,
        strictVersion: true,
        singleton: true,
      });
    }
    expect(featureShareConfig("effect-other").requiredVersion).toBe(false);
  });

  it("lets a runtime-only host serve the same namespace through either import style", () => {
    const host = createInstance({
      name: "feature_effect_test_host",
      remotes: [],
      shared: featureNodeShares,
      shareStrategy: "loaded-first",
    });
    expect(featureNodeShares).not.toHaveProperty("effect/");
    expect(host.loadShareSync<typeof EffectModules>("effect")().Schema.Struct).toBe(Schema.Struct);
    for (const [name, namespace] of Object.entries(EffectModules)) {
      if (typeof namespace !== "object" || namespace === null) continue;
      const key = `effect/${name}`;
      expect(featureNodeShares[key]?.shareConfig).toMatchObject({
        eager: true,
        requiredVersion: featureHostCompatibility.effectVersion,
        strictVersion: true,
        singleton: true,
      });
      expect(host.loadShareSync(key)()).toBe(namespace);
    }
    expect(host.loadShareSync("effect/package.json")()).toMatchObject({
      version: featureHostCompatibility.effectVersion,
    });
    expect(featureNodeShares).not.toHaveProperty("effect/pipe");
  });
});
