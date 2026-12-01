import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { describe, expect, it, vi } from "vite-plus/test";

import { initializeFederatedFeaturePlugins } from "./featurePlugins";
import { getUiComposition } from "./uiComposition";

const feature: FeaturePluginRelease = {
  format: 1,
  pluginId: "example/feature",
  releaseId: "v1",
  ...featureHostCompatibility,
  operations: [{ localId: "query", version: "1", scope: "thread", access: "read" }],
  contributions: [{ localId: "action", kind: "toolbar", order: 1 }],
  artifacts: {
    node: { entry: "file:///plugins/feature/mf-manifest.json", expose: "./feature" },
    web: { entry: "/federation/feature/mf-manifest.json", expose: "./ui" },
  },
};
const ui: UiPluginRelease = {
  format: 1,
  pluginId: "example/ui",
  releaseId: "v1",
  hostApiVersion: feature.hostApiVersion,
  reactVersion: feature.reactVersion,
  contributions: [{ localId: "action", kind: "toolbar", order: 0 }],
  artifacts: { web: { entry: "/federation/ui/mf-manifest.json", expose: "./ui" } },
};

const select = <Release>(release: Release) => ({
  format: 1 as const,
  plugins: [{ enabled: true, release }],
});
const moduleFor = (release: UiPluginRelease) => ({
  uiPlugin: {
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    hostApiVersion: release.hostApiVersion,
    target: "web",
    contributions: [{ localId: "action", kind: "toolbar", Component: () => null }],
  },
});

describe("feature UI startup", () => {
  it("combines feature and UI-only contributions in the existing ordered registry", async () => {
    const loader = vi.fn(async (release: UiPluginRelease) => moduleFor(release));
    const loaded = await initializeFederatedFeaturePlugins(select(ui), select(feature), loader);
    try {
      expect(
        getUiComposition()
          .getSnapshot()
          .toolbar.map((entry) => entry.id),
      ).toEqual(["example/ui/action", "example/feature/action"]);
      expect(getUiComposition().getSnapshot().diagnostics).toEqual([]);
    } finally {
      loaded.dispose();
    }
  });

  it("rejects overlapping plugin ownership before evaluating any remote", () => {
    const loader = vi.fn(async (release: UiPluginRelease) => moduleFor(release));
    expect(() =>
      initializeFederatedFeaturePlugins(
        select({ ...ui, pluginId: feature.pluginId }),
        select(feature),
        loader,
      ),
    ).toThrow();
    expect(loader).not.toHaveBeenCalled();
  });

  it.each(["effectVersion", "reactVersion", "hostApiVersion"] as const)(
    "rejects incompatible %s before evaluation while keeping other contributions",
    async (field) => {
      const loader = vi.fn(async (release: UiPluginRelease) => moduleFor(release));
      const loaded = await initializeFederatedFeaturePlugins(
        select(ui),
        select({ ...feature, [field]: "0.0.0" }),
        loader,
      );
      try {
        expect(loader).toHaveBeenCalledOnce();
        expect(loader.mock.calls[0]?.[0].pluginId).toBe(ui.pluginId);
        expect(
          getUiComposition()
            .getSnapshot()
            .toolbar.map((entry) => entry.id),
        ).toEqual(["example/ui/action"]);
        expect(
          getUiComposition()
            .getSnapshot()
            .diagnostics.map(({ pluginId }) => pluginId),
        ).toEqual(["example/feature"]);
      } finally {
        loaded.dispose();
      }
    },
  );
});
