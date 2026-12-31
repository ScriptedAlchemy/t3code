import { describe, expect, it } from "@rstest/core";
import {
  assertPluginSurfaceParity,
  PLUGIN_SURFACE_HOSTS,
  PLUGIN_SURFACE_KINDS,
  pluginParityGaps,
} from "@t3tools/plugin-api/surface-parity";

import { pluginRuntimeContributions } from "./contributions.ts";
import { PLUGIN_RUNTIME_HOSTED_KINDS } from "./protocol.ts";

const prLens = {
  format: 1,
  pluginId: "t3/pr-lens",
  releaseId: "1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  effectVersion: "4.0.0",
  contributions: [
    { localId: "diagrams", kind: "pull-request.code-view", label: "PR Lens", order: 10 },
  ],
  artifacts: {
    web: {
      entry: "/federation/installed/" + "a".repeat(64) + "/web/mf-manifest.json",
      expose: "./ui",
    },
  },
};

/** The surfaces TraceDecay's published feature release declares (tracedecay#6094). */
const traceDecay = {
  format: 29,
  pluginId: "tracedecay/workspace",
  releaseId: "1",
  hostApiVersion: "1",
  effectVersion: "4",
  reactVersion: "19.3.0",
  operations: [{ localId: "graph" }],
  contributions: [
    { localId: "agents", kind: "workspace.panel", title: "Agents", order: 0 },
    { localId: "squad", kind: "navigation.page", title: "Squad", order: 0 },
    {
      localId: "file-relationships",
      kind: "view.contribution",
      surface: "file.preview.actions",
      order: 0,
    },
    { localId: "decision-search", kind: "search.source", order: 0 },
  ],
  screens: [{ localId: "squad", placements: ["sidebar"] }, { localId: "symbol-search" }],
  tools: [{ localId: "decisions" }],
  domains: [{ localId: "decisions" }],
  contexts: [{ localId: "recall" }],
  artifacts: { node: {}, web: {} },
};

describe("plugin runtime parity", () => {
  it("claims a mobile runtime host exactly for the surfaces the runtime mounts", () => {
    for (const kind of PLUGIN_SURFACE_KINDS) {
      const mounted = (PLUGIN_RUNTIME_HOSTED_KINDS as ReadonlyArray<string>).includes(kind);
      expect({ kind, mobile: PLUGIN_SURFACE_HOSTS[kind].mobile === "web-runtime" }).toEqual({
        kind,
        mobile: mounted,
      });
      expect({ kind, nitro: PLUGIN_SURFACE_HOSTS[kind]["mobile-nitro"] === "web-runtime" }).toEqual(
        { kind, nitro: mounted },
      );
    }
  });

  it("hosts PR Lens on every client and lists it for the code view", () => {
    expect(() => assertPluginSurfaceParity(prLens)).not.toThrow();
    expect(
      pluginRuntimeContributions({ format: 1, plugins: [{ enabled: true, release: prLens }] }),
    ).toEqual([
      {
        id: "t3/pr-lens/diagrams",
        pluginId: "t3/pr-lens",
        releaseId: "1",
        surface: "pull-request.code-view",
        title: "PR Lens",
        order: 10,
      },
    ]);
  });

  it("hosts a navigation page on every client and lists it beside the code view", () => {
    const release = {
      ...prLens,
      contributions: [
        ...prLens.contributions,
        { localId: "overview", kind: "navigation.page", title: "Overview", order: 5 },
      ],
    };
    expect(() => assertPluginSurfaceParity(release)).not.toThrow();
    expect(
      pluginRuntimeContributions({ format: 1, plugins: [{ enabled: true, release }] }),
    ).toEqual([
      {
        id: "t3/pr-lens/overview",
        pluginId: "t3/pr-lens",
        releaseId: "1",
        surface: "navigation.page",
        title: "Overview",
        order: 5,
      },
      {
        id: "t3/pr-lens/diagrams",
        pluginId: "t3/pr-lens",
        releaseId: "1",
        surface: "pull-request.code-view",
        title: "PR Lens",
        order: 10,
      },
    ]);
  });

  it("hosts TraceDecay's file relationships on every client and lists them as a file action", () => {
    const release = {
      ...prLens,
      pluginId: "tracedecay/workspace",
      contributions: [
        {
          localId: "file-relationships",
          kind: "view.contribution",
          surface: "file.preview.actions",
          order: 30,
        },
      ],
    };
    expect(() => assertPluginSurfaceParity(release)).not.toThrow();
    expect(
      pluginRuntimeContributions({ format: 1, plugins: [{ enabled: true, release }] }),
    ).toEqual([
      {
        id: "tracedecay/workspace/file-relationships",
        pluginId: "tracedecay/workspace",
        releaseId: "1",
        surface: "view",
        view: "file.preview.actions",
        viewKind: "view.contribution",
        title: "file-relationships",
        order: 30,
      },
    ]);
  });

  it("hosts a sidebar collection policy on every client and lists it for its page", () => {
    const rows = {
      ...prLens,
      pluginId: "example/rows",
      contributions: [
        { localId: "rows", kind: "sidebar.collection", fields: ["visibility"], order: 0 },
      ],
    };
    expect(() => assertPluginSurfaceParity(rows)).not.toThrow();
    expect(
      pluginRuntimeContributions({ format: 1, plugins: [{ enabled: true, release: rows }] }),
    ).toEqual([
      {
        id: "example/rows/rows",
        pluginId: "example/rows",
        releaseId: "1",
        surface: "sidebar.collection",
        title: "rows",
        order: 0,
      },
    ]);
  });

  it("reports TraceDecay's surfaces that a mobile client cannot host yet", () => {
    const missing = pluginParityGaps(traceDecay)
      .map(({ kind }) => kind)
      .sort();
    const expected = [
      "navigation.page",
      "search.source",
      "view.contribution:file.preview.actions",
      "workspace.panel",
    ].filter((kind) => !(PLUGIN_RUNTIME_HOSTED_KINDS as ReadonlyArray<string>).includes(kind));
    expect(missing).toEqual(expected);
  });
});
