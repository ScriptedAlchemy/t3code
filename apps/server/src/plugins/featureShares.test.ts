// oxlint-disable effecttsgo/node-builtin-import -- Reads the package manifest and loads its modules as a producer build does.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { createInstance } from "@module-federation/runtime";
import * as WrappedContracts from "@t3tools/contracts/wrapped";
import { shareContractSubpaths } from "@t3tools/plugin-api/contracts-sharing";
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
import { describe, expect, it } from "@rstest/core";

import { featureNodeShares } from "./featureShares.ts";

const CONTRACTS = "@t3tools/contracts";
const require = NodeModule.createRequire(import.meta.url);

describe("contracts federation", () => {
  const root = require.resolve(CONTRACTS);
  const manifest = JSON.parse(
    NodeFS.readFileSync(NodePath.join(NodePath.dirname(root), "../package.json"), "utf8"),
  ) as { readonly exports: Readonly<Record<string, string>> };
  // The relay's contracts were never part of the host share.
  const subpaths = Object.keys(manifest.exports)
    .filter((key) => key !== "." && key !== "./relay")
    .map((key) => `${CONTRACTS}/${key.slice(2)}`);

  it("points every public contracts subpath of a producer at the host's share", () => {
    const shares = shareContractSubpaths(
      makeFeatureProducerShares([CONTRACTS], EffectModules, require.resolve),
      require.resolve,
    );
    const contractsDir = NodePath.dirname(root);
    const mapped = Object.keys(shares).filter(
      (key) => key.startsWith(CONTRACTS) || key.startsWith(contractsDir),
    );
    const expected = [CONTRACTS, ...subpaths].flatMap((key) => [key, require.resolve(key)]);
    expect(mapped.toSorted()).toEqual(expected.toSorted());
    for (const key of expected) expect(shares[key]).toBe(shares[CONTRACTS]);
  });

  it("serves the same exports from the host's share as from each subpath", () => {
    const shared: Record<string, unknown> = require(root);
    for (const subpath of subpaths) {
      for (const [name, value] of Object.entries(require(subpath))) {
        expect(shared[name], `${subpath} exports ${name}`).toBe(value);
      }
    }
    expect(featureNodeShares[CONTRACTS]?.lib()).toMatchObject({ ...WrappedContracts });
    expect(featureNodeShares[CONTRACTS]?.lib()).toHaveProperty(
      "WrappedReadError",
      WrappedContracts.WrappedReadError,
    );
  });
});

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
