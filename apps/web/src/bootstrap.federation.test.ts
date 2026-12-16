import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import { describe, expect, it, vi } from "vite-plus/test";

type CatalogEntry = [driver: string, label: string];

const mocks = vi.hoisted(() => ({
  loadHostRemote: vi.fn<(input: { entry: string; expose: string }) => Promise<unknown>>(),
  mainCatalog: vi.fn<(catalog: CatalogEntry[]) => void>(),
  mainUi: vi.fn<(ids: ReadonlyArray<string>) => void>(),
  showBootError: vi.fn(),
  fetch: vi.fn<(input: string, init: RequestInit) => Promise<Response>>(),
  descriptor: undefined as string | undefined,
  registry: undefined as string | undefined,
  descriptorInHead: true,
  pageHref: "https://t3.example.test/",
}));

vi.mock("./federation/host", () => ({ loadHostRemote: mocks.loadHostRemote }));
vi.mock("./lib/bootError", () => ({ showBootError: mocks.showBootError }));

async function setup() {
  vi.resetModules();
  mocks.loadHostRemote.mockReset();
  mocks.fetch.mockReset();
  mocks.descriptor = undefined;
  mocks.registry = undefined;
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.pageHref = "https://t3.example.test/";
  mocks.descriptorInHead = true;
  const descriptorLink = (selector: string) => {
    if (selector === 'link[rel~="t3-ui-plugins"]' && mocks.descriptor)
      return { href: mocks.descriptor };
    if (selector === 'link[rel~="t3-feature-plugins"]' && mocks.registry)
      return { href: mocks.registry };
    return null;
  };
  vi.stubGlobal("document", {
    head: {
      querySelector: (selector: string) =>
        mocks.descriptorInHead ? descriptorLink(selector) : null,
    },
    querySelector: descriptorLink,
  });
  mocks.mainCatalog.mockClear();
  mocks.mainUi.mockClear();
  mocks.showBootError.mockClear();
  vi.doMock("./main", async () => {
    const { providerClients } = await import("@t3tools/client-runtime/provider-clients");
    // Settings modules take their provider options at import time, before React renders.
    mocks.mainCatalog(
      providerClients.definitions.map(({ driverKind, label }) => [driverKind, label]),
    );
    const { getUiComposition } = await import("./federation/uiComposition");
    mocks.mainUi(
      getUiComposition()
        .getSnapshot()
        .toolbar.map((entry) => entry.id),
    );
    return { startup: Promise.resolve() };
  });
  vi.stubEnv("VITE_T3CODE_PROVIDER_PLUGINS", "");
  vi.stubEnv("VITE_T3CODE_UI_PLUGINS", "");
  vi.stubEnv("VITE_T3CODE_FEATURE_PLUGINS", "");
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      location: {
        get href() {
          return mocks.pageHref;
        },
        reload: vi.fn(),
      },
    }),
  );
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const clients = await import("@t3tools/client-runtime/provider-clients");
  const original: CatalogEntry[] = clients.providerClients.definitions.map(
    ({ driverKind, label }) => [driverKind, label],
  );
  const grokBuild = clients.getProviderClient("cursor")!;
  return {
    clients,
    original,
    grokBuild,
    [Symbol.dispose]() {
      error.mockRestore();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    },
  };
}

describe("federated provider bootstrap", () => {
  it("publishes selected feature UI before importing the application", async () => {
    using _harness = await setup();
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<unknown>();
    const release = {
      format: 1,
      pluginId: "test/bootstrap-feature",
      releaseId: "v1",
      ...featureHostCompatibility,
      operations: [{ localId: "read", version: "1", scope: "thread", access: "read" }],
      contributions: [{ localId: "action", kind: "toolbar", order: 0 }],
      artifacts: {
        node: { entry: "file:///plugins/feature/mf-manifest.json", expose: "./feature" },
        web: { entry: "/federation/feature/mf-manifest.json", expose: "./ui" },
      },
    };
    vi.stubEnv(
      "VITE_T3CODE_FEATURE_PLUGINS",
      JSON.stringify({ format: 1, plugins: [{ enabled: true, release }] }),
    );
    mocks.loadHostRemote.mockImplementation(() => {
      started.resolve();
      return pending.promise;
    });
    const { boot } = await import("./bootstrap");
    await started.promise;
    expect(mocks.mainUi).not.toHaveBeenCalled();
    pending.resolve({
      uiPlugin: {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        hostApiVersion: release.hostApiVersion,
        target: "web",
        contributions: [{ localId: "action", kind: "toolbar", Component: () => null }],
      },
    });
    await boot;
    expect(mocks.mainUi).toHaveBeenCalledExactlyOnceWith(["test/bootstrap-feature/action"]);
    expect(mocks.showBootError).not.toHaveBeenCalled();
  });

  it("initializes a selected plugin before application modules capture the provider catalog", async () => {
    using harness = await setup();
    const { providerHostCompatibility } = await import("@t3tools/plugin-api/sharing");
    const started = Promise.withResolvers<void>();
    const remote = Promise.withResolvers<unknown>();
    const definition = {
      ...harness.grokBuild,
      driverKind: "bootstrapFixture",
      label: "Bootstrap fixture",
    };
    const release = {
      format: 1,
      pluginId: "test/bootstrap-provider",
      releaseId: "bootstrap-v1",
      ...providerHostCompatibility,
      providers: [{ localId: "fixture", driverKind: definition.driverKind, driverOrder: 100 }],
      artifacts: {
        node: { entry: "https://plugins.example.test/node/mf-manifest.json", expose: "./provider" },
        web: { entry: "/plugins/bootstrap/mf-manifest.json", expose: "./provider" },
      },
    };
    vi.stubEnv(
      "VITE_T3CODE_PROVIDER_PLUGINS",
      JSON.stringify({
        format: 1,
        plugins: [{ enabled: true, release }],
      }),
    );
    mocks.loadHostRemote.mockImplementation(() => {
      started.resolve();
      return remote.promise;
    });
    const { boot } = await import("./bootstrap");
    await Promise.race([started.promise, boot]);
    remote.resolve({
      providerPlugin: {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        hostApiVersion: release.hostApiVersion,
        target: "web",
        providers: [{ localId: "fixture", driverKind: definition.driverKind, client: definition }],
      },
    });
    await boot;
    expect(mocks.mainCatalog).toHaveBeenCalledExactlyOnceWith([
      ...harness.original,
      ["bootstrapFixture", "Bootstrap fixture"],
    ]);
    expect(mocks.showBootError).not.toHaveBeenCalled();
  });

  it("uses the existing catalog without loading federation when no plugin is configured", async () => {
    using harness = await setup();
    const { boot } = await import("./bootstrap");
    await boot;

    expect(mocks.loadHostRemote).not.toHaveBeenCalled();
    expect(mocks.mainCatalog).toHaveBeenCalledExactlyOnceWith(harness.original);
    expect(harness.clients.getProviderClient("cursor")?.label).toBe("Grok Build");
  });
});

describe("runtime UI plugin selection descriptor", () => {
  const release = {
    format: 1,
    pluginId: "test/runtime-ui",
    releaseId: "v1",
    ...uiHostCompatibility,
    contributions: [{ localId: "action", kind: "toolbar", order: 0 }],
    artifacts: { web: { entry: "/federation/runtime/mf-manifest.json", expose: "./ui" } },
  };
  const remote = {
    uiPlugin: {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "web",
      contributions: [{ localId: "action", kind: "toolbar", Component: () => null }],
    },
  };
  const descriptorResponse = (body: unknown) =>
    ({ ok: true, status: 200, json: async () => body }) as Response;
  const select = (...plugins: unknown[]) => ({ format: 1, plugins });

  it("publishes descriptor-selected UI before importing the application", async () => {
    using _harness = await setup();
    mocks.descriptor = "/t3-ui-plugins.json";
    mocks.fetch.mockResolvedValue(descriptorResponse(select({ enabled: true, release })));
    mocks.loadHostRemote.mockResolvedValue(remote);

    const { boot } = await import("./bootstrap");
    await boot;

    expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith(
      "https://t3.example.test/t3-ui-plugins.json",
      expect.objectContaining({ redirect: "error" }),
    );
    expect(mocks.loadHostRemote).toHaveBeenCalledOnce();
    expect(mocks.mainUi).toHaveBeenCalledExactlyOnceWith(["test/runtime-ui/action"]);
    expect(mocks.showBootError).not.toHaveBeenCalled();
  });

  it("keeps a baked UI selection authoritative over the deployment descriptor", async () => {
    using _harness = await setup();
    mocks.descriptor = "/t3-ui-plugins.json";
    mocks.fetch.mockResolvedValue(descriptorResponse(select()));
    vi.stubEnv("VITE_T3CODE_UI_PLUGINS", JSON.stringify(select({ enabled: true, release })));
    mocks.loadHostRemote.mockResolvedValue(remote);

    const { boot } = await import("./bootstrap");
    await boot;

    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.mainUi).toHaveBeenCalledExactlyOnceWith(["test/runtime-ui/action"]);
  });

  it("makes no descriptor request when the deployment declares none", async () => {
    using _harness = await setup();
    const { boot } = await import("./bootstrap");
    await boot;

    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.loadHostRemote).not.toHaveBeenCalled();
    expect(mocks.mainUi).toHaveBeenCalledExactlyOnceWith([]);
  });

  it("ignores a descriptor link outside the document head", async () => {
    using _harness = await setup();
    mocks.descriptor = "/t3-ui-plugins.json";
    mocks.registry = "/api/plugin-registry/web.json";
    mocks.descriptorInHead = false;
    mocks.fetch.mockResolvedValue(descriptorResponse(select({ enabled: true, release })));

    const { boot } = await import("./bootstrap");
    await boot;

    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.mainUi).toHaveBeenCalledExactlyOnceWith([]);
  });

  it("hands an independently hosted HTTPS build to the normal federation runtime", async () => {
    using _harness = await setup();
    const entry = "https://plugins.example.test/runtime/mf-manifest.json";
    mocks.descriptor = "/t3-ui-plugins.json";
    mocks.fetch.mockResolvedValue(
      descriptorResponse(
        select({
          enabled: true,
          release: { ...release, artifacts: { web: { entry, expose: "./ui" } } },
        }),
      ),
    );
    mocks.loadHostRemote.mockResolvedValue(remote);

    const { boot } = await import("./bootstrap");
    await boot;

    expect(mocks.loadHostRemote).toHaveBeenCalledOnce();
    expect(mocks.loadHostRemote.mock.calls[0]?.[0]).toMatchObject({ entry, expose: "./ui" });
    expect(mocks.mainUi).toHaveBeenCalledExactlyOnceWith(["test/runtime-ui/action"]);
  });

  it("shows a boot error instead of starting with a broken descriptor", async () => {
    using _harness = await setup();
    mocks.descriptor = "/t3-ui-plugins.json";
    mocks.fetch.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) } as Response);

    const { boot } = await import("./bootstrap");
    await boot;

    expect(mocks.loadHostRemote).not.toHaveBeenCalled();
    expect(mocks.mainUi).not.toHaveBeenCalled();
    expect(mocks.showBootError).toHaveBeenCalledOnce();
    expect(mocks.showBootError.mock.calls[0]?.[0]).toMatchObject({
      message: expect.stringContaining("could not be loaded (404)"),
    });
  });

  it("shows a boot error instead of following a descriptor redirect", async () => {
    using _harness = await setup();
    mocks.descriptor = "/t3-ui-plugins.json";
    mocks.fetch.mockRejectedValue(new TypeError("Failed to fetch"));

    const { boot } = await import("./bootstrap");
    await boot;

    expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith(
      "https://t3.example.test/t3-ui-plugins.json",
      expect.objectContaining({ redirect: "error" }),
    );
    expect(mocks.loadHostRemote).not.toHaveBeenCalled();
    expect(mocks.mainUi).not.toHaveBeenCalled();
    expect(mocks.showBootError).toHaveBeenCalledOnce();
  });

  it("shows a boot error instead of starting with an invalid descriptor", async () => {
    using _harness = await setup();
    mocks.descriptor = "/t3-ui-plugins.json";
    mocks.fetch.mockResolvedValue(descriptorResponse({ format: 2, plugins: [] }));

    const { boot } = await import("./bootstrap");
    await boot;

    expect(mocks.loadHostRemote).not.toHaveBeenCalled();
    expect(mocks.mainUi).not.toHaveBeenCalled();
    expect(mocks.showBootError).toHaveBeenCalledOnce();
  });

  it.each([
    ["t3code://other/t3-ui-plugins.json", "t3code://app/"],
    ["t3code-dev://app/t3-ui-plugins.json", "t3code://app/"],
    ["file:///t3-ui-plugins.json", "t3code://app/"],
    ["https://plugins.example.test/t3-ui-plugins.json", "t3code://app/"],
  ])("refuses an opaque-origin collision on the desktop origin: %s on %s", async (href, page) => {
    using _harness = await setup();
    mocks.pageHref = page;
    mocks.descriptor = href;

    const { boot } = await import("./bootstrap");
    await boot;

    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.loadHostRemote).not.toHaveBeenCalled();
    expect(mocks.mainUi).not.toHaveBeenCalled();
    expect(mocks.showBootError).toHaveBeenCalledOnce();
    expect(mocks.showBootError.mock.calls[0]?.[0]).toMatchObject({
      message: expect.stringContaining("must be served from the application's origin"),
    });
  });

  it("loads a same-origin descriptor on the desktop origin", async () => {
    using _harness = await setup();
    mocks.pageHref = "t3code://app/";
    mocks.descriptor = "/t3-ui-plugins.json";
    mocks.fetch.mockResolvedValue(descriptorResponse(select({ enabled: true, release })));
    mocks.loadHostRemote.mockResolvedValue(remote);

    const { boot } = await import("./bootstrap");
    await boot;

    expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith(
      "t3code://app/t3-ui-plugins.json",
      expect.objectContaining({ redirect: "error" }),
    );
    expect(mocks.mainUi).toHaveBeenCalledExactlyOnceWith(["test/runtime-ui/action"]);
    expect(mocks.showBootError).not.toHaveBeenCalled();
  });
});

describe("runtime UI plugin selection descriptor with a baked feature selection", () => {
  const feature = {
    format: 1 as const,
    pluginId: "test/runtime-feature",
    releaseId: "v1",
    ...featureHostCompatibility,
    operations: [{ localId: "read", version: "1", scope: "thread", access: "read" as const }],
    contributions: [{ localId: "action", kind: "toolbar" as const, order: 1 }],
    artifacts: {
      node: { entry: "file:///plugins/feature/mf-manifest.json", expose: "./feature" },
      web: { entry: "/federation/feature/mf-manifest.json", expose: "./ui" },
    },
  };
  const layout = {
    ...feature,
    pluginId: "test/runtime-layout",
    contributions: [
      {
        localId: "compact",
        kind: "replacement" as const,
        order: 0,
        slots: ["controls" as const, "toolbar" as const],
      },
    ],
  };
  const uiRelease = {
    format: 1 as const,
    pluginId: "test/runtime-ui",
    releaseId: "v1",
    ...uiHostCompatibility,
    contributions: [{ localId: "action", kind: "toolbar" as const, order: 0 }],
    artifacts: { web: { entry: "/federation/runtime/mf-manifest.json", expose: "./ui" } },
  };
  const remoteFor = (
    selected: { pluginId: string; releaseId: string; hostApiVersion: string },
    contributions: unknown[],
  ) => ({
    uiPlugin: {
      pluginId: selected.pluginId,
      releaseId: selected.releaseId,
      hostApiVersion: selected.hostApiVersion,
      target: "web",
      contributions,
    },
  });
  const descriptorResponse = (body: unknown) =>
    ({ ok: true, status: 200, json: async () => body }) as Response;

  const registryPath = "/api/plugin-registry/web.json";
  const installed = {
    ...uiRelease,
    pluginId: "test/installed",
    contributions: [{ localId: "history", kind: "workspace.panel", title: "History", order: 2 }],
    artifacts: {
      web: {
        entry: `/api/plugin-registry/installed/${"a".repeat(64)}/web/dist/mf-manifest.json`,
        expose: "./ui",
      },
    },
  };
  const registryEntry = {
    release: installed,
    effectVersion: featureHostCompatibility.effectVersion,
    evidence: { includeArchived: true },
  };

  it.each(["https://t3.example.test", "t3code://app", "t3code-dev://app"])(
    "activates installed panels and their project evidence before main on %s",
    async (origin) => {
      using _harness = await setup();
      mocks.pageHref = `${origin}/settings`;
      mocks.registry = registryPath;
      mocks.fetch.mockResolvedValue(descriptorResponse({ format: 1, plugins: [registryEntry] }));
      mocks.loadHostRemote.mockResolvedValue(
        remoteFor(installed, [
          { localId: "history", kind: "workspace.panel", Component: () => null },
        ]),
      );
      const { getUiComposition, readProjectWorkerExecutionEvidence } =
        await import("./federation/uiComposition");

      const { boot } = await import("./bootstrap");
      await boot;

      expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith(
        `${origin}${registryPath}`,
        expect.objectContaining({ redirect: "error" }),
      );
      expect(mocks.loadHostRemote).toHaveBeenCalledExactlyOnceWith(installed.artifacts.web);
      const panel = getUiComposition().getSnapshot().workspacePanels[0]!;
      expect(panel.id).toBe("test/installed/history");
      expect(readProjectWorkerExecutionEvidence(panel.instanceId)).toEqual({
        includeArchived: true,
      });
      expect(mocks.mainUi).toHaveBeenCalledOnce();
      expect(mocks.showBootError).not.toHaveBeenCalled();
    },
  );

  it.each([
    "t3code://other/api/plugin-registry/web.json",
    "https://other.example/api/plugin-registry/web.json",
    "/other.json",
  ])("ignores an unexpected optional registry URL %s", async (href) => {
    using _harness = await setup();
    mocks.pageHref = "t3code://app/";
    mocks.registry = href;
    const { boot } = await import("./bootstrap");
    await boot;
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.mainUi).toHaveBeenCalledExactlyOnceWith([]);
  });

  it.each(["redirect", "invalid", "conflicting", "unconfigured"])(
    "keeps the baked UI when the optional registry is %s",
    async (state) => {
      using _harness = await setup();
      mocks.registry = registryPath;
      if (state === "redirect") mocks.fetch.mockRejectedValue(new TypeError("Failed to fetch"));
      else if (state === "invalid")
        mocks.fetch.mockResolvedValue(descriptorResponse({ format: 1, plugins: [{}] }));
      else if (state === "conflicting") {
        const release = {
          ...installed,
          contributions: [{ ...installed.contributions[0], after: ["test/missing/panel"] }],
        };
        mocks.fetch.mockResolvedValue(
          descriptorResponse({
            format: 1,
            plugins: [{ ...registryEntry, release }],
          }),
        );
      } else mocks.fetch.mockResolvedValue(new Response(null, { status: 404 }));
      vi.stubEnv(
        "VITE_T3CODE_UI_PLUGINS",
        JSON.stringify({ format: 1, plugins: [{ enabled: true, release: uiRelease }] }),
      );
      mocks.loadHostRemote.mockResolvedValue(
        remoteFor(uiRelease, [{ localId: "action", kind: "toolbar", Component: () => null }]),
      );
      const { boot } = await import("./bootstrap");
      await boot;
      expect(mocks.fetch).toHaveBeenCalledOnce();
      expect(mocks.loadHostRemote).toHaveBeenCalledExactlyOnceWith(uiRelease.artifacts.web);
      expect(mocks.mainUi).toHaveBeenCalledExactlyOnceWith(["test/runtime-ui/action"]);
      expect(mocks.showBootError).not.toHaveBeenCalled();
    },
  );

  it("merges runtime UI, baked features and installed plugins once, preserving existing owners", async () => {
    using _harness = await setup();
    mocks.descriptor = "/t3-ui-plugins.json";
    mocks.registry = registryPath;
    const extra = {
      ...installed,
      contributions: [{ localId: "action", kind: "toolbar", order: 2 }],
    };
    mocks.fetch.mockImplementation(async (url) =>
      url.endsWith(registryPath)
        ? descriptorResponse({
            format: 1,
            plugins: [feature.pluginId, uiRelease.pluginId, extra.pluginId].map((pluginId) => ({
              ...registryEntry,
              release: { ...extra, pluginId },
            })),
          })
        : descriptorResponse({ format: 1, plugins: [{ enabled: true, release: uiRelease }] }),
    );
    vi.stubEnv(
      "VITE_T3CODE_FEATURE_PLUGINS",
      JSON.stringify({ format: 1, plugins: [{ enabled: true, release: feature }] }),
    );
    const selections = [uiRelease, feature, extra];
    mocks.loadHostRemote.mockImplementation(async ({ entry }) =>
      remoteFor(
        selections.find(({ artifacts }) => artifacts.web.entry === entry)!,
        [{ localId: "action", kind: "toolbar", Component: () => null }],
      ),
    );

    const { boot } = await import("./bootstrap");
    await boot;

    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.loadHostRemote.mock.calls.map(([request]) => request.entry)).toEqual(
      selections.map(({ artifacts }) => artifacts.web.entry),
    );
    expect(mocks.mainUi).toHaveBeenCalledExactlyOnceWith([
      "test/runtime-ui/action",
      "test/runtime-feature/action",
      "test/installed/action",
    ]);
    expect(mocks.showBootError).not.toHaveBeenCalled();
  });

  it("honors a descriptor selectedReplacement that a baked feature contributes", async () => {
    using _harness = await setup();
    mocks.descriptor = "/t3-ui-plugins.json";
    mocks.fetch.mockResolvedValue(
      descriptorResponse({
        format: 1,
        plugins: [{ enabled: true, release: uiRelease }],
        selectedReplacement: "test/runtime-layout/compact",
      }),
    );
    vi.stubEnv(
      "VITE_T3CODE_FEATURE_PLUGINS",
      JSON.stringify({ format: 1, plugins: [{ enabled: true, release: layout }] }),
    );
    mocks.loadHostRemote.mockImplementation(async ({ entry: remoteEntry }) =>
      remoteEntry.includes("/runtime/")
        ? remoteFor(uiRelease, [{ localId: "action", kind: "toolbar", Component: () => null }])
        : remoteFor(layout, [{ localId: "compact", kind: "replacement", Component: () => null }]),
    );
    const { getUiComposition } = await import("./federation/uiComposition");

    const { boot } = await import("./bootstrap");
    await boot;

    expect(getUiComposition().getSnapshot().replacement?.id).toBe("test/runtime-layout/compact");
    expect(getUiComposition().getSnapshot().diagnostics).toEqual([]);
    expect(mocks.showBootError).not.toHaveBeenCalled();
  });

  it("keeps a baked UI selection authoritative over the descriptor when features are baked", async () => {
    using _harness = await setup();
    mocks.descriptor = "/t3-ui-plugins.json";
    mocks.fetch.mockResolvedValue(descriptorResponse({ format: 1, plugins: [] }));
    vi.stubEnv(
      "VITE_T3CODE_UI_PLUGINS",
      JSON.stringify({ format: 1, plugins: [{ enabled: true, release: uiRelease }] }),
    );
    vi.stubEnv(
      "VITE_T3CODE_FEATURE_PLUGINS",
      JSON.stringify({ format: 1, plugins: [{ enabled: true, release: feature }] }),
    );
    mocks.loadHostRemote.mockImplementation(async ({ entry: remoteEntry }) =>
      remoteEntry.includes("/runtime/")
        ? remoteFor(uiRelease, [{ localId: "action", kind: "toolbar", Component: () => null }])
        : remoteFor(feature, [{ localId: "action", kind: "toolbar", Component: () => null }]),
    );

    const { boot } = await import("./bootstrap");
    await boot;

    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.mainUi).toHaveBeenCalledExactlyOnceWith([
      "test/runtime-ui/action",
      "test/runtime-feature/action",
    ]);
  });

  it("boots baked features alone when the deployment declares no descriptor", async () => {
    using _harness = await setup();
    vi.stubEnv(
      "VITE_T3CODE_FEATURE_PLUGINS",
      JSON.stringify({ format: 1, plugins: [{ enabled: true, release: feature }] }),
    );
    mocks.loadHostRemote.mockResolvedValue(
      remoteFor(feature, [{ localId: "action", kind: "toolbar", Component: () => null }]),
    );

    const { boot } = await import("./bootstrap");
    await boot;

    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.mainUi).toHaveBeenCalledExactlyOnceWith(["test/runtime-feature/action"]);
  });

  it("rejects a descriptor plugin that a baked feature already owns before loading anything", async () => {
    using _harness = await setup();
    mocks.descriptor = "/t3-ui-plugins.json";
    mocks.fetch.mockResolvedValue(
      descriptorResponse({
        format: 1,
        plugins: [{ enabled: true, release: { ...uiRelease, pluginId: feature.pluginId } }],
      }),
    );
    vi.stubEnv(
      "VITE_T3CODE_FEATURE_PLUGINS",
      JSON.stringify({ format: 1, plugins: [{ enabled: true, release: feature }] }),
    );

    const { boot } = await import("./bootstrap");
    await boot;

    expect(mocks.loadHostRemote).not.toHaveBeenCalled();
    expect(mocks.mainUi).not.toHaveBeenCalled();
    expect(mocks.showBootError).toHaveBeenCalledOnce();
    expect(mocks.showBootError.mock.calls[0]?.[0]).toMatchObject({
      message: expect.stringContaining("selected as both a UI and feature release"),
    });
  });
});
