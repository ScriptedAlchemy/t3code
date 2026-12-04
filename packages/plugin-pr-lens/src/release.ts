import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import reactPackageJson from "react/package.json" with { type: "json" };

import { prLensIdentity } from "./identity.ts";

export function prLensRelease(entry = "/federation/pr-lens/mf-manifest.json"): UiPluginRelease {
  return {
    format: 1,
    ...prLensIdentity,
    reactVersion: reactPackageJson.version,
    contributions: [
      { localId: "diagrams", kind: "pull-request.code-view", label: "PR Lens", order: 10 },
    ],
    artifacts: { web: { entry, expose: "./ui" } },
  };
}
