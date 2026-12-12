import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import reactPackageJson from "react/package.json" with { type: "json" };

export const contextCodecIdentity = {
  pluginId: "t3/context-codec-fixture",
  releaseId: "v1",
  hostApiVersion: "1",
} as const;

export function contextCodecRelease(
  entry = "/federation/thread-context/mf-manifest.json",
): UiPluginRelease {
  return {
    format: 1,
    ...contextCodecIdentity,
    reactVersion: reactPackageJson.version,
    contributions: [
      { localId: "attach", kind: "toolbar", order: 30 },
      { localId: "excerpt", kind: "composer.context.codec", order: 30, schemaVersion: 1 },
    ],
    artifacts: { web: { entry, expose: "./context-codec" } },
  };
}
