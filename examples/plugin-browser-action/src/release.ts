import type { BrowserUiPluginRelease } from "@t3tools/plugin-api/ui-release";
import reactPackageJson from "react/package.json" with { type: "json" };

import { browserActionIdentity } from "./identity.ts";

export const browserActionRelease = {
  format: 1,
  ...browserActionIdentity,
  reactVersion: reactPackageJson.version,
  contributions: [
    { localId: "navigate", kind: "browser.toolbar", order: 10 },
    { localId: "menu-reload", kind: "browser.menu", order: 10 },
    { localId: "page-title", kind: "browser.panel", order: 10 },
    {
      localId: "deny-test-origin",
      kind: "browser.navigation.deny",
      order: 10,
      origins: ["https://blocked.example"],
    },
  ],
  artifacts: { web: { entry: "/mf-manifest.json", expose: "./ui" } },
} as const satisfies BrowserUiPluginRelease;
