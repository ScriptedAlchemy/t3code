import { createInstance } from "@module-federation/runtime";
import * as FeatureDomain from "@t3tools/plugin-api/feature-domain";
import * as FeatureFinalization from "@t3tools/plugin-api/feature-finalization";
import * as FeatureGeneration from "@t3tools/plugin-api/feature-generation";
import * as FeatureProjectStorage from "@t3tools/plugin-api/feature-project-storage";
import * as FeatureServices from "@t3tools/plugin-api/feature-services";
import {
  featureClientShareKeys,
  featureHostCompatibility,
  featureNodeShareKeys,
  featureShareConfig,
  makeFeatureProducerShares,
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
      expect(featureShareConfig(key)).toMatchObject({
        requiredVersion: featureHostCompatibility.effectVersion,
        strictVersion: true,
        singleton: true,
      });
    }
    expect(featureShareConfig("effect-other").requiredVersion).toBe(false);
  });

  it("preserves exact manifest metadata for prefix requests without resolving a directory", () => {
    const shares = makeFeatureProducerShares(["effect", "effect/"], EffectModules, (key) => {
      expect(key.endsWith("/")).toBe(false);
      return `/resolved/${key}`;
    });
    for (const key of Object.keys(featureNodeShares).filter(
      (name) => name === "effect" || name.startsWith("effect/"),
    )) {
      expect(shares[key]).toEqual({ ...featureShareConfig(key), shareKey: key, import: false });
      expect(shares[`/resolved/${key}`]).toBe(shares[key]);
    }
    expect(shares["effect/"]).toMatchObject({ shareKey: "effect/", packageName: "effect" });
    expect(shares["effect/pipe"]).toBeUndefined();
    expect(
      makeFeatureProducerShares(["effect"], EffectModules, (key) => key)["effect/Schema"],
    ).toBeUndefined();
  });

  it("shares the host service identities and keeps task capabilities off the client", () => {
    const host = createInstance({
      name: "feature_services_test_host",
      remotes: [],
      shared: featureNodeShares,
      shareStrategy: "loaded-first",
    });
    const services = {
      "@t3tools/plugin-api/feature-domain": FeatureDomain,
      "@t3tools/plugin-api/feature-services": FeatureServices,
      "@t3tools/plugin-api/feature-project-storage": FeatureProjectStorage,
      "@t3tools/plugin-api/feature-generation": FeatureGeneration,
      "@t3tools/plugin-api/feature-finalization": FeatureFinalization,
    };
    for (const [key, namespace] of Object.entries(services)) {
      expect(host.loadShareSync(key)()).toBe(namespace);
      expect(featureClientShareKeys.some((share) => share === key)).toBe(
        namespace === FeatureDomain || namespace === FeatureServices,
      );
    }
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
