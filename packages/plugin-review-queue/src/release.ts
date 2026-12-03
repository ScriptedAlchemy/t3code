import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import reactPackageJson from "react/package.json" with { type: "json" };

import { reviewQueueIdentity } from "./identity.ts";

export function reviewQueueRelease(
  entry = "/federation/review-queue/mf-manifest.json",
): UiPluginRelease {
  return {
    format: 1,
    ...reviewQueueIdentity,
    reactVersion: reactPackageJson.version,
    contributions: [
      {
        localId: "queue",
        kind: "pull-request.code-view",
        label: "Review queue",
        order: 0,
      },
    ],
    artifacts: { web: { entry, expose: "./ui" } },
  };
}
