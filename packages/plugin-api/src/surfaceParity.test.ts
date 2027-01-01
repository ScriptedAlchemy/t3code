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

/**
 * Releases already installed on users' machines and companions their publishers ship. The parity
 * check must read every field they carry, so a release can only fail for a surface a client cannot
 * host, never for a field the table forgot.
 */

type Shape = { readonly format: number; readonly fields: ReadonlyArray<string> };

/** Field sets of releases in the field, from older installs through current companions. */
const INSTALLED_SHAPES: Record<string, Shape> = {
  "cpa-v3.1.4": {
    format: 2,
    fields: ["effectVersion", "preparations", "providers", "usageLimitSources"],
  },
  "pr-lens-v5": { format: 1, fields: ["contributions", "effectVersion", "reactVersion"] },
  "pstack-0.15.49": {
    format: 29,
    fields: ["contributions", "effectVersion", "operations", "reactVersion"],
  },
  "pstack-0.16.0": {
    format: 29,
    fields: [
      "contributions",
      "effectVersion",
      "modelRoles",
      "operations",
      "reactVersion",
      "skillPack",
    ],
  },
  "tla-ts-v1": {
    format: 29,
    fields: [
      "contexts",
      "contributions",
      "effectVersion",
      "evidence",
      "operations",
      "projectWorkers",
      "reactVersion",
      "tools",
    ],
  },
  // A companion that declares native input and brings its own instructions as feature context.
  "native-input-companion": {
    format: 29,
    fields: [
      "contexts",
      "contributions",
      "effectVersion",
      "nativeInput",
      "operations",
      "previews",
      "reactVersion",
      "tools",
    ],
  },
  "skills-library-v1": {
    format: 29,
    fields: ["contributions", "effectVersion", "operations", "providedServices", "reactVersion"],
  },
  "model-evaluations-1.0.0": {
    format: 29,
    fields: ["contributions", "effectVersion", "modelEvaluation", "operations", "reactVersion"],
  },
  "history-v6": {
    format: 29,
    fields: [
      "contributions",
      "effectVersion",
      "historySearch",
      "operations",
      "reactVersion",
      "screens",
    ],
  },
  "managed-gh-v1": {
    format: 29,
    fields: ["agentCommands", "contributions", "effectVersion", "operations", "reactVersion"],
  },
  "tracedecay-v1.0.0-beta.152": {
    format: 29,
    fields: [
      "contexts",
      "contributions",
      "domains",
      "effectVersion",
      "evidence",
      "finalizations",
      "operations",
      "projectStorage",
      "projectWorkers",
      "providedServices",
      "reactVersion",
      "tools",
    ],
  },
  "tracedecay-v1.0.0-beta.162": {
    format: 29,
    fields: [
      "contexts",
      "contributions",
      "domains",
      "effectVersion",
      "evidence",
      "finalizations",
      "operations",
      "projectStorage",
      "projectStorageWatch",
      "projectWorkers",
      "reactVersion",
      "screens",
      "skillPack",
      "tools",
    ],
  },
};

const OBJECT_FIELDS = new Set([
  "effectVersion",
  "reactVersion",
  "skillPack",
  "modelEvaluation",
  "historySearch",
  "nativeInput",
]);

function releaseOf(
  releaseId: string,
  { format, fields }: Shape,
  contributions: ReadonlyArray<unknown> = [],
) {
  const release: Record<string, unknown> = {
    format,
    pluginId: `installed/${releaseId}`,
    releaseId,
    hostApiVersion: "1",
    artifacts: { web: { entry: "web/mf-manifest.json", expose: "./ui" } },
  };
  for (const field of fields)
    release[field] =
      field === "contributions"
        ? contributions
        : field === "effectVersion" || field === "reactVersion"
          ? "1"
          : OBJECT_FIELDS.has(field)
            ? {}
            : [];
  return release;
}

/** The contributions of the TraceDecay companion pinned in t3-plugins (1.0.0-beta.152). */
const TRACEDECAY_CONTRIBUTIONS: ReadonlyArray<{
  readonly localId: string;
  readonly kind: string;
  readonly surface?: string;
  readonly order: number;
}> = [
  { localId: "agents", kind: "workspace.panel", order: 0 },
  {
    localId: "file-relationships",
    kind: "view.contribution",
    surface: "file.preview.actions",
    order: 0,
  },
  { localId: "squad", kind: "navigation.page", order: 0 },
  { localId: "summaries", kind: "settings.page", order: 0 },
  { localId: "decision-search", kind: "search.source", order: 0 },
];

/** That companion as `@tracedecay/t3-companion-*` publishes it: one release per platform. */
const traceDecayCompanion = () => {
  const release = releaseOf(
    "tracedecay-v1.0.0-beta.152",
    INSTALLED_SHAPES["tracedecay-v1.0.0-beta.152"]!,
    [...TRACEDECAY_CONTRIBUTIONS],
  );
  return {
    format: 1,
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    variants: [
      { platform: "darwin", architecture: "arm64", release },
      { platform: "linux", architecture: "x64", release },
      { platform: "win32", architecture: "x64", release },
    ],
  };
};

/** The clients the shared table leaves without a host for a kind; unknown kinds have none. */
const unhosted = (kind: string) =>
  PLUGIN_CLIENTS.filter(
    (client) =>
      !Object.hasOwn(PLUGIN_SURFACE_HOSTS, kind) ||
      PLUGIN_SURFACE_HOSTS[kind as keyof typeof PLUGIN_SURFACE_HOSTS][client] === null,
  );

describe("plugin surface parity across installed and published releases", () => {
  it.each(Object.entries(INSTALLED_SHAPES))(
    "reads every field of the installed %s release",
    (releaseId, shape) => {
      expect(pluginParityGaps(releaseOf(releaseId, shape))).toEqual([]);
    },
  );

  it("reports an older release by its surface, not by a field it cannot read", () => {
    const followV3 = releaseOf("follow-v3", INSTALLED_SHAPES["pr-lens-v5"]!, [
      { localId: "pane", kind: "workspace.panel", order: 20, title: "Follow" },
    ]);
    const clients = unhosted("workspace.panel");
    expect(pluginParityGaps(followV3)).toEqual(
      clients.length === 0
        ? []
        : [{ id: "installed/follow-v3/pane", kind: "workspace.panel", clients }],
    );
  });

  it("holds a published companion to the same table as a release built here", () => {
    const companion = traceDecayCompanion();
    const expected = TRACEDECAY_CONTRIBUTIONS.flatMap((contribution) => {
      const kind =
        contribution.surface === undefined
          ? contribution.kind
          : `${contribution.kind}:${contribution.surface}`;
      const clients = unhosted(kind);
      return clients.length === 0
        ? []
        : [{ id: `installed/tracedecay-v1.0.0-beta.152/${contribution.localId}`, kind, clients }];
    });
    expect(pluginParityGaps(companion)).toEqual(expected);
  });

  it("names each gap of a companion once, not once per platform", () => {
    const companion = traceDecayCompanion();
    const release = {
      ...companion.variants[0]!.release,
      contributions: [{ localId: "x", kind: "future.kind", order: 0 }],
    };
    const variants = companion.variants.map((variant) => ({ ...variant, release }));
    expect(pluginParityGaps({ ...companion, variants })).toEqual([
      {
        id: "installed/tracedecay-v1.0.0-beta.152/x",
        kind: "future.kind",
        clients: [...PLUGIN_CLIENTS],
      },
    ]);
    expect(() => assertPluginSurfaceParity({ ...companion, variants })).toThrow(
      /^Plugin surfaces lack a host on some clients: [^;]*\(future\.kind\) on web, desktop, mobile, mobile-nitro\.$/,
    );
  });

  it("refuses a companion when any one platform's release has a gap", () => {
    const companion = traceDecayCompanion();
    const clean = { ...companion.variants[0]!.release, contributions: [] };
    const gap = { ...clean, contributions: [{ localId: "x", kind: "future.kind", order: 0 }] };
    const [darwin, linux, windows] = companion.variants;
    expect(
      pluginParityGaps({
        ...companion,
        variants: [darwin, linux, windows].map((variant) => ({ ...variant!, release: clean })),
      }),
    ).toEqual([]);
    expect(
      pluginParityGaps({
        ...companion,
        variants: [
          { ...darwin!, release: clean },
          { ...linux!, release: gap },
          { ...windows!, release: clean },
        ],
      }).map(({ kind }) => kind),
    ).toEqual(["future.kind"]);
  });
});
