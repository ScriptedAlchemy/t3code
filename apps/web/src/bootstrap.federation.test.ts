import { describe, expect, it, vi } from "vite-plus/test";

type CatalogEntry = [driver: string, label: string];

const mocks = vi.hoisted(() => ({
  createInstance: vi.fn(),
  loadRemote: vi.fn<() => Promise<unknown>>(),
  mainCatalog: vi.fn<(catalog: CatalogEntry[]) => void>(),
  mainUi: vi.fn<(ids: ReadonlyArray<string>) => void>(),
  showBootError: vi.fn(),
}));

vi.mock("@module-federation/runtime", () => ({
  createInstance: (options: unknown) => {
    mocks.createInstance(options);
    return { loadRemote: mocks.loadRemote };
  },
}));
vi.mock("./lib/bootError", () => ({ showBootError: mocks.showBootError }));

async function setup(
  entry = "https://plugins.example.test/grok/web/mf-manifest.json",
  pageUrl = "https://t3.example.test/",
) {
  vi.resetModules();
  mocks.createInstance.mockClear();
  mocks.loadRemote.mockReset();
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
  vi.stubEnv("VITE_T3CODE_GROK_CLIENT_REMOTE", entry);
  vi.stubEnv("VITE_T3CODE_PROVIDER_PLUGINS", "");
  vi.stubEnv("VITE_T3CODE_UI_PLUGINS", "");
  vi.stubEnv("VITE_T3CODE_FEATURE_PLUGINS", "");
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      location: { href: pageUrl, reload: vi.fn() },
    }),
  );
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const clients = await import("@t3tools/client-runtime/provider-clients");
  const original: CatalogEntry[] = clients.providerClients.definitions.map(
    ({ driverKind, label }) => [driverKind, label],
  );
  const grok = clients.getProviderClient("grok")!;
  const withoutGrok = original.filter(([kind]) => kind !== "grok");
  return {
    clients,
    original,
    grok,
    withoutGrok,
    [Symbol.dispose]() {
      error.mockRestore();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    },
  };
}

describe("federated provider bootstrap", () => {
  it("publishes selected feature UI before importing the application", async () => {
    using _harness = await setup("");
    const { featureHostCompatibility } = await import("@t3tools/plugin-api/feature-sharing");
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
    mocks.loadRemote.mockImplementation(() => {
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
    using harness = await setup("");
    const { providerHostCompatibility } = await import("@t3tools/plugin-api/sharing");
    const started = Promise.withResolvers<void>();
    const remote = Promise.withResolvers<unknown>();
    const definition = {
      ...harness.grok,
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
    mocks.loadRemote.mockImplementation(() => {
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

  it("loads the configured definition before application modules snapshot the catalog", async () => {
    using harness = await setup();
    const started = Promise.withResolvers<void>();
    const remote = Promise.withResolvers<unknown>();
    const replacement = { ...harness.grok, label: "Grok from the remote artifact" };
    mocks.loadRemote.mockImplementation(() => {
      started.resolve();
      return remote.promise;
    });

    const { boot } = await import("./bootstrap");
    await Promise.race([started.promise, boot]);
    remote.resolve({ grokClient: replacement });
    await boot;

    expect(mocks.mainCatalog).toHaveBeenCalledExactlyOnceWith(
      harness.original.map(([kind, label]) => [
        kind,
        kind === "grok" ? "Grok from the remote artifact" : label,
      ]),
    );
    expect(mocks.showBootError).not.toHaveBeenCalled();
  });

  it.each([
    ["wrong driver", { driverKind: "codex" }],
    ["invalid schema", { settingsSchema: { fields: {} } }],
    ["malformed model families", { modelFamilies: 42 }],
    [
      "malformed icon",
      { icon: { viewBox: "0 0 24 24", fill: { light: "#000", dark: "#fff" }, paths: "invalid" } },
    ],
    ["malformed environment fields", { environmentFields: [{ name: "GROK_HOME" }] }],
    ["malformed flags", { featured: "false" }],
  ] as const)("starts without Grok when a remote definition has %s", async (_name, fields) => {
    using harness = await setup();
    mocks.loadRemote.mockResolvedValue({ grokClient: { ...harness.grok, ...fields } });

    const { boot } = await import("./bootstrap");
    await boot;

    expect(mocks.mainCatalog).toHaveBeenCalledExactlyOnceWith(harness.withoutGrok);
    expect(mocks.showBootError).not.toHaveBeenCalled();
  });

  it.each([
    ["is unreachable", () => Promise.reject(new Error("Remote unavailable"))],
    ["has no provider export", () => Promise.resolve({})],
  ] as const)("starts without Grok when the remote %s", async (_name, load) => {
    using harness = await setup();
    mocks.loadRemote.mockImplementation(load);

    const { boot } = await import("./bootstrap");
    await boot;

    expect(mocks.mainCatalog).toHaveBeenCalledExactlyOnceWith(harness.withoutGrok);
    expect(mocks.showBootError).not.toHaveBeenCalled();
  });

  it.each([
    [
      "https://t3.example.test/settings",
      "https://t3.example.test/federation/grok/mf-manifest.json",
    ],
    ["t3code://app/settings", "t3code://app/federation/grok/mf-manifest.json"],
    ["t3code-dev://app/settings", "t3code-dev://app/federation/grok/mf-manifest.json"],
  ])("resolves installed browser artifacts from %s", async (pageUrl, resolvedEntry) => {
    using harness = await setup("/federation/grok/mf-manifest.json", pageUrl);
    mocks.loadRemote.mockResolvedValue({
      grokClient: { ...harness.grok, label: "Installed Grok" },
    });

    const { boot } = await import("./bootstrap");
    await boot;

    expect(mocks.createInstance).toHaveBeenCalledWith(
      expect.objectContaining({ remotes: [expect.objectContaining({ entry: resolvedEntry })] }),
    );
    expect(harness.clients.getProviderClient("grok")?.label).toBe("Installed Grok");
  });

  it.each([
    "file:///plugins/grok/mf-manifest.json",
    "javascript:void(0)",
    "https://user:password@plugins.example.test/mf-manifest.json",
    "t3code://another-host/mf-manifest.json",
  ])("rejects an unsupported or credentialed entry before loading: %s", async (entry) => {
    using harness = await setup(entry, "t3code://app/");
    const { boot } = await import("./bootstrap");
    await boot;

    expect(mocks.loadRemote).not.toHaveBeenCalled();
    expect(mocks.mainCatalog).toHaveBeenCalledExactlyOnceWith(harness.withoutGrok);
  });

  it("does not publish a remote that finishes after the startup deadline", async () => {
    using harness = await setup();
    vi.useFakeTimers();
    const started = Promise.withResolvers<void>();
    const remote = Promise.withResolvers<unknown>();
    mocks.loadRemote.mockImplementation(() => {
      started.resolve();
      return remote.promise;
    });
    try {
      const { boot } = await import("./bootstrap");
      await Promise.race([started.promise, boot]);
      await vi.advanceTimersByTimeAsync(10_000);
      await boot;
      expect(mocks.mainCatalog).toHaveBeenCalledExactlyOnceWith(harness.withoutGrok);

      remote.resolve({ grokClient: harness.grok });
      await remote.promise;

      expect(harness.clients.getProviderClient("grok")).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the existing catalog without loading federation when the pilot is not configured", async () => {
    using harness = await setup("");
    const { boot } = await import("./bootstrap");
    await boot;

    expect(mocks.loadRemote).not.toHaveBeenCalled();
    expect(mocks.mainCatalog).toHaveBeenCalledExactlyOnceWith(harness.original);
    expect(harness.clients.getProviderClient("grok")?.label).toBe("Grok");
  });
});
