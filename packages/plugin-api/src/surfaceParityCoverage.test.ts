import { describe, expect, it } from "@rstest/core";

import { FeaturePluginRelease } from "./featureRelease.ts";
import { NativePluginRelease } from "./nativeRelease.ts";
import { ProviderPluginRelease } from "./release.ts";
import {
  assertPluginSurfaceParity,
  PLUGIN_CLIENTS,
  PLUGIN_SURFACE_HOSTS,
  PLUGIN_SURFACE_KINDS,
  type PluginSurfaceKind,
  pluginParityGaps,
  pluginSurfaceParity,
} from "./surfaceParity.ts";
import { BrowserUiPluginRelease, UiViewKind, UiViewName } from "./uiMetadata.ts";

type Release = Record<string, unknown>;

const PLUGIN_ID = "t3/parity-probe";
const base: Release = {
  format: 29,
  pluginId: PLUGIN_ID,
  releaseId: "1",
  hostApiVersion: "1",
  effectVersion: "4",
  reactVersion: "19.3.0",
  artifacts: { node: {}, web: {} },
};
const native: Release = {
  format: 2,
  pluginId: PLUGIN_ID,
  releaseId: "1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  reactNativeVersion: "0.83",
  effectVersion: "4",
  runtimeVersion: "1",
  platforms: ["ios", "android"],
  requiredCapabilities: [],
  artifact: { entry: "native/mf-manifest.json", expose: "./native", container: "probe" },
};

const contribution = (kind: string, extra: Release = {}): Release => ({
  ...base,
  contributions: [{ localId: "probe", kind, order: 0, ...extra }],
});

/**
 * One minimal release per surface kind. Typed over every kind, so a new surface fails type
 * checking until it has a release here that the production checker must discover.
 */
const viewProbes = Object.fromEntries(
  UiViewKind.literals.flatMap((kind) =>
    UiViewName.literals.map((surface) => [
      `${kind}:${surface}`,
      () => [contribution(kind, { surface })],
    ]),
  ),
) as { readonly [K in Extract<PluginSurfaceKind, `view.${string}:${string}`>]: () => Release[] };

const PROBES: { readonly [K in PluginSurfaceKind]: () => ReadonlyArray<Release> } = {
  "pull-request.code-view": () => [contribution("pull-request.code-view", { label: "Probe" })],
  toolbar: () => [contribution("toolbar")],
  decorator: () => [contribution("decorator")],
  replacement: () => [contribution("replacement")],
  "composer.editor": () => [contribution("composer.editor")],
  "composer.drafts": () => [contribution("composer.drafts")],
  "composer.layout": () => [contribution("composer.layout")],
  "composer.intent.prepare": () => [contribution("composer.intent.prepare")],
  "composer.intent.validate": () => [contribution("composer.intent.validate")],
  "composer.context.codec": () => [contribution("composer.context.codec")],
  "navigation.page": () => [contribution("navigation.page")],
  "settings.page": () => [contribution("settings.page")],
  "workspace.panel": () => [contribution("workspace.panel")],
  "search.source": () => [contribution("search.source")],
  command: () => [contribution("command")],
  "sidebar.collection": () => [contribution("sidebar.collection")],
  "browser.toolbar": () => [contribution("browser.toolbar")],
  "browser.menu": () => [contribution("browser.menu")],
  "browser.panel": () => [contribution("browser.panel")],
  "browser.navigation.deny": () => [contribution("browser.navigation.deny")],
  ...viewProbes,
  installation: () => [base],
  screen: () => [{ ...base, screens: [{ localId: "probe" }] }],
  "screen.placement:sidebar": () => [
    { ...base, screens: [{ localId: "probe", placements: ["sidebar"] }] },
  ],
  "screen.placement:thread-actions": () => [
    { ...base, screens: [{ localId: "probe", placements: ["thread-actions"] }] },
  ],
  "screen.placement:composer-actions": () => [
    { ...base, screens: [{ localId: "probe", placements: ["composer-actions"] }] },
  ],
  "screen.view": () => [{ ...base, screens: [{ localId: "probe", view: true }] }],
  "settings.model-role": () => [{ ...base, modelRoles: [{ localId: "probe" }] }],
  provider: () => [{ ...base, format: 2, providers: [{ localId: "probe" }] }],
  "provider.preparation": () => [{ ...base, format: 2, preparations: [{ localId: "probe" }] }],
  preview: () => [{ ...base, previews: [{ localId: "probe" }] }],
  "native.page": () => [
    { ...native, pages: [{ localId: "probe", title: "Probe" }] },
    contribution("settings.page"),
  ],
  tool: () => [{ ...base, tools: [{ localId: "probe" }] }],
  server: () => [{ ...base, domains: [{ localId: "probe" }] }],
};

/**
 * The hosts the checker must report for each probe. A paired native page takes Nitro's host from
 * the web page it pairs with (the probe pairs a settings page), never from its own row.
 */
const expectedHosts = (kind: PluginSurfaceKind) =>
  kind === "native.page"
    ? {
        ...PLUGIN_SURFACE_HOSTS[kind],
        "mobile-nitro": PLUGIN_SURFACE_HOSTS["settings.page"]["mobile-nitro"],
      }
    : PLUGIN_SURFACE_HOSTS[kind];

const nullClients = (kind: PluginSurfaceKind) =>
  PLUGIN_CLIENTS.filter((client) => expectedHosts(kind)[client] === null);

const kindsOf = (input: unknown) => pluginSurfaceParity(input).map(({ kind }) => kind as string);

const schemaFields = (schema: unknown): ReadonlyArray<string> => {
  const fields = (schema as { fields?: Record<string, unknown> }).fields;
  if (fields) return Object.keys(fields);
  const members = (schema as { members?: ReadonlyArray<unknown> }).members;
  return members ? members.flatMap(schemaFields) : [];
};

describe("plugin surface parity coverage", () => {
  it("has a probe release for exactly the surface kinds the table hosts", () => {
    expect(Object.keys(PROBES).sort()).toEqual([...PLUGIN_SURFACE_KINDS].sort());
  });

  it.each([...PLUGIN_SURFACE_KINDS])("discovers %s with its table row", (kind) => {
    const surfaces = pluginSurfaceParity(PROBES[kind]());
    const found = surfaces.filter((surface) => surface.kind === kind);
    expect(found.length).toBeGreaterThan(0);
    for (const surface of found) expect(surface.hosts).toEqual(expectedHosts(kind));
    // Nothing in a minimal release falls through to an unhosted placeholder kind.
    expect(
      surfaces.filter((surface) => !Object.hasOwn(PLUGIN_SURFACE_HOSTS, surface.kind)),
    ).toEqual([]);
  });

  it.each([...PLUGIN_SURFACE_KINDS])(
    "rejects %s on exactly the clients its row leaves without a host",
    (kind) => {
      const releases = PROBES[kind]();
      const missing = nullClients(kind);
      const gaps = pluginParityGaps(releases).filter((gap) => gap.kind === kind);
      if (missing.length === 0) {
        expect(gaps).toEqual([]);
        return;
      }
      expect(gaps.length).toBeGreaterThan(0);
      for (const gap of gaps) expect(gap.clients).toEqual(missing);
      expect(() => assertPluginSurfaceParity(releases)).toThrow(
        `(${kind}) on ${missing.join(", ")}`,
      );
    },
  );

  it("never registers a row that no client hosts", () => {
    const inert = PLUGIN_SURFACE_KINDS.filter(
      (kind) => nullClients(kind).length === PLUGIN_CLIENTS.length,
    );
    expect(inert).toEqual([]);
  });

  it("classifies every field a feature, UI, provider or native release schema accepts", () => {
    const webFields = new Set([
      ...schemaFields(FeaturePluginRelease),
      ...schemaFields(BrowserUiPluginRelease),
      ...schemaFields(ProviderPluginRelease),
    ]);
    expect(webFields.size).toBeGreaterThan(10);
    expect([...webFields]).toEqual(
      expect.arrayContaining(["contributions", "providers", "screens"]),
    );
    const nativeFields = schemaFields(NativePluginRelease);
    expect(nativeFields).toContain("pages");
    const unclassified = (release: Release, fields: Iterable<string>) =>
      [...fields].filter(
        (field) =>
          field !== "pluginId" &&
          kindsOf({ ...release, [field]: [] }).includes(`<unknown field> ${field}`),
      );
    expect(unclassified(base, webFields)).toEqual([]);
    expect(unclassified(native, nativeFields)).toEqual([]);
  });

  it("rejects a contribution with no kind", () => {
    const release = { ...base, contributions: [{ localId: "probe", order: 0 }] };
    expect(pluginParityGaps(release)).toEqual([
      { id: `${PLUGIN_ID}/probe`, kind: "<missing kind>", clients: [...PLUGIN_CLIENTS] },
    ]);
    expect(() => assertPluginSurfaceParity(release)).toThrow("<missing kind>");
  });

  it.each([...UiViewKind.literals])("rejects %s with a missing or unknown surface", (kind) => {
    expect(pluginParityGaps(contribution(kind))).toEqual([
      { id: `${PLUGIN_ID}/probe`, kind: `${kind}:<missing surface>`, clients: [...PLUGIN_CLIENTS] },
    ]);
    expect(() =>
      assertPluginSurfaceParity(contribution(kind, { surface: "future.surface" })),
    ).toThrow(`(${kind}:future.surface) on ${PLUGIN_CLIENTS.join(", ")}`);
  });

  it("rejects a screen placement no client draws", () => {
    for (const placement of ["future-placement", 7]) {
      const release = { ...base, screens: [{ localId: "probe", placements: [placement] }] };
      expect(pluginParityGaps(release).map(({ kind, clients }) => ({ kind, clients }))).toEqual([
        {
          kind: `screen.placement:${typeof placement === "string" ? placement : "<invalid>"}`,
          clients: [...PLUGIN_CLIENTS],
        },
      ]);
    }
  });

  it("rejects pages on a release that is not native", () => {
    expect(kindsOf({ ...base, pages: [{ localId: "probe" }] })).toContain("<unknown field> pages");
    expect(() => assertPluginSurfaceParity({ ...base, pages: [] })).toThrow(
      "<unknown field> pages",
    );
  });

  it("rejects a native page paired only with another plugin's or a non-page contribution", () => {
    const page = { ...native, pages: [{ localId: "probe", title: "Probe" }] };
    for (const partner of [
      { ...contribution("settings.page"), pluginId: "t3/other" },
      contribution("workspace.panel"),
      { ...base, contributions: [{ localId: "other", kind: "navigation.page", order: 0 }] },
    ]) {
      const gaps = pluginParityGaps([page, partner]).filter(({ kind }) =>
        kind.startsWith("native.page"),
      );
      expect(gaps).toEqual([
        { id: `${PLUGIN_ID}/probe`, kind: "native.page:unpaired", clients: [...PLUGIN_CLIENTS] },
      ]);
    }
  });

  it.each(["navigation.page", "settings.page"] as const)(
    "gives a native page paired with a %s that page's Nitro host",
    (pageKind) => {
      const surfaces = pluginSurfaceParity([
        { ...native, pages: [{ localId: "probe", title: "Probe" }] },
        contribution(pageKind),
      ]).filter(({ kind }) => kind === "native.page");
      expect(surfaces.map(({ hosts }) => hosts)).toEqual([
        {
          ...PLUGIN_SURFACE_HOSTS["native.page"],
          "mobile-nitro": PLUGIN_SURFACE_HOSTS[pageKind]["mobile-nitro"],
        },
      ]);
    },
  );

  it("discovers surfaces in every companion variant and every release of a plugin", () => {
    const companion = {
      format: 1,
      variants: [{ release: PROBES.tool()[0] }, { release: PROBES["workspace.panel"]()[0] }],
    };
    expect(kindsOf(companion)).toEqual(["installation", "tool", "installation", "workspace.panel"]);
    expect(kindsOf([companion, PROBES.preview()[0]])).toContain("preview");
    expect(pluginParityGaps(companion).map(({ kind }) => kind)).toEqual(
      nullClients("workspace.panel").length === 0 ? [] : ["workspace.panel"],
    );
  });

  it("refuses input that is not a release", () => {
    for (const input of [null, "release", 1, [null]])
      expect(() => pluginSurfaceParity(input)).toThrow("A plugin release must be a JSON object.");
    expect(() => pluginSurfaceParity({ format: 1, variants: [{}] })).toThrow(
      "A release variant has no release.",
    );
  });
});
