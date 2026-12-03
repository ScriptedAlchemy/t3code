import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import reactPackageJson from "react/package.json" with { type: "json" };

import { followIdentity } from "./identity.ts";

export function followRelease(entry = "/federation/follow/mf-manifest.json"): UiPluginRelease {
  return {
    format: 1,
    ...followIdentity,
    reactVersion: reactPackageJson.version,
    contributions: [{ localId: "pane", kind: "workspace.panel", order: 20, title: "Follow" }],
    artifacts: { web: { entry, expose: "./ui" } },
  };
}
