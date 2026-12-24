import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import type { BrowserUiPluginRelease, UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { UiViewSurface, type UiViewIdentity } from "@t3tools/plugin-api/ui";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, rs } from "@rstest/core";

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
const nodeOnly = {
  ...feature,
  format: 29,
  pluginId: "example/node-only",
  operations: [],
  contributions: [],
  contexts: [
    {
      localId: "policy",
      version: 1,
      order: 10,
      policy: "required",
      maxTokens: 64,
      phases: ["start", "steer"],
    },
  ],
  artifacts: { node: feature.artifacts.node },
} as const satisfies FeaturePluginRelease;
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
const moduleFor = (release: BrowserUiPluginRelease) => ({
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
    const loader = rs.fn(async (release: BrowserUiPluginRelease) => moduleFor(release));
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

  it("keeps selected browser rules independent of remote load and activation", async () => {
    const browser = {
      ...feature,
      format: 29,
      pluginId: "example/browser",
      contributions: [
        { localId: "navigate", kind: "browser.toolbar", order: 0 },
        { localId: "reload", kind: "browser.menu", order: 0 },
        { localId: "title", kind: "browser.panel", order: 0 },
        {
          localId: "policy",
          kind: "browser.navigation.deny",
          order: 0,
          origins: ["https://blocked.example"],
        },
      ],
    } satisfies FeaturePluginRelease;
    const module = {
      uiPlugin: {
        ...moduleFor(projectBrowserFeatures(select(browser)).plugins[0]!.release).uiPlugin,
        contributions: [
          { localId: "navigate", kind: "browser.toolbar", Component: () => null },
          { localId: "reload", kind: "browser.menu", Component: () => null },
          { localId: "title", kind: "browser.panel", Component: () => null },
          { localId: "policy", kind: "browser.navigation.deny" },
        ],
      },
    };
    const loaded = await initializeFederatedFeaturePlugins(
      undefined,
      select(browser),
      async () => module,
    );
    try {
      const snapshot = getUiComposition().getSnapshot();
      expect(snapshot.diagnostics).toEqual([]);
      expect(getUiComposition().deniesPreviewNavigation("https://BLOCKED.example:443/page")).toBe(
        true,
      );
      for (const url of [
        "http://blocked.example/page",
        "https://blocked.example:444/page",
        "https://blocked.example.other/page",
        "https://sub.blocked.example/page",
      ]) {
        expect(getUiComposition().deniesPreviewNavigation(url)).toBe(false);
      }
      expect(
        [snapshot.browserToolbar, snapshot.browserMenu, snapshot.browserPanels].map((entries) =>
          entries.map(({ id }) => id),
        ),
      ).toEqual([
        ["example/browser/navigate"],
        ["example/browser/reload"],
        ["example/browser/title"],
      ]);
    } finally {
      loaded.dispose();
    }
    const unavailable = () => {
      throw new Error("remote unavailable");
    };
    for (const loader of [
      unavailable,
      async () => ({ uiPlugin: { ...module.uiPlugin, activate: unavailable } }),
    ]) {
      const failed = await initializeFederatedFeaturePlugins(undefined, select(browser), loader);
      try {
        expect(getUiComposition().getSnapshot().browserToolbar).toEqual([]);
        expect(getUiComposition().deniesPreviewNavigation("https://blocked.example/")).toBe(true);
      } finally {
        failed.dispose();
      }
    }
    const loadDisabled = rs.fn(async () => module);
    const disabled = await initializeFederatedFeaturePlugins(
      undefined,
      { format: 1, plugins: [{ enabled: false, release: browser }] },
      loadDisabled,
    );
    try {
      expect(loadDisabled).not.toHaveBeenCalled();
      expect(getUiComposition().deniesPreviewNavigation("https://blocked.example/")).toBe(false);
    } finally {
      disabled.dispose();
    }
  });

  it("combines feature and UI-only contributions in the existing ordered registry", async () => {
    const loader = rs.fn(async (release: BrowserUiPluginRelease) => moduleFor(release));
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

  it("omits Node-only and unsupported releases from the web loader", async () => {
    const unsupported = {
      ...feature,
      format: 28,
      pluginId: "example/unsupported",
    } satisfies FeaturePluginRelease;
    const loader = rs.fn(async (release: BrowserUiPluginRelease) => moduleFor(release));
    const loaded = await initializeFederatedFeaturePlugins(
      select(ui),
      {
        format: 1,
        plugins: [
          ...select(unsupported).plugins,
          ...select(nodeOnly).plugins,
          ...select(feature).plugins,
        ],
      },
      loader,
    );
    try {
      expect(loader.mock.calls.map(([release]) => release.pluginId)).toEqual([
        ui.pluginId,
        feature.pluginId,
      ]);
      expect(
        getUiComposition()
          .getSnapshot()
          .toolbar.map((entry) => entry.id),
      ).toEqual(["example/ui/action", "example/feature/action"]);
    } finally {
      loaded.dispose();
    }
  });

  it.each([feature, nodeOnly])(
    "rejects overlapping ownership of $pluginId before evaluating any remote",
    (release) => {
      const loader = rs.fn(async (release: BrowserUiPluginRelease) => moduleFor(release));
      expect(() =>
        initializeFederatedFeaturePlugins(
          select({ ...ui, pluginId: release.pluginId }),
          select(release),
          loader,
        ),
      ).toThrow();
      expect(loader).not.toHaveBeenCalled();
    },
  );

  it.each(["effectVersion", "reactVersion", "hostApiVersion"] as const)(
    "rejects incompatible %s before evaluation while keeping other contributions",
    async (field) => {
      const loader = rs.fn(async (release: BrowserUiPluginRelease) => moduleFor(release));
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
    const loader = rs.fn(async () => layoutModule);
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

  it.each([
    ["the installed footer", {}, "example/layout/compact"],
    [
      "a custom build's footer first",
      { selectedReplacement: "example/built/compact" },
      "example/built/compact",
    ],
  ])("uses %s", async (_, override, expected) => {
    const built: UiPluginRelease = {
      ...ui,
      pluginId: "example/built",
      contributions: [
        { localId: "compact", kind: "replacement", order: 0, slots: ["controls", "toolbar"] },
      ],
    };
    const entry = `/federation/installed/${"a".repeat(64)}/web/mf-manifest.json`;
    const loaded = await initializeInstalledFeatures(
      { ...select(built), ...override },
      projectBrowserFeatures({
        ...select({
          ...layout,
          artifacts: { ...layout.artifacts, web: { ...layout.artifacts.web, entry } },
        }),
        selectedReplacement: "example/layout/compact",
      }),
      async (release) => ({
        uiPlugin: {
          ...layoutModule.uiPlugin,
          pluginId: release.pluginId,
          releaseId: release.releaseId,
          hostApiVersion: release.hostApiVersion,
        },
      }),
    );
    try {
      expect(getUiComposition().getSnapshot().replacement?.id).toBe(expected);
      expect(getUiComposition().getSnapshot().diagnostics).toEqual([]);
    } finally {
      loaded.dispose();
    }
  });

  it("boots with the built-in layout when no enabled plugin declares the replacement", async () => {
    const loader = rs.fn(async () => layoutModule);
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

describe("feature workspace startup", () => {
  const workspace: FeaturePluginRelease = {
    ...feature,
    pluginId: "example/workspace",
    contributions: [
      { localId: "overview", kind: "navigation.page", title: "Overview", order: 0 },
      { localId: "pane", kind: "workspace.panel", title: "Inspection", order: 0 },
    ],
  };
  const layout: UiPluginRelease = {
    ...ui,
    pluginId: "example/layout",
    contributions: [
      { localId: "compact", kind: "replacement", order: 0, slots: ["controls", "toolbar"] },
      { localId: "action", kind: "toolbar", order: 0 },
    ],
  };
  const uiSelection = {
    ...select(layout),
    selectedReplacement: "example/layout/compact",
  };
  const contributionsFor = (release: BrowserUiPluginRelease) =>
    release.contributions.map(({ localId, kind }) =>
      kind === "workspace.panel"
        ? { localId, kind, followActiveThread: true, Component: () => null }
        : { localId, kind, Component: () => null },
    );
  const moduleWith = (release: BrowserUiPluginRelease, activate?: () => void) => ({
    uiPlugin: {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "web",
      contributions: contributionsFor(release),
      ...(activate ? { activate } : {}),
    },
  });
  const composed = () => {
    const snapshot = getUiComposition().getSnapshot();
    return {
      replacement: snapshot.replacement?.id,
      toolbar: snapshot.toolbar.map(({ id }) => id),
      pages: snapshot.pages.map(({ id, title }) => [id, title]),
      workspacePanels: snapshot.workspacePanels.map(({ id, title, followActiveThread }) => [
        id,
        title,
        followActiveThread,
      ]),
      failed: snapshot.diagnostics.map(({ pluginId, stage }) => `${pluginId}:${stage}`).sort(),
    };
  };

  it("composes feature pages and panels beside a UI replacement when another feature fails to load", async () => {
    const loader = rs.fn(async (release: BrowserUiPluginRelease) => {
      if (release.pluginId === feature.pluginId) throw new Error("Artifact unavailable");
      return moduleWith(release);
    });
    const loaded = await initializeFederatedFeaturePlugins(
      uiSelection,
      { format: 1, plugins: [...select(feature).plugins, ...select(workspace).plugins] },
      loader,
    );
    try {
      expect(composed()).toEqual({
        replacement: "example/layout/compact",
        toolbar: ["example/layout/action"],
        pages: [["example/workspace/overview", "Overview"]],
        workspacePanels: [["example/workspace/pane", "Inspection", true]],
        failed: ["example/feature:load"],
      });
    } finally {
      loaded.dispose();
    }
  });

  it("keeps the UI replacement and other installed contributions when a panel feature fails activation", async () => {
    const entry = (name: string) => `/federation/installed/${name.repeat(64)}/web/mf-manifest.json`;
    const installed = (release: FeaturePluginRelease, digest: string): FeaturePluginRelease => ({
      ...release,
      artifacts: { ...feature.artifacts, web: { entry: entry(digest), expose: "./ui" } },
    });
    const loader = rs.fn(async (release: BrowserUiPluginRelease) =>
      moduleWith(
        release,
        release.pluginId === workspace.pluginId
          ? () => {
              throw new Error("Panel activation failed");
            }
          : undefined,
      ),
    );
    const loaded = await initializeInstalledFeatures(
      uiSelection,
      projectBrowserFeatures({
        format: 1,
        plugins: [
          ...select(installed(workspace, "a")).plugins,
          ...select(installed(feature, "b")).plugins,
        ],
      }),
      loader,
    );
    try {
      expect(composed()).toEqual({
        replacement: "example/layout/compact",
        toolbar: ["example/layout/action", "example/feature/action"],
        pages: [],
        workspacePanels: [],
        failed: ["example/workspace:activation", "example/workspace:load"],
      });
    } finally {
      loaded.dispose();
    }
  });
});

describe("feature browser contributions", () => {
  // TraceDecay's declared browser surface.
  const traceDecay = {
    ...feature,
    format: 29,
    pluginId: "tracedecay/workspace",
    operations: [],
    contributions: [
      { kind: "workspace.panel", localId: "agents", title: "TraceDecay Agents", order: 30 },
      {
        kind: "view.contribution",
        surface: "file.preview.actions",
        localId: "file-relationships",
        order: 30,
      },
      { kind: "navigation.page", localId: "squad", title: "TraceDecay Squad", order: 30 },
      { kind: "search.source", localId: "background-consumers", order: 40 },
      {
        kind: "composer.context.codec",
        localId: "background-context",
        order: 40,
        schemaVersion: 1,
      },
    ],
    artifacts: {
      ...feature.artifacts,
      web: {
        entry: `/federation/installed/${"c".repeat(64)}/web/mf-manifest.json`,
        expose: "./ui",
      },
    },
  } satisfies FeaturePluginRelease;
  const viewed: unknown[] = [];
  const traceDecayModule = (search: unknown = async () => ({ results: [] })) => ({
    uiPlugin: {
      pluginId: traceDecay.pluginId,
      releaseId: traceDecay.releaseId,
      hostApiVersion: traceDecay.hostApiVersion,
      target: "web",
      contributions: [
        {
          kind: "workspace.panel",
          localId: "agents",
          Component: () => null,
          followActiveThread: true,
        },
        {
          kind: "view.contribution",
          surface: "file.preview.actions",
          localId: "file-relationships",
          Component: (props: { data: { path: string; text: string } }) => {
            viewed.push(props.data);
            return createElement("i", null, props.data.text);
          },
        },
        { kind: "navigation.page", localId: "squad", Component: () => null },
        { kind: "search.source", localId: "background-consumers", search },
        {
          kind: "composer.context.codec",
          localId: "background-context",
          codec: { schemaVersion: 1, decode: (value: unknown) => value, prepare: () => ({}) },
        },
      ],
    },
  });
  const installed = () => projectBrowserFeatures(select(traceDecay));

  it("omits an inspectable feature even if its browser contributions are supported", () => {
    expect(installed().plugins).toHaveLength(1);
    expect(projectBrowserFeatures(select({ ...traceDecay, format: 28 })).plugins).toEqual([]);
  });

  it("composes all five producer kinds beside UI-only plugins", async () => {
    const loader = rs.fn(async (release: BrowserUiPluginRelease) =>
      release.pluginId === traceDecay.pluginId ? traceDecayModule() : moduleFor(release),
    );
    const loaded = await initializeInstalledFeatures(select(ui), installed(), loader);
    try {
      const snapshot = getUiComposition().getSnapshot();
      expect(snapshot.diagnostics).toEqual([]);
      expect(snapshot.toolbar.map(({ id }) => id)).toEqual(["example/ui/action"]);
      expect({
        panels: snapshot.workspacePanels.map(({ id, followActiveThread }) => [
          id,
          followActiveThread,
        ]),
        pages: snapshot.pages.map(({ id, title }) => [id, title]),
        views: snapshot.views.map(({ id, surface }) => [id, surface]),
        search: snapshot.searchSources.map(({ id }) => id),
        codecs: snapshot.contextCodecs.map(({ id, schemaVersion }) => [id, schemaVersion]),
      }).toEqual({
        panels: [["tracedecay/workspace/agents", true]],
        pages: [["tracedecay/workspace/squad", "TraceDecay Squad"]],
        views: [["tracedecay/workspace/file-relationships", "file.preview.actions"]],
        search: ["tracedecay/workspace/background-consumers"],
        codecs: [["tracedecay/workspace/background-context", 1]],
      });
    } finally {
      loaded.dispose();
    }
    expect(getUiComposition().getSnapshot().views).toEqual([]);
  });

  it("shares saved source bytes only with views the host admits", async () => {
    const loaded = await initializeInstalledFeatures(undefined, installed(), async () =>
      traceDecayModule(),
    );
    try {
      const registry = getUiComposition();
      const seen: UiViewIdentity[] = [];
      const render = (allowView: (view: UiViewIdentity) => boolean) =>
        renderToStaticMarkup(
          createElement(
            UiViewSurface,
            {
              registry,
              surface: "file.preview.actions",
              scope: { environmentId: "env", projectId: "project", threadId: "thread" },
              data: {
                path: "src/a.ts",
                text: "secret",
                initialLine: null,
                workspaceRevision: null,
              },
              allowView,
            },
            createElement("b", null, "host"),
          ),
        );
      viewed.length = 0;
      expect(
        render((view) => {
          seen.push(view);
          return false;
        }),
      ).toBe("<b>host</b>");
      expect(viewed).toEqual([]);
      const [entry] = registry.getSnapshot().views;
      expect(seen).toEqual([
        {
          id: "tracedecay/workspace/file-relationships",
          pluginId: traceDecay.pluginId,
          releaseId: traceDecay.releaseId,
          instanceId: entry?.instanceId,
          surface: "file.preview.actions",
        },
      ]);
      // Only literal true admits a view.
      expect(render((() => "yes") as unknown as () => boolean)).toBe("<b>host</b>");
      expect(render((view) => view.instanceId === entry?.instanceId)).toBe(
        "<b>host</b><i>secret</i>",
      );
      expect(viewed).toEqual([
        { path: "src/a.ts", text: "secret", initialLine: null, workspaceRevision: null },
      ]);
      expect(Object.isFrozen(viewed[0])).toBe(true);
    } finally {
      loaded.dispose();
    }
  });

  it("marks a producer with a missing handler unavailable without registering any part", async () => {
    const loaded = await initializeInstalledFeatures(undefined, installed(), async () =>
      traceDecayModule(null),
    );
    try {
      const snapshot = getUiComposition().getSnapshot();
      expect(snapshot.workspacePanels).toEqual([]);
      expect(snapshot.searchSources).toEqual([]);
      expect(snapshot.diagnostics).toMatchObject([
        {
          pluginId: "tracedecay/workspace",
          stage: "load",
          message: expect.stringContaining("search"),
        },
      ]);
    } finally {
      loaded.dispose();
    }
  });

  it("refuses feature-only kinds in a UI-only selection before evaluating any remote", () => {
    const loader = rs.fn(async (release: BrowserUiPluginRelease) => moduleFor(release));
    expect(() =>
      initializeInstalledFeatures(
        select({ ...ui, contributions: [{ kind: "search.source", localId: "find", order: 0 }] }),
        installed(),
        loader,
      ),
    ).toThrow();
    expect(loader).not.toHaveBeenCalled();
  });
});
