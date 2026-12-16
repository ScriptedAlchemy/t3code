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
const contextFeature: FeaturePluginRelease = {
  ...feature,
  format: 6,
  pluginId: "example/context",
  releaseId: "context-v1",
  operations: [],
  contributions: [],
  contexts: [
    {
      localId: "policy",
      version: 1,
      order: 10,
      policy: "required",
      maxTokens: 256,
      phases: ["start", "steer"],
    },
  ],
  artifacts: { node: feature.artifacts.node },
};
const threadKindFeature: FeaturePluginRelease = {
  ...feature,
  format: 7,
  pluginId: "example/thread-kinds",
  releaseId: "thread-kinds-v1",
  operations: [],
  contributions: [],
  threadKinds: [
    {
      localId: "review",
      contractVersion: "1",
      configVersion: 1,
      routing: { type: "builtin", localId: "chat", contractVersion: "1" },
      continuation: { type: "builtin", localId: "chat", contractVersion: "1" },
    },
  ],
  artifacts: { node: feature.artifacts.node },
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
  it("evaluates only compatible installed web artifacts and respects disabled and Node-only owners", async () => {
    const base = `/api/plugin-registry/installed/${"b".repeat(64)}`;
    const entry = `${base}/web/assets/app.js`;
    const plugin = (pluginId: string, path: string) => ({
      release: { ...ui, pluginId, artifacts: { web: { entry: path, expose: "./ui" } } },
      effectVersion: featureHostCompatibility.effectVersion,
    });
    const loader = vi.fn(async (release: UiPluginRelease) => moduleFor(release));
    const loaded = await initializeFederatedFeaturePlugins(
      { format: 1, plugins: [{ enabled: false, release: ui }] },
      select(contextFeature),
      loader,
      {
        format: 1,
        plugins: [
          plugin(ui.pluginId, entry),
          plugin(contextFeature.pluginId, entry),
          ...[
            `https://other.example${entry}`,
            "/api/plugin-registry/installed/invalid/web/app.js",
            `${base}/node/app.js`,
            `${base}/web/../node/app.js`,
            `${base}/web/%2e%2e/app.js`,
            `${base}/web/a\\b.js`,
            `${base}/web//app.js`,
            `${entry}?version=1`,
            `${entry}#hash`,
          ].map((path, index) => plugin(`test/path${index}`, path)),
          { ...plugin("test/effect", entry), effectVersion: "0.0.0" },
          ...["hostApiVersion", "reactVersion"].map((key) => {
            const item = plugin(`test/${key}`, entry);
            return { ...item, release: { ...item.release, [key]: "0.0.0" } };
          }),
          plugin("test/installed", entry),
        ],
      },
    );
    try {
      expect(loader).toHaveBeenCalledExactlyOnceWith(plugin("test/installed", entry).release);
      expect(loaded.registry.getSnapshot().toolbar.map(({ id }) => id)).toEqual([
        "test/installed/action",
      ]);
    } finally {
      loaded.dispose();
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

  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ])(
    "rejects Node-only ownership overlap before loading: feature=%s UI=%s",
    (featureEnabled, uiEnabled) => {
      const loader = vi.fn(async (release: UiPluginRelease) => moduleFor(release));
      for (const nodeFeature of [contextFeature, threadKindFeature]) {
        expect(() =>
          initializeFederatedFeaturePlugins(
            {
              format: 1,
              plugins: [{ enabled: uiEnabled, release: { ...ui, pluginId: nodeFeature.pluginId } }],
            },
            { format: 1, plugins: [{ enabled: featureEnabled, release: nodeFeature }] },
            loader,
          ),
        ).toThrow();
      }
      expect(loader).not.toHaveBeenCalled();
    },
  );

  it("loads browser contributions in a mixed catalog without loading the Node-only remote", async () => {
    const loader = vi.fn(async (release: UiPluginRelease) => moduleFor(release));
    const loaded = await initializeFederatedFeaturePlugins(
      select(ui),
      {
        format: 1,
        plugins: [
          { enabled: true, release: contextFeature },
          { enabled: true, release: threadKindFeature },
          { enabled: true, release: feature },
        ],
      },
      loader,
    );
    try {
      expect(loaded.registry.getSnapshot().toolbar.map((entry) => entry.id)).toEqual([
        "example/ui/action",
        "example/feature/action",
      ]);
      expect(loaded.registry.getSnapshot().diagnostics).toEqual([]);
      expect(loader.mock.calls.map(([release]) => release.pluginId).sort()).toEqual([
        "example/feature",
        "example/ui",
      ]);
    } finally {
      loaded.dispose();
    }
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

  it("merges a parsed descriptor document exactly like the same baked UI input", async () => {
    const input = {
      format: 1,
      plugins: [{ enabled: true, release: ui }],
      selectedReplacement: "example/layout/compact",
    };
    const compose = async (uiInput: unknown) => {
      const loader = vi.fn(async (release: UiPluginRelease) =>
        release.pluginId === layout.pluginId ? layoutModule : moduleFor(release),
      );
      const loaded = await initializeFederatedFeaturePlugins(uiInput, select(layout), loader);
      try {
        const snapshot = getUiComposition().getSnapshot();
        return {
          toolbar: snapshot.toolbar.map((entry) => entry.id),
          replacement: snapshot.replacement?.id,
          diagnostics: snapshot.diagnostics,
          loaded: loader.mock.calls.map(([release]) => release.pluginId),
        };
      } finally {
        loaded.dispose();
      }
    };
    expect(await compose(JSON.parse(JSON.stringify(input)))).toEqual(
      await compose(JSON.stringify(input)),
    );
    expect(await compose(input)).toEqual({
      toolbar: ["example/ui/action"],
      replacement: "example/layout/compact",
      diagnostics: [],
      loaded: ["example/ui", "example/layout"],
    });
  });
});
