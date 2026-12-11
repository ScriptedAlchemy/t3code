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
    contributions: [
      { localId: "context", kind: "toolbar", order: 0 },
      { localId: "message", kind: "view.decorator", surface: "timeline.message", order: 0 },
      { localId: "actions", kind: "view.contribution", surface: "timeline.actions", order: 0 },
      { localId: "sidebar", kind: "view.decorator", surface: "sidebar.thread", order: 0 },
      { localId: "details", kind: "view.decorator", surface: "thread.details", order: 0 },
      { localId: "file", kind: "view.replacement", surface: "file.preview", order: 0 },
      { localId: "links", kind: "view.decorator", surface: "thread.linked-items", order: 0 },
      { localId: "settings", kind: "view.decorator", surface: "settings.section", order: 0 },
    ],
    artifacts: { web: { entry, expose: "./ui" } },
  };
}
