import * as Effect from "effect/Effect";
import { PluginScreenDeclaration } from "@t3tools/contracts/pluginScreens";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { describe, expect, it } from "@rstest/core";

import { BrowserFeatureSelection } from "./browserSelection.ts";
import { projectFeatureUiRelease } from "./featureReleaseUi.ts";
import { defineFeatureService, implementFeatureService } from "./featureServices.ts";
import { createComposerUiRegistry } from "./uiRegistry.ts";
import {
  BrowserUiPluginRelease,
  decodeBrowserUiPluginSelection,
  decodeUiPluginSelection,
  validateUiPluginIdentity,
  validateUiReleaseCompatibility,
  type UiPluginRelease,
} from "./uiRelease.ts";

const release = (overrides: Partial<UiPluginRelease> = {}): UiPluginRelease => ({
  format: 1,
  pluginId: "example/layout",
  releaseId: "v1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  contributions: [
    { localId: "compact", kind: "replacement", order: 0, slots: ["controls", "toolbar"] },
  ],
  artifacts: { web: { entry: "/plugins/layout/mf-manifest.json", expose: "./ui" } },
  ...overrides,
});

describe("UI release selection", () => {
  it("accepts a web-only release without a provider or Node artifact and selects one replacement", () => {
    const selection = {
      format: 1,
      plugins: [{ enabled: true, release: release() }],
      selectedReplacement: "example/layout/compact",
    };
    expect(decodeUiPluginSelection(selection)).toMatchObject({
      selectedReplacement: "example/layout/compact",
      plugins: [
        {
          enabled: true,
          release: {
            pluginId: "example/layout",
            contributions: [
              { localId: "compact", kind: "replacement", slots: ["controls", "toolbar"] },
            ],
            artifacts: { web: { entry: "/plugins/layout/mf-manifest.json", expose: "./ui" } },
          },
        },
      ],
    });
  });

  it.each([
    ["declared by no release", { selectedReplacement: "other/layout/compact" }],
    ["declared by a disabled plugin", { plugins: [{ enabled: false, release: release() }] }],
  ])("drops a replacement %s so the composer keeps its built-in layout", (_, overrides) => {
    const decoded = decodeUiPluginSelection({
      format: 1,
      plugins: [{ enabled: true, release: release() }],
      selectedReplacement: "example/layout/compact",
      ...overrides,
    });
    expect(decoded).not.toHaveProperty("selectedReplacement");
  });

  it.each([
    { contributions: [] },
    { pluginId: "../layout" },
    { contributions: [{ localId: "bad/id", kind: "toolbar", order: 0 }] },
    { contributions: [{ localId: "toolbar", kind: "toolbar", order: Infinity }] },
    { contributions: [{ localId: "compact", kind: "replacement", order: 0, slots: ["toolbar"] }] },
    {
      contributions: [
        { localId: "compact", kind: "replacement", order: 0, slots: ["toolbar", "toolbar"] },
      ],
    },
    {
      contributions: [
        { localId: "same", kind: "toolbar", order: 0 },
        { localId: "same", kind: "decorator", order: 1 },
      ],
    },
    { artifacts: { node: { entry: "/node.js", expose: "./ui" } } },
    { contributions: [{ localId: "pane", kind: "workspace.panel", order: 0 }] },
    { contributions: [{ localId: "pane", kind: "workspace.panel", order: 0, title: "   " }] },
    { contributions: [{ localId: "page", kind: "navigation.page", order: 0, title: " Page" }] },
  ])("rejects malformed declarations before activation: %j", (overrides) => {
    expect(() =>
      decodeUiPluginSelection({
        format: 1,
        plugins: [{ enabled: true, release: { ...release(), ...overrides } }],
      }),
    ).toThrow();
  });

  it("rejects duplicate releases and requires exact UI and React compatibility", () => {
    expect(() =>
      decodeUiPluginSelection({
        format: 1,
        plugins: [
          { enabled: false, release: release() },
          { enabled: true, release: release({ releaseId: "v2" }) },
        ],
      }),
    ).toThrow(Error);
    const host = { hostApiVersion: "1", reactVersion: "19.3.0" };
    expect(() => validateUiReleaseCompatibility(release(), host)).not.toThrow();
    expect(() => validateUiReleaseCompatibility(release({ hostApiVersion: "2" }), host)).toThrow(
      Error,
    );
    expect(() =>
      validateUiReleaseCompatibility(release({ reactVersion: "^19.3.0" }), host),
    ).toThrow(Error);
  });

  it("checks remote release identity and every declared implementation", () => {
    const uiPlugin = {
      pluginId: "example/layout",
      releaseId: "v1",
      hostApiVersion: "1",
      target: "web",
      contributions: [{ localId: "compact", kind: "replacement", Component: () => null }],
    };
    expect(validateUiPluginIdentity({ uiPlugin }, release())).toBe(uiPlugin);
    expect(() =>
      validateUiPluginIdentity({ uiPlugin: { ...uiPlugin, releaseId: "v2" } }, release()),
    ).toThrow(Error);
    expect(() =>
      validateUiPluginIdentity({ uiPlugin: { ...uiPlugin, contributions: [] } }, release()),
    ).toThrow(Error);
    expect(() =>
      validateUiPluginIdentity(
        {
          uiPlugin: {
            ...uiPlugin,
            contributions: [{ localId: "compact", kind: "toolbar", Component: () => null }],
          },
        },
        release(),
      ),
    ).toThrow(Error);
    expect(() =>
      validateUiPluginIdentity(
        {
          uiPlugin: {
            ...uiPlugin,
            contributions: [{ localId: "compact", kind: "replacement", Component: {} }],
          },
        },
        release(),
      ),
    ).toThrow(Error);
  });

  it("accepts only declared workspace panels that follow the active thread with literal true", () => {
    const panelRelease = release({
      pluginId: "example/workspace",
      contributions: [
        { localId: "pane", kind: "workspace.panel", title: "Inspection", order: 0 },
        { localId: "page", kind: "navigation.page", title: "Overview", order: 1 },
      ],
    });
    const remote = (pane: Record<string, unknown>) => ({
      uiPlugin: {
        pluginId: "example/workspace",
        releaseId: "v1",
        hostApiVersion: "1",
        target: "web",
        contributions: [
          { localId: "pane", kind: "workspace.panel", Component: () => null, ...pane },
          { localId: "page", kind: "navigation.page", Component: () => null },
        ],
      },
    });
    expect(
      validateUiPluginIdentity(remote({ followActiveThread: true }), panelRelease),
    ).toMatchObject({ contributions: [{ localId: "pane", followActiveThread: true }, {}] });
    expect(() => validateUiPluginIdentity(remote({}), panelRelease)).not.toThrow();
    for (const followActiveThread of [false, "true", 1, null]) {
      expect(() => validateUiPluginIdentity(remote({ followActiveThread }), panelRelease)).toThrow(
        "invalid contribution implementation",
      );
    }
    const page = (retainAcrossProjects: unknown) => {
      const { uiPlugin } = remote({});
      const [first, second] = uiPlugin.contributions;
      return {
        uiPlugin: { ...uiPlugin, contributions: [first, { ...second, retainAcrossProjects }] },
      };
    };
    expect(() => validateUiPluginIdentity(page(true), panelRelease)).not.toThrow();
    for (const retained of [false, "true", 1, null])
      expect(() => validateUiPluginIdentity(page(retained), panelRelease)).toThrow(
        "invalid contribution implementation",
      );
    for (const pane of [{ kind: "navigation.page" }, { kind: "toolbar" }, { localId: "other" }]) {
      expect(() => validateUiPluginIdentity(remote(pane), panelRelease)).toThrow(
        "undeclared contribution",
      );
    }
    expect(() =>
      validateUiPluginIdentity(
        remote({}),
        release({
          pluginId: "example/workspace",
          contributions: [
            { localId: "pane", kind: "toolbar", order: 0 },
            { localId: "page", kind: "navigation.page", title: "Overview", order: 1 },
          ],
        }),
      ),
    ).toThrow("undeclared contribution");
  });
});

// The exact browser declarations TraceDecay publishes in plugin/t3/src/release.ts at 7da43d3050.
const traceDecayContributions = [
  { kind: "workspace.panel", localId: "agents", title: "TraceDecay Agents", order: 30 },
  {
    kind: "view.contribution",
    surface: "file.preview.actions",
    localId: "file-relationships",
    order: 30,
  },
  { kind: "navigation.page", localId: "squad", title: "TraceDecay Squad", order: 30 },
  { kind: "search.source", localId: "background-consumers", order: 40 },
  { kind: "composer.context.codec", localId: "background-context", order: 40, schemaVersion: 1 },
] as const;
const traceDecayFeature = {
  pluginId: "tracedecay/workspace",
  releaseId: "r1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  contributions: traceDecayContributions,
  artifacts: { web: { entry: "/federation/installed/a/web/mf-manifest.json", expose: "./ui" } },
};
const traceDecayModule = (contributions: ReadonlyArray<Record<string, unknown>> = []) => ({
  uiPlugin: {
    pluginId: "tracedecay/workspace",
    releaseId: "r1",
    hostApiVersion: "1",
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
        Component: () => null,
      },
      { kind: "navigation.page", localId: "squad", Component: () => null },
      {
        kind: "search.source",
        localId: "background-consumers",
        search: async () => ({ results: [] }),
      },
      {
        kind: "composer.context.codec",
        localId: "background-context",
        codec: {
          schemaVersion: 1,
          decode: (value: unknown) => value,
          prepare: () => ({ text: "", sources: [] }),
        },
      },
    ].map((entry) => ({
      ...entry,
      ...contributions.find((override) => override.localId === entry.localId),
    })),
  },
});

describe("feature browser projection", () => {
  it("projects the exact TraceDecay contributions without widening UI-only releases", () => {
    const projected = projectFeatureUiRelease(traceDecayFeature);
    expect(projected).toEqual({
      format: 1,
      pluginId: "tracedecay/workspace",
      releaseId: "r1",
      hostApiVersion: "1",
      reactVersion: "19.3.0",
      contributions: traceDecayContributions,
      artifacts: traceDecayFeature.artifacts,
    });
    const selection = { format: 1, plugins: [{ enabled: true, release: projected }] };
    expect(decodeBrowserUiPluginSelection(selection).plugins[0]?.release).toEqual(projected);
    expect(() => decodeUiPluginSelection(selection)).toThrow();
  });

  it("projects typed view composition and ignores replacements selected for another surface", () => {
    const contributions = [
      ...traceDecayContributions,
      { kind: "view.decorator", localId: "frame", surface: "file.preview", order: 30 },
      { kind: "view.replacement", localId: "preview", surface: "file.preview", order: 31 },
    ] as const;
    const projected = projectFeatureUiRelease({ ...traceDecayFeature, contributions });
    expect(projected?.contributions).toEqual(contributions);
    const selection = {
      format: 1,
      plugins: [{ enabled: true, release: projected }],
      selectedViews: {
        "file.preview": "tracedecay/workspace/preview",
        "timeline.message": "tracedecay/workspace/preview",
        "file.preview.actions": "tracedecay/workspace/file-relationships",
      },
    };
    expect(decodeBrowserUiPluginSelection(selection).selectedViews).toEqual({
      "file.preview": "tracedecay/workspace/preview",
    });
    expect(() => decodeUiPluginSelection(selection)).toThrow();

    const module = traceDecayModule();
    const withViews = {
      uiPlugin: {
        ...module.uiPlugin,
        contributions: [
          ...module.uiPlugin.contributions,
          ...contributions
            .slice(-2)
            .map((declaration) => ({ ...declaration, Component: () => null })),
        ],
      },
    };
    if (!projected) throw new Error("Missing projection");
    expect(validateUiPluginIdentity(withViews, projected)).toBe(withViews.uiPlugin);
    expect(() =>
      validateUiPluginIdentity(
        {
          uiPlugin: {
            ...withViews.uiPlugin,
            contributions: withViews.uiPlugin.contributions.map((entry) =>
              entry.localId === "preview" ? { ...entry, surface: "timeline.message" } : entry,
            ),
          },
        },
        projected,
      ),
    ).toThrow("changed its declared view surface");
  });

  it("omits host-only page fields and returns nothing without browser contributions", () => {
    expect(
      projectFeatureUiRelease({
        ...traceDecayFeature,
        contributions: [
          {
            kind: "navigation.page",
            localId: "squad",
            title: "Squad",
            order: 0,
            searchTerms: ["x"],
          },
        ],
      })?.contributions,
    ).toEqual([{ kind: "navigation.page", localId: "squad", title: "Squad", order: 0 }]);
    expect(projectFeatureUiRelease({ ...traceDecayFeature, contributions: [] })).toBeUndefined();
  });

  it("projects browser surfaces and deny-only origin rules for the web host", () => {
    const browser = [
      { kind: "browser.toolbar", localId: "navigate", order: 0 },
      { kind: "browser.menu", localId: "menu", order: 0 },
      { kind: "browser.panel", localId: "panel", order: 0 },
      {
        kind: "browser.navigation.deny",
        localId: "policy",
        order: 0,
        origins: ["https://blocked.example"],
      },
    ] as const;
    expect(
      projectFeatureUiRelease({ ...traceDecayFeature, contributions: browser })?.contributions,
    ).toEqual(browser);
    expect(() =>
      projectFeatureUiRelease({
        ...traceDecayFeature,
        contributions: [{ ...browser[3], origins: ["https://blocked.example/path"] }],
      }),
    ).toThrow("canonical");
  });

  it("registers settings pages, commands and sidebar collections from a feature release", () => {
    const settings = {
      kind: "settings.page",
      localId: "settings",
      title: "Draft settings",
      order: 0,
      searchTerms: ["drafts"],
      fields: [
        {
          id: "strict",
          kind: "boolean",
          label: "Strict mode",
          scopes: ["project"],
          default: false,
        },
      ],
    } as const;
    const command = {
      kind: "command",
      localId: "run",
      title: "Run check",
      scope: "thread",
      order: 0,
      shortcut: { code: "KeyK", shift: true, alt: false },
    } as const;
    const collection = {
      kind: "sidebar.collection",
      localId: "focus",
      order: 0,
      fields: ["visibility"],
    } as const;
    const projected = projectFeatureUiRelease({
      ...traceDecayFeature,
      contributions: [settings, command, collection],
    }) as BrowserUiPluginRelease;
    expect(projected.contributions).toEqual([settings, command, collection]);
    const implementation = {
      settings: { kind: "settings.page", localId: "settings", Component: () => null },
      run: { kind: "command", localId: "run", execute: () => {} },
      focus: { kind: "sidebar.collection", localId: "focus", select: () => ({}) },
    };
    const module = (override: Record<string, unknown> = {}) => ({
      uiPlugin: {
        pluginId: projected.pluginId,
        releaseId: projected.releaseId,
        hostApiVersion: "1",
        target: "web",
        contributions: Object.values({ ...implementation, ...override }),
      },
    });
    const registry = createComposerUiRegistry({
      format: 1,
      plugins: [{ enabled: true, release: projected }],
    });
    registry.register(projected, module());
    const snapshot = registry.getSnapshot();
    expect(snapshot.settingsPages.map(({ id, searchTerms }) => ({ id, searchTerms }))).toEqual([
      { id: "tracedecay/workspace/settings", searchTerms: ["drafts", "Strict mode"] },
    ]);
    expect(snapshot.commands.map(({ id, scope, shortcut }) => ({ id, scope, shortcut }))).toEqual([
      { id: "tracedecay/workspace/run", scope: "thread", shortcut: command.shortcut },
    ]);
    expect(snapshot.sidebarCollections.map(({ id, fields }) => ({ id, fields }))).toEqual([
      { id: "tracedecay/workspace/focus", fields: ["visibility"] },
    ]);
    expect(() =>
      validateUiPluginIdentity(module({ run: { kind: "command", localId: "run" } }), projected),
    ).toThrow("execute function");
    expect(() =>
      validateUiPluginIdentity(
        module({ focus: { kind: "sidebar.collection", localId: "focus" } }),
        projected,
      ),
    ).toThrow("select function");
  });

  it.each([
    [{ kind: "view.decorator", surface: "file.preview", localId: "decorate", order: 0 }],
    [{ kind: "view.replacement", surface: "file.preview", localId: "replace", order: 0 }],
  ] as const)("projects a supported view declaration: %j", (contribution) => {
    const contributions = [...traceDecayContributions, contribution];
    expect(projectFeatureUiRelease({ ...traceDecayFeature, contributions })?.contributions).toEqual(
      contributions,
    );
  });

  it("refuses a whole release when a declaration has an unrecognized kind", () => {
    expect(() =>
      projectFeatureUiRelease({
        ...traceDecayFeature,
        contributions: [
          ...traceDecayContributions,
          { kind: "example.future-view" as "toolbar", localId: "future", order: 0 },
        ],
      }),
    ).toThrow("cannot register");
  });

  it("refuses duplicate identities and a missing browser artifact", () => {
    expect(() =>
      projectFeatureUiRelease({
        ...traceDecayFeature,
        contributions: [...traceDecayContributions, traceDecayContributions[3]],
      }),
    ).toThrow("duplicated");
    expect(() => projectFeatureUiRelease({ ...traceDecayFeature, artifacts: {} })).toThrow(
      "browser artifact",
    );
  });

  it("accepts the producer's web module and rejects missing or mismatched handlers", () => {
    const projected = projectFeatureUiRelease(traceDecayFeature) as BrowserUiPluginRelease;
    expect(validateUiPluginIdentity(traceDecayModule(), projected).contributions).toHaveLength(5);
    for (const [override, message] of [
      [{ localId: "background-consumers", search: undefined }, "search function"],
      [{ localId: "background-context", codec: undefined }, "context codec"],
      [
        {
          localId: "background-context",
          codec: { schemaVersion: 2, decode: () => null, prepare: () => null },
        },
        "context codec",
      ],
      [
        { localId: "background-context", codec: { schemaVersion: 1, decode: () => null } },
        "context codec",
      ],
      [{ localId: "file-relationships", surface: "file.preview" }, "view surface"],
      [{ localId: "file-relationships", Component: undefined }, "invalid contribution"],
      [{ localId: "squad", Component: {} }, "invalid contribution"],
    ] as const) {
      expect(() => validateUiPluginIdentity(traceDecayModule([override]), projected)).toThrow(
        message,
      );
    }
  });
});

describe("screen views", () => {
  const screen = {
    localId: "world",
    title: "World",
    operationId: "world-screen",
    placements: ["sidebar"],
    view: true,
  } as const;
  const list = { localId: "symbols", title: "Symbols", operationId: "symbols" } as const;
  const feature = {
    ...traceDecayFeature,
    contributions: [traceDecayContributions[1], traceDecayContributions[3]],
    screens: [screen, list],
  };
  const follow = {
    ...traceDecayFeature,
    pluginId: "t3/follow",
    contributions: [
      { kind: "workspace.panel", localId: "pane", title: "Follow", order: 20 },
    ] as const,
  };
  const projected = projectFeatureUiRelease(feature)!;
  const exporting = (views: unknown) => {
    const { uiPlugin } = traceDecayModule();
    const contributions = uiPlugin.contributions.filter(({ localId }) =>
      feature.contributions.some((entry) => entry.localId === localId),
    );
    return { uiPlugin: { ...uiPlugin, contributions, views } };
  };
  const World = () => null;

  it("projects only screens with a view, and a release may have nothing else", () => {
    expect(projected.views).toEqual(["world"]);
    expect(projectFeatureUiRelease({ ...feature, screens: [list] })).not.toHaveProperty("views");
    const alone = projectFeatureUiRelease({ ...feature, contributions: [] });
    expect(alone).toMatchObject({ contributions: [], views: ["world"] });
    const selection = { format: 1, plugins: [{ enabled: true, release: alone }] };
    expect(decodeBrowserUiPluginSelection(selection).plugins[0]?.release).toEqual(alone);
  });

  it("requires each declared view's component and refuses an undeclared one", () => {
    const module = exporting({ world: { Component: World } });
    expect(validateUiPluginIdentity(module, projected).views?.world?.Component).toBe(World);
    for (const views of [undefined, {}, { world: {} }, { world: { Component: {} } }])
      expect(() => validateUiPluginIdentity(exporting(views), projected)).toThrow(
        "must export a component for its screen view 'world'",
      );
    for (const views of [
      { world: { Component: World }, symbols: { Component: World } },
      { World: { Component: World } },
    ])
      expect(() => validateUiPluginIdentity(exporting(views), projected)).toThrow(
        "undeclared screen view",
      );
    const without = projectFeatureUiRelease({ ...feature, screens: [list] })!;
    expect(() => validateUiPluginIdentity(module, without)).toThrow("undeclared screen view");
  });

  it("refuses a view that shares its ID with a contribution", () => {
    const release = { ...projected, views: ["file-relationships"] };
    expect(() =>
      decodeBrowserUiPluginSelection({ format: 1, plugins: [{ enabled: true, release }] }),
    ).toThrow("duplicated");
  });

  it("leaves a client released before views with every plugin, where a new kind would not", () => {
    // That client's schemas, which ignore fields they do not know.
    const { views: _, ...release } = BrowserUiPluginRelease.fields;
    const effectVersion = Schema.String;
    const installed = Schema.decodeUnknownSync(
      Schema.Struct({
        ...BrowserFeatureSelection.fields,
        plugins: Schema.Array(
          Schema.Struct({
            enabled: Schema.Boolean,
            release: Schema.Struct({ ...release, effectVersion }),
          }),
        ),
      }),
    );
    const serve = (...releases: ReadonlyArray<BrowserUiPluginRelease>) => ({
      format: 1,
      plugins: releases.map((entry) => ({
        enabled: true,
        release: { ...entry, effectVersion: "4" },
      })),
    });
    const other = projectFeatureUiRelease(follow)!;
    const { views: __, ...known } = projected;
    expect(installed(serve(projected, other))).toEqual(serve(known, other));
    const kind = { localId: "world", kind: "workspace.view", title: "World", order: 0 };
    const withKind = { ...known, contributions: [...known.contributions, kind] };
    expect(() => installed(serve(withKind as unknown as BrowserUiPluginRelease, other))).toThrow();

    const screens = Schema.decodeUnknownSync(
      Schema.Array(PluginScreenDeclaration.mapFields(Struct.omit(["view"]))),
    );
    const { view: ___, ...drawn } = screen;
    expect(screens([screen, list])).toEqual([drawn, list]);
  });
});

describe("web service declarations", () => {
  const token = (target: "node" | "web") =>
    ({ id: "example/label", version: "1", scope: "environment", target }) as const;
  const label = defineFeatureService({
    ...token("web"),
    input: Schema.String,
    output: Schema.String,
    error: Schema.Never,
  });
  const provider = release({
    contributions: [],
    providedServices: [{ localId: "label", token: token("web") }],
  });
  const plugin = (providedServices?: ReadonlyArray<unknown>) => ({
    uiPlugin: {
      pluginId: provider.pluginId,
      releaseId: provider.releaseId,
      hostApiVersion: provider.hostApiVersion,
      target: "web",
      contributions: [],
      ...(providedServices && { providedServices }),
    },
  });
  const implementation = implementFeatureService({
    localId: "label",
    definition: label,
    acquire: Effect.succeed((text: string) => Effect.succeed(text)),
  });

  it("admits a service-only web release and its declared implementation", () => {
    const selection = decodeUiPluginSelection({
      format: 1,
      plugins: [{ enabled: true, release: provider }],
    });
    expect(selection.plugins[0]?.release.providedServices).toEqual(provider.providedServices);
    const remote = plugin([implementation]);
    const validated = validateUiPluginIdentity(remote, provider);
    expect(validated.providedServices).toHaveLength(1);
    expect(validated.providedServices).not.toBe(remote.uiPlugin.providedServices);
    expect(Object.isFrozen(validated.providedServices)).toBe(true);
    expect(Object.isFrozen(validated.providedServices![0]!.definition)).toBe(true);
    expect(() =>
      validateUiPluginIdentity(
        { uiPlugin: { ...remote.uiPlugin, providedServices: {} } },
        provider,
      ),
    ).toThrow("invalid provided services");
    expect(() => validateUiPluginIdentity(remote, release({ contributions: [] }))).toThrow(
      "different provided service catalog",
    );
    expect(() =>
      validateUiPluginIdentity(
        plugin([{ ...implementation, token: { ...token("web"), version: "2" } }]),
        provider,
      ),
    ).toThrow("undeclared or incompatible service");
    expect(() => validateUiPluginIdentity(plugin(), provider)).toThrow(
      "A feature exported a different provided service catalog.",
    );
  });

  it("refuses an empty release and a service for another target", () => {
    const decode = (entry: UiPluginRelease) =>
      decodeUiPluginSelection({ format: 1, plugins: [{ enabled: true, release: entry }] });
    expect(() => decode(release({ contributions: [] }))).toThrow(
      "declares no contribution or service",
    );
    expect(() =>
      decode(release({ providedServices: [{ localId: "label", token: token("node") }] })),
    ).toThrow("declares a service for another target");
  });

  it("projects only web-target services, with or without browser contributions", () => {
    const projected = projectFeatureUiRelease({
      ...provider,
      contributions: [],
      providedServices: [
        { localId: "label", token: token("web") },
        { localId: "server", token: token("node") },
      ],
      requiredServices: [{ localId: "other", token: token("node"), providers: ["example/x"] }],
    });
    expect(projected).toMatchObject({
      contributions: [],
      providedServices: [{ localId: "label", token: token("web") }],
    });
    expect(projected).not.toHaveProperty("requiredServices");
    expect(
      projectFeatureUiRelease({
        ...provider,
        contributions: [],
        providedServices: [{ localId: "server", token: token("node") }],
      }),
    ).toBeUndefined();
  });
});
