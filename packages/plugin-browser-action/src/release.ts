import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import reactPackageJson from "react/package.json" with { type: "json" };

import { browserActionIdentity } from "./identity.ts";

export function browserActionRelease(
  entry = "/federation/browser-action/mf-manifest.json",
): UiPluginRelease {
  return {
    format: 1,
    ...browserActionIdentity,
    reactVersion: reactPackageJson.version,
    contributions: [
      {
        localId: "example-policy",
        kind: "browser.navigation.deny",
        origins: ["https://blocked.example"],
        order: 0,
      },
      { localId: "navigate", kind: "browser.toolbar", order: 10 },
      { localId: "menu-reload", kind: "browser.menu", order: 10 },
      { localId: "page-title", kind: "browser.panel", order: 10 },
    ],
    artifacts: { web: { entry, expose: "./ui" } },
  };
}
