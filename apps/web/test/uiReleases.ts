import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";

// These declarations match the published builds pinned by scripts/stage-composer-federation.ts.
function release(
  name: string,
  releaseId: string,
  contributions: UiPluginRelease["contributions"],
): UiPluginRelease {
  return {
    format: 1,
    pluginId: `t3/${name}`,
    releaseId,
    hostApiVersion: "1",
    reactVersion: "19.3.0",
    contributions,
    artifacts: { web: { entry: `/federation/${name}/mf-manifest.json`, expose: "./ui" } },
  };
}

export const composerLayoutRelease = release("composer-layout", "composer-layout-v3", [
  { localId: "plain-editor", kind: "composer.editor", order: 0 },
  { localId: "frame", kind: "decorator", order: 10 },
  { localId: "compact", kind: "replacement", order: 0, slots: ["controls", "toolbar"] },
]);

export const draftActionRelease = release("draft-action", "draft-action-v2", [
  { localId: "insert", kind: "toolbar", order: 10 },
  { localId: "validate", kind: "composer.intent.validate", order: 10, required: true },
]);

export const followRelease = release("follow", "follow-v2", [
  { localId: "pane", kind: "workspace.panel", order: 20, title: "Follow" },
]);
