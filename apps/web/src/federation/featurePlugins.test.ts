import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { describe, expect, it, vi } from "vite-plus/test";

import { projectBrowserFeatures } from "@t3tools/plugin-api/browser-selection";
import { initializeFederatedFeaturePlugins, initializeInstalledFeatures } from "./featurePlugins";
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
  it("admits only verified local browser targets for installed features", async () => {
    const loader = vi.fn(async (release: UiPluginRelease) => moduleFor(release));
    const installed = (entry: string) =>
      projectBrowserFeatures(
        select({
          ...feature,
          artifacts: { ...feature.artifacts, web: { ...feature.artifacts.web, entry } },
        }),
      );
    const entry = `/federation/installed/${"a".repeat(64)}/web/mf-manifest.json`;
    expect(() =>
      initializeInstalledFeatures(
        undefined,
        installed("https://publisher.example" + entry),
        loader,
      ),
    ).toThrow();
    expect(loader).not.toHaveBeenCalled();
    const loaded = await initializeInstalledFeatures(select(ui), installed(entry), loader);
    try {
      expect(
        getUiComposition()
          .getSnapshot()
          .toolbar.map((item) => item.id),
      ).toEqual(["example/ui/action", "example/feature/action"]);
    } finally {
      loaded.dispose();
    }
  });

  it("loads the operator-selected editor alongside a paired feature without exposing Node entries", async () => {
    const entry = (digest: string) =>
      `/federation/installed/${digest.repeat(64)}/web/mf-manifest.json`;
    const editor = {
      ...ui,
      effectVersion: feature.effectVersion,
      contributions: [{ localId: "plain", kind: "composer.editor", order: 0 }],
      artifacts: { web: { ...ui.artifacts.web, entry: entry("a") } },
    } as const;
    const selection = projectBrowserFeatures({
      format: 1,
      selectedEditor: "example/ui/plain",
      plugins: [
        { enabled: true, release: editor },
        {
          enabled: true,
          release: {
            ...feature,
            artifacts: {
              ...feature.artifacts,
              web: { ...feature.artifacts.web, entry: entry("b") },
            },
          },
        },
      ],
    });
    expect(selection.plugins[1]?.release.artifacts).not.toHaveProperty("node");
    const installed = await initializeInstalledFeatures(undefined, selection, async (release) => {
      const module = moduleFor(release);
      return release.pluginId === editor.pluginId
        ? {
            uiPlugin: {
              ...module.uiPlugin,
              contributions: [{ localId: "plain", kind: "composer.editor", Component: () => null }],
            },
          }
        : module;
    });
    try {
      const snapshot = installed.registry.getSnapshot();
      expect(snapshot.editor?.id).toBe("example/ui/plain");
      expect(snapshot.toolbar.map((item) => item.id)).toEqual(["example/feature/action"]);
    } finally {
      installed.dispose();
    }
  });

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

describe("feature composer replacement startup", () => {
  const layout: FeaturePluginRelease = {
    ...feature,
    pluginId: "example/layout",
    contributions: [
      { localId: "compact", kind: "replacement", order: 0, slots: ["controls", "toolbar"] },
    ],
  };
  const layoutModule = {
    uiPlugin: {
      pluginId: layout.pluginId,
      releaseId: layout.releaseId,
      hostApiVersion: layout.hostApiVersion,
      target: "web",
      contributions: [{ localId: "compact", kind: "replacement", Component: () => null }],
    },
  };

  it("selects a replacement contributed by a feature plugin", async () => {
    const loader = vi.fn(async () => layoutModule);
    const loaded = await initializeFederatedFeaturePlugins(
      { format: 1, plugins: [], selectedReplacement: "example/layout/compact" },
      select(layout),
      loader,
    );
    try {
      expect(getUiComposition().getSnapshot().replacement?.id).toBe("example/layout/compact");
      expect(getUiComposition().getSnapshot().diagnostics).toEqual([]);
    } finally {
      loaded.dispose();
    }
  });

  it("boots with the built-in layout when no enabled plugin declares the replacement", async () => {
    const loader = vi.fn(async () => layoutModule);
    const loaded = await initializeFederatedFeaturePlugins(
      { format: 1, plugins: [], selectedReplacement: "example/layout/compact" },
      { format: 1, plugins: [{ enabled: false, release: layout }] },
      loader,
    );
    try {
      expect(getUiComposition().getSnapshot().replacement).toBeNull();
      expect(getUiComposition().getSnapshot().diagnostics).toEqual([]);
    } finally {
      loaded.dispose();
    }
    expect(loader).not.toHaveBeenCalled();
  });
});
