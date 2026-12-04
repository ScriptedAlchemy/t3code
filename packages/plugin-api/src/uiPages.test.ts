import { describe, expect, it } from "vite-plus/test";
import { createComposerUiRegistry } from "./uiRegistry.ts";
import type { UiPluginRelease } from "./uiRelease.ts";

describe("plugin pages", () => {
  it("owns routes and searchable settings by plugin and activation", () => {
    const release: UiPluginRelease = {
      format: 1,
      pluginId: "example/navigation",
      releaseId: "v1",
      hostApiVersion: "1",
      reactVersion: "19.3.0",
      artifacts: { web: { entry: "/plugins/pages/mf-manifest.json", expose: "./ui" } },
      contributions: [
        { kind: "search.source", localId: "search", order: 2 },
        { kind: "navigation.page", localId: "history", title: "History", order: 1 },
        {
          kind: "settings.page",
          localId: "limits",
          title: "Retention",
          order: 0,
          searchTerms: ["history depth"],
        },
      ],
    };
    const registry = createComposerUiRegistry({ format: 1, plugins: [{ enabled: true, release }] });
    const remote = {
      uiPlugin: {
        ...release,
        target: "web",
        contributions: release.contributions.map(({ kind, localId }) => ({
          kind,
          localId,
          ...(kind === "search.source"
            ? { search: async () => ({ results: [] }) }
            : { Component: () => null }),
        })),
      },
    };
    const unregister = registry.register(release, remote);
    expect(registry.getSnapshot().searchSources.map((s) => s.id)).toEqual([
      "example/navigation/search",
    ]);
    const pages = registry.getSnapshot().pages;
    expect(pages.map((page) => page.id)).toEqual([
      "example/navigation/limits",
      "example/navigation/history",
    ]);
    expect(pages[0]?.searchTerms).toEqual(["history depth"]);
    registry.reportRenderFailure(pages[0]!.id, new Error("render failed"));
    expect(registry.getSnapshot().pages.map((page) => page.id)).toEqual([pages[1]!.id]);
    unregister();
    expect(registry.getSnapshot().pages).toEqual([]);
    expect(registry.getSnapshot().searchSources).toEqual([]);
    registry.register(release, remote);
    expect(registry.getSnapshot().pages[0]?.instanceId).not.toBe(pages[0]?.instanceId);
  });
});
