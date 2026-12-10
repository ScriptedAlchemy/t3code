import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import reactPackageJson from "react/package.json" with { type: "json" };

import { draftActionIdentity } from "./identity.ts";

export function draftActionRelease(
  entry = "/federation/draft-action/mf-manifest.json",
): UiPluginRelease {
  return {
    format: 1,
    ...draftActionIdentity,
    reactVersion: reactPackageJson.version,
    contributions: [
      { localId: "insert", kind: "toolbar", order: 10 },
      { localId: "validate", kind: "composer.intent.validate", order: 10, required: true },
    ],
    artifacts: { web: { entry, expose: "./ui" } },
  };
}

export function draftPagesRelease(
  entry = "/federation/draft-action/mf-manifest.json",
): UiPluginRelease {
  return {
    format: 1,
    pluginId: "t3/draft-pages-fixture",
    releaseId: "v1",
    hostApiVersion: "1",
    reactVersion: reactPackageJson.version,
    artifacts: { web: { entry, expose: "./pages" } },
    contributions: [
      { kind: "navigation.page", localId: "guide", order: 0, title: "Draft validation guide" },
      {
        kind: "settings.page",
        localId: "preferences",
        order: 1,
        title: "Draft guide preferences",
        fields: [
          {
            id: "showExample",
            kind: "boolean",
            label: "Show draft example",
            scopes: ["project", "environment"],
            default: true,
          },
        ],
      },
      { kind: "search.source", localId: "search", order: 2 },
    ],
  };
}
