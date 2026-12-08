import { describe, expect, it, vi } from "vite-plus/test";

type CatalogEntry = [driver: string, label: string];

const mocks = vi.hoisted(() => ({
  loadRemote: vi.fn<() => Promise<unknown>>(),
  mainCatalog: vi.fn<(catalog: CatalogEntry[]) => void>(),
  mainUi: vi.fn<(ids: ReadonlyArray<string>) => void>(),
  showBootError: vi.fn(),
}));

vi.mock("@module-federation/runtime", () => ({
  createInstance: () => ({ loadRemote: mocks.loadRemote }),
}));
vi.mock("./lib/bootError", () => ({ showBootError: mocks.showBootError }));

async function setup() {
  vi.resetModules();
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
  vi.stubEnv("VITE_T3CODE_PROVIDER_PLUGINS", "");
  vi.stubEnv("VITE_T3CODE_UI_PLUGINS", "");
  vi.stubEnv("VITE_T3CODE_FEATURE_PLUGINS", "");
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      location: { href: "https://t3.example.test/", reload: vi.fn() },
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

  it("uses the existing catalog without loading federation when no plugin is configured", async () => {
    using harness = await setup();
    const { boot } = await import("./bootstrap");
    await boot;

    expect(mocks.loadRemote).not.toHaveBeenCalled();
    expect(mocks.mainCatalog).toHaveBeenCalledExactlyOnceWith(harness.original);
    expect(harness.clients.getProviderClient("cursor")?.label).toBe("Grok Build");
  });
});
