import { describe, expect, it } from "@rstest/core";

import { FeatureUiContributionDeclaration } from "./featureReleaseUi.ts";
import {
  assertPluginSurfaceParity,
  PLUGIN_CLIENTS,
  PLUGIN_CONTRIBUTION_KINDS,
  PLUGIN_SURFACE_HOSTS,
  PLUGIN_SURFACE_KINDS,
  pluginParityGaps,
  pluginSurfaceParity,
} from "./surfaceParity.ts";
import { BrowserUiContributionDeclaration, UiViewKind, UiViewName } from "./uiMetadata.ts";

const declaredKinds = (schema: { readonly members: ReadonlyArray<unknown> }) =>
  schema.members.flatMap((member) => {
    const kind = (member as { fields: { kind: { literals?: unknown[]; literal?: unknown } } })
      .fields.kind;
    return (kind.literals ?? [kind.literal]) as string[];
  });

const prLens = {
  format: 1,
  pluginId: "t3/pr-lens",
  releaseId: "1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  contributions: [
    { localId: "diagrams", kind: "pull-request.code-view", label: "PR Lens", order: 10 },
  ],
  artifacts: { web: { entry: "web/mf-manifest.json", expose: "./ui" } },
};

describe("plugin surface parity", () => {
  it("names every contribution kind a release schema accepts", () => {
    const schemaKinds = new Set([
      ...declaredKinds(FeatureUiContributionDeclaration),
      ...declaredKinds(BrowserUiContributionDeclaration),
    ]);
    expect([...schemaKinds].sort()).toEqual([...PLUGIN_CONTRIBUTION_KINDS].sort());
    for (const kind of UiViewKind.literals)
      for (const surface of UiViewName.literals)
        expect(PLUGIN_SURFACE_KINDS).toContain(`${kind}:${surface}`);
  });

  it("gives every surface kind a row for every client", () => {
    expect(Object.keys(PLUGIN_SURFACE_HOSTS).sort()).toEqual([...PLUGIN_SURFACE_KINDS].sort());
    for (const kind of PLUGIN_SURFACE_KINDS)
      expect(Object.keys(PLUGIN_SURFACE_HOSTS[kind]).sort()).toEqual([...PLUGIN_CLIENTS].sort());
  });

  it("lists the PR Lens code view with its hosts", () => {
    expect(pluginSurfaceParity(prLens)).toEqual([
      { id: "t3/pr-lens", kind: "installation", hosts: PLUGIN_SURFACE_HOSTS.installation },
      {
        id: "t3/pr-lens/diagrams",
        kind: "pull-request.code-view",
        hosts: PLUGIN_SURFACE_HOSTS["pull-request.code-view"],
      },
    ]);
  });

  it("accepts provider, node-only and companion releases", () => {
    const provider = {
      format: 2,
      pluginId: "t3/cpa",
      releaseId: "1",
      hostApiVersion: "1",
      effectVersion: "4",
      providers: [],
      preparations: [{ localId: "cliproxy" }],
      artifacts: { node: {}, web: {} },
    };
    const nodeOnly = {
      format: 29,
      pluginId: "t3/managed-gh",
      releaseId: "1",
      hostApiVersion: "1",
      effectVersion: "4",
      reactVersion: "19",
      operations: [],
      contributions: [],
      domains: [{ localId: "gh" }],
      tools: [{ localId: "status" }],
      artifacts: { node: {} },
    };
    expect(() => assertPluginSurfaceParity(provider)).not.toThrow();
    expect(() => assertPluginSurfaceParity(nodeOnly)).not.toThrow();
    expect(() =>
      assertPluginSurfaceParity({
        format: 1,
        variants: [{ release: nodeOnly }, { release: provider }],
      }),
    ).not.toThrow();
  });

  it("refuses surfaces, kinds and fields a client cannot host", () => {
    const toolbar = {
      ...prLens,
      contributions: [{ localId: "search", kind: "toolbar", order: 0 }],
    };
    expect(pluginParityGaps(toolbar)).toEqual(
      PLUGIN_SURFACE_HOSTS.toolbar.mobile === null
        ? [{ id: "t3/pr-lens/search", kind: "toolbar", clients: ["mobile", "mobile-nitro"] }]
        : [],
    );
    expect(() =>
      assertPluginSurfaceParity({
        ...prLens,
        contributions: [{ localId: "x", kind: "future.kind", order: 0 }],
      }),
    ).toThrow("t3/pr-lens/x (future.kind) on web, desktop, mobile, mobile-nitro");
    expect(() => assertPluginSurfaceParity({ ...prLens, futureField: [] })).toThrow(
      "<unknown field> futureField",
    );
  });

  it("requires a native page to pair with a web page of the same plugin", () => {
    const native = {
      format: 1,
      pluginId: "t3/pr-lens",
      releaseId: "1",
      hostApiVersion: "1",
      reactVersion: "19",
      reactNativeVersion: "0.83",
      effectVersion: "4",
      runtimeVersion: "1",
      platforms: ["ios", "android"],
      requiredCapabilities: [],
      pages: [
        { localId: "overview", title: "Overview", presentation: "page", locations: ["settings"] },
      ],
      artifact: { entry: "native/mf-manifest.json", expose: "./native", container: "lens" },
    };
    expect(pluginParityGaps(native).map(({ kind }) => kind)).toContain("native.page:unpaired");
    const paired = pluginSurfaceParity([
      native,
      {
        ...prLens,
        contributions: [
          { localId: "overview", kind: "navigation.page", title: "Overview", order: 0 },
        ],
      },
    ]).find(({ kind }) => kind.startsWith("native.page"));
    expect(paired?.kind).toBe("native.page");
  });
});
