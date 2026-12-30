// JSON compatibility metadata keeps React declarations out of Node's module graph.
import effectPackageJson from "effect/package.json" with { type: "json" };
import reactPackageJson from "react/package.json" with { type: "json" };

import { FEATURE_PLUGIN_API_VERSION } from "./featureRelease.ts";

export const featureHostCompatibility = {
  hostApiVersion: FEATURE_PLUGIN_API_VERSION,
  effectVersion: effectPackageJson.version,
  reactVersion: reactPackageJson.version,
} as const;

const effectShareKeys = ["effect", "effect/"] as const;

// Federation expands a trailing slash while compiling requests. Runtime-only
// hosts and the browser's entry graph need the concrete namespace keys.
export function featureEffectModules(root: typeof import("effect")) {
  const modules: Record<string, object> = {};
  for (const [name, value] of Object.entries(root)) {
    if (typeof value === "object" && value !== null) modules[`effect/${name}`] = value;
  }
  return { effect: root, "effect/package.json": effectPackageJson, ...modules };
}

export const featureNodeShareKeys = [
  "@t3tools/contracts",
  "@t3tools/plugin-api/feature",
  "@t3tools/plugin-api/feature-server",
  "@t3tools/plugin-api/feature-domain",
  "@t3tools/plugin-api/feature-project-storage",
  "@t3tools/plugin-api/feature-services",
  "@t3tools/plugin-api/feature-generation",
  "@t3tools/plugin-api/feature-finalization",
  "@t3tools/plugin-api/feature-state",
  "@t3tools/plugin-api/feature-context",
  "@t3tools/plugin-api/feature-thread-policy",
  "@t3tools/plugin-api/feature-evidence",
  "@t3tools/plugin-api/feature-preview",
  "@t3tools/plugin-api/feature-project-workers",
  "@t3tools/plugin-api/feature-resources",
  "@t3tools/plugin-api/feature-skill-pack",
  ...effectShareKeys,
] as const;

export const featureClientShareKeys = [
  "@t3tools/contracts",
  "@t3tools/plugin-api/feature",
  "@t3tools/plugin-api/feature-client",
  "@t3tools/plugin-api/feature-domain",
  "@t3tools/plugin-api/feature-services",
  "@t3tools/plugin-api/feature-subscription",
  "@t3tools/plugin-api/ui",
  ...effectShareKeys,
  "react",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
] as const;

export const featureShareConfig = (key: string) => ({
  // SharedManager resolves package metadata even for a prefix with no fallback.
  ...(key === "effect/" ? { packageName: "effect" } : {}),
  singleton: true,
  strictVersion: true,
  requiredVersion:
    key === "effect" || key.startsWith("effect/") || key.startsWith("@effect/")
      ? featureHostCompatibility.effectVersion
      : key === "react" || key.startsWith("react/")
        ? featureHostCompatibility.reactVersion
        : (false as const),
});

// Federation 2.9.4 expands prefix requests during compilation, but its manifest
// reads singleton and requiredVersion by exact name. Resolve aliases in the producer.
export function makeFeatureProducerShares(
  keys: ReadonlyArray<string>,
  root: typeof import("effect"),
  resolve: (request: string) => string,
) {
  const requests = new Set(keys);
  if (requests.has("effect/")) {
    for (const key of Object.keys(featureEffectModules(root))) {
      if (key.startsWith("effect/")) requests.add(key);
    }
  }
  return Object.fromEntries(
    [...requests].flatMap((key) => {
      const config = { ...featureShareConfig(key), shareKey: key, import: false as const };
      const entries = [[key, config] as const];
      if (!key.endsWith("/")) entries.push([resolve(key), config]);
      return entries;
    }),
  );
}

export const featureHostShareConfig = (key: string) => ({
  ...featureShareConfig(key),
  ...(key === "effect" || key.startsWith("effect/") ? { eager: true } : {}),
});

export const makeFeatureHostShares = (modules: Readonly<Record<string, object>>) =>
  Object.fromEntries(
    Object.entries(modules).map(([key, module]) => {
      const shareConfig = featureHostShareConfig(key);
      return [
        key,
        { version: shareConfig.requiredVersion || "0.0.0", lib: () => module, shareConfig },
      ] as const;
    }),
  );
