import { describe, expect, it } from "@rstest/core";
import {
  assertPluginSurfaceParity,
  PLUGIN_SURFACE_HOSTS,
  PLUGIN_SURFACE_KINDS,
  pluginParityGaps,
} from "@t3tools/plugin-api/surface-parity";

import {
  isPluginRuntimeKind,
  pluginRuntimeContributions,
  pluginRuntimeKind,
} from "./contributions.ts";
import {
  PLUGIN_RUNTIME_HOSTED_KINDS,
  PluginRuntimeMount,
  type PluginRuntimeHostedKind,
} from "./protocol.ts";
import { MOBILE_VIEW_HOSTED_KINDS, MOBILE_VIEW_PLACEMENTS } from "./viewPlacements.ts";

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

/** What each mount the runtime page accepts places: its surface, or a host view by name. */
type MountMember = {
  readonly members?: ReadonlyArray<MountMember>;
  readonly fields?: {
    readonly surface: { readonly literal: string };
    readonly view?: { readonly literal?: string; readonly literals?: ReadonlyArray<string> };
  };
};
// A mount that is itself a union of host views places each of its members.
const placementsOf = (member: MountMember): ReadonlyArray<string> => {
  if (member.members) return member.members.flatMap(placementsOf);
  const { surface, view } = member.fields!;
  if (!view) return [surface.literal];
  // One mount may place several host views, such as a file's actions and its preview.
  return (view.literals ?? [view.literal ?? ""]).map((name) => `view:${name}`);
};
const MOUNT_PLACEMENTS = (PluginRuntimeMount.members as ReadonlyArray<MountMember>).flatMap(
  placementsOf,
);
/**
 * Placements of a mount the runtime accepts but no client hosts yet: the batched rows page, until
 * both apps' lists render it on device. Nothing may list them as hosted meanwhile.
 */
const PENDING_PLACEMENTS: ReadonlySet<string> = new Set([
  "view:timeline.message",
  "view:timeline.actions",
  "view:sidebar.thread",
]);
const placementOf = (kind: string) => {
  const [head, view] = kind.split(":");
  // Both intent hooks run under one headless mount per send.
  if (kind.startsWith("composer.intent.")) return "composer.intent";
  // A codec runs under one headless mount per send, search or pick.
  if (kind === "composer.context.codec") return "composer.context";
  // The toolbar and the active editor are two parts of one composer mount.
  if (kind === "toolbar" || kind === "composer.editor") return "composer.surface";
  if (head?.startsWith("view.")) return `view:${view}`;
  return head?.startsWith("browser.") ? "browser" : kind;
};

const probe = (contribution: Record<string, unknown>) => ({
  localId: "probe",
  order: 3,
  ...contribution,
});
const linkedItems = (kind: string) => probe({ kind, surface: "thread.linked-items" });
const threadDetails = (kind: string) => probe({ kind, surface: "thread.details" });

/**
 * One schema-valid declaration per hosted kind. Typed over the hosted kinds, so a kind the runtime
 * claims fails type checking until the runtime is shown to list it.
 */
const CONTRIBUTION_PROBES: {
  readonly [K in Exclude<PluginRuntimeHostedKind, "screen.view">]: Record<string, unknown>;
} = {
  "pull-request.code-view": probe({ kind: "pull-request.code-view", label: "Probe" }),
  "view.contribution:thread.linked-items": linkedItems("view.contribution"),
  "view.decorator:thread.linked-items": linkedItems("view.decorator"),
  "view.replacement:thread.linked-items": linkedItems("view.replacement"),
  "view.contribution:thread.details": threadDetails("view.contribution"),
  "view.decorator:thread.details": threadDetails("view.decorator"),
  "view.replacement:thread.details": threadDetails("view.replacement"),
  "view.contribution:file.preview.actions": probe({
    kind: "view.contribution",
    surface: "file.preview.actions",
  }),
  "view.decorator:file.preview.actions": probe({
    kind: "view.decorator",
    surface: "file.preview.actions",
  }),
  "view.replacement:file.preview.actions": probe({
    kind: "view.replacement",
    surface: "file.preview.actions",
  }),
  "view.contribution:file.preview": probe({ kind: "view.contribution", surface: "file.preview" }),
  "view.decorator:file.preview": probe({ kind: "view.decorator", surface: "file.preview" }),
  "view.replacement:file.preview": probe({ kind: "view.replacement", surface: "file.preview" }),
  "view.contribution:settings.section": probe({
    kind: "view.contribution",
    surface: "settings.section",
  }),
  "view.decorator:settings.section": probe({ kind: "view.decorator", surface: "settings.section" }),
  "view.replacement:settings.section": probe({
    kind: "view.replacement",
    surface: "settings.section",
  }),
  "settings.page": probe({ kind: "settings.page", title: "Probe" }),
  "navigation.page": probe({ kind: "navigation.page", title: "Probe" }),
  command: probe({ kind: "command", title: "Probe", scope: "thread" }),
  "composer.intent.prepare": probe({ kind: "composer.intent.prepare", fields: ["text"] }),
  "composer.intent.validate": probe({ kind: "composer.intent.validate", required: true }),
  "composer.context.codec": probe({ kind: "composer.context.codec", schemaVersion: 2 }),
  "composer.drafts": probe({ kind: "composer.drafts" }),
  toolbar: probe({ kind: "toolbar" }),
  "sidebar.collection": probe({ kind: "sidebar.collection", fields: ["visibility"] }),
  "search.source": probe({ kind: "search.source" }),
  "browser.toolbar": probe({ kind: "browser.toolbar" }),
  "browser.menu": probe({ kind: "browser.menu" }),
  "browser.panel": probe({ kind: "browser.panel" }),
  "workspace.panel": probe({ kind: "workspace.panel", title: "Probe" }),
};

/** A release with one surface of a kind. A live view is no contribution: the release names it. */
const releaseOf = (kind: PluginRuntimeHostedKind): Record<string, unknown> =>
  kind === "screen.view"
    ? { ...prLens, contributions: [], views: ["probe"] }
    : { ...prLens, contributions: [CONTRIBUTION_PROBES[kind]] };

const listed = (release: Record<string, unknown>, enabled = true) =>
  pluginRuntimeContributions({ format: 1, plugins: [{ enabled, release }] });

describe("plugin runtime placement gate", () => {
  it("mounts every hosted kind and hosts every mount", () => {
    const hosted = [...new Set(PLUGIN_RUNTIME_HOSTED_KINDS.map(placementOf))].sort();
    expect(hosted).toEqual(
      [...new Set(MOUNT_PLACEMENTS)]
        .filter((placement) => !PENDING_PLACEMENTS.has(placement))
        .sort(),
    );
  });

  it("hosts nothing a mount awaiting device evidence places", () => {
    for (const placement of PENDING_PLACEMENTS) {
      expect(MOUNT_PLACEMENTS).toContain(placement);
      expect(PLUGIN_RUNTIME_HOSTED_KINDS.map(placementOf)).not.toContain(placement);
      for (const kind of PLUGIN_SURFACE_KINDS.filter((entry) => placementOf(entry) === placement))
        expect({ kind, mobile: PLUGIN_SURFACE_HOSTS[kind].mobile }).toEqual({ kind, mobile: null });
    }
  });

  it("has a probe for exactly the hosted kinds", () => {
    expect([...Object.keys(CONTRIBUTION_PROBES), "screen.view"].sort()).toEqual(
      [...PLUGIN_RUNTIME_HOSTED_KINDS].sort(),
    );
  });

  it.each([...PLUGIN_RUNTIME_HOSTED_KINDS])("lists an enabled %s for its placement", (kind) => {
    const release = releaseOf(kind);
    expect(() => assertPluginSurfaceParity(release)).not.toThrow();
    const entries = listed(release);
    expect(entries.map((entry) => [entry.id, pluginRuntimeKind(entry)])).toEqual([
      ["t3/pr-lens/probe", kind],
    ]);
    expect(entries.every((entry) => isPluginRuntimeKind(entry, kind))).toBe(true);
    expect(listed(release, false)).toEqual([]);
  });

  it("keeps a listed view the parity table does not host off every mobile placement", () => {
    const unhosted = PLUGIN_SURFACE_KINDS.filter(
      (kind) =>
        kind.startsWith("view.") &&
        !(PLUGIN_RUNTIME_HOSTED_KINDS as ReadonlyArray<string>).includes(kind),
    );
    expect(unhosted.length).toBeGreaterThan(0);
    for (const kind of unhosted) {
      const [viewKind, surface] = kind.split(":");
      const entries = listed({ ...prLens, contributions: [probe({ kind: viewKind, surface })] });
      expect(entries.map(pluginRuntimeKind)).toEqual([kind]);
      expect(
        entries.filter((entry) => isPluginRuntimeKind(entry, ...PLUGIN_RUNTIME_HOSTED_KINDS)),
      ).toEqual([]);
      expect(PLUGIN_SURFACE_HOSTS[kind].mobile).toBeNull();
    }
  });
});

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

  it("hosts on mobile exactly the view kinds the placement table lists", () => {
    expect(
      PLUGIN_RUNTIME_HOSTED_KINDS.filter((kind) => kind.startsWith("view.")).toSorted(),
    ).toEqual([...MOBILE_VIEW_HOSTED_KINDS].toSorted());
    const viewKinds = PLUGIN_SURFACE_KINDS.filter((kind) => kind.startsWith("view."));
    for (const kind of viewKinds) {
      const [viewKind, surface] = kind.split(":") as [string, keyof typeof MOBILE_VIEW_PLACEMENTS];
      const placed = (MOBILE_VIEW_PLACEMENTS[surface] as ReadonlyArray<string>).includes(viewKind);
      expect({ kind, hosted: PLUGIN_SURFACE_HOSTS[kind].mobile === "web-runtime" }).toEqual({
        kind,
        hosted: placed,
      });
    }
    // A file lists contributions it can open, and never a view that wraps the native file view.
    const listedOnFile = (
      view: string,
      viewKind: "view.contribution" | "view.decorator" | "view.replacement",
    ) =>
      isPluginRuntimeKind(
        { surface: "view", view, viewKind },
        "view.contribution:file.preview.actions",
        "view.contribution:file.preview",
      );
    expect(listedOnFile("file.preview", "view.contribution")).toBe(true);
    expect(listedOnFile("file.preview.actions", "view.contribution")).toBe(true);
    expect(listedOnFile("file.preview", "view.decorator")).toBe(false);
    expect(listedOnFile("file.preview", "view.replacement")).toBe(false);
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
