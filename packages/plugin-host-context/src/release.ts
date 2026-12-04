import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import reactPackageJson from "react/package.json" with { type: "json" };

import { hostContextIdentity } from "./identity.ts";

export function hostContextRelease(
  entry = "/federation/host-context/mf-manifest.json",
): UiPluginRelease {
  return {
    format: 1,
    ...hostContextIdentity,
    reactVersion: reactPackageJson.version,
    contributions: [{ localId: "context", kind: "toolbar", order: 0 }],
    artifacts: { web: { entry, expose: "./ui" } },
  };
}
