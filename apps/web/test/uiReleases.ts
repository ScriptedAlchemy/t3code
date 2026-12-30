import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";

export { composerLayoutRelease } from "@t3tools/plugin-demos/composer-layout";
export { draftActionRelease } from "@t3tools/plugin-demos/draft-action";

// Matches the published build pinned by scripts/stage-composer-federation.ts.
export const followRelease: UiPluginRelease = {
  format: 1,
  pluginId: "t3/follow",
  releaseId: "follow-v2",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  contributions: [{ localId: "pane", kind: "workspace.panel", order: 20, title: "Follow" }],
  artifacts: { web: { entry: "/federation/follow/mf-manifest.json", expose: "./ui" } },
};
