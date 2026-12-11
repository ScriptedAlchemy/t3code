// JSON compatibility metadata keeps React declarations out of Node's module graph.
import effectPackageJson from "effect/package.json" with { type: "json" };
import reactPackageJson from "react/package.json" with { type: "json" };

import { FEATURE_PLUGIN_API_VERSION } from "./featureRelease.ts";

export const featureHostCompatibility = {
  hostApiVersion: FEATURE_PLUGIN_API_VERSION,
  effectVersion: effectPackageJson.version,
  reactVersion: reactPackageJson.version,
} as const;

export const featureNodeShareKeys = [
  "@t3tools/contracts",
  "@t3tools/plugin-api/feature",
  "@t3tools/plugin-api/feature-server",
  "@t3tools/plugin-api/feature-evidence",
  "@t3tools/plugin-api/feature-services",
  "@t3tools/plugin-api/feature-state",
  "@t3tools/plugin-api/feature-project-storage",
  "@t3tools/plugin-api/feature-project-workers",
  "@t3tools/plugin-api/feature-domain",
  "@t3tools/plugin-api/feature-generation",
  "@t3tools/plugin-api/feature-finalization",
  "@t3tools/plugin-api/feature-resources",
  "@t3tools/plugin-api/feature-context",
  "@t3tools/plugin-api/feature-thread-policy",
  "@t3tools/plugin-api/feature-preview",
  "effect/Context",
  "effect/DateTime",
  "effect/Effect",
  "effect/Schema",
  "effect/Scope",
  "effect/Stream",
  "effect/Result",
] as const;

export const featureClientShareKeys = [
  "@t3tools/contracts",
  "@t3tools/plugin-api/feature",
  "@t3tools/plugin-api/feature-client",
  "@t3tools/plugin-api/feature-domain",
  "@t3tools/plugin-api/feature-services",
  "@t3tools/plugin-api/ui",
  "effect/Context",
  "effect/Effect",
  "effect/Schema",
  "effect/Scope",
  "effect/crypto/SecureRandom",
  "react",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
] as const;

export const featureShareConfig = (key: string) => ({
  singleton: true,
  strictVersion: true,
  requiredVersion:
    key.startsWith("effect/") || key.startsWith("@effect/")
      ? featureHostCompatibility.effectVersion
      : key === "react" || key.startsWith("react/")
        ? featureHostCompatibility.reactVersion
        : (false as const),
});

export const makeFeatureHostShares = (modules: Readonly<Record<string, object>>) =>
  Object.fromEntries(
    Object.entries(modules).map(([key, module]) => {
      const shareConfig = featureShareConfig(key);
      return [
        key,
        { version: shareConfig.requiredVersion || "0.0.0", lib: () => module, shareConfig },
      ] as const;
    }),
  );
