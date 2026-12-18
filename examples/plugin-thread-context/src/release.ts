import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";

import { threadContextIdentity } from "./identity.ts";

export function threadContextRelease(
  nodeEntry: string,
  webEntry = "/federation/thread-context/mf-manifest.json",
): FeaturePluginRelease {
  return {
    format: 1,
    ...threadContextIdentity,
    ...featureHostCompatibility,
    operations: [{ localId: "thread-context", version: "1", scope: "thread", access: "read" }],
    contributions: [{ localId: "context", kind: "toolbar", order: 40 }],
    artifacts: {
      node: { entry: nodeEntry, expose: "./feature" },
      web: { entry: webEntry, expose: "./ui" },
    },
  };
}
