import { describe, expect, it, vi } from "vite-plus/test";

type CatalogEntry = [driver: string, label: string];

const mocks = vi.hoisted(() => ({
  registerRemotes: vi.fn(),
  loadRemote: vi.fn<() => Promise<unknown>>(),
  mainCatalog: vi.fn<(catalog: CatalogEntry[]) => void>(),
  showBootError: vi.fn(),
}));

vi.mock("@module-federation/runtime", () => ({
  getInstance: (find: (instance: { name: string }) => boolean) =>
    find({ name: "t3_web_host" })
      ? { loadRemote: mocks.loadRemote, registerRemotes: mocks.registerRemotes }
      : null,
}));
vi.mock("./lib/bootError", () => ({ showBootError: mocks.showBootError }));

async function setup() {
  vi.resetModules();
  mocks.registerRemotes.mockClear();
  mocks.loadRemote.mockReset();
  mocks.mainCatalog.mockClear();
  mocks.showBootError.mockClear();
  vi.doMock("./main", async () => {
    const { providerClients } = await import("@t3tools/client-runtime/provider-clients");
    mocks.mainCatalog(
      providerClients.definitions.map(({ driverKind, label }) => [driverKind, label]),
    );
    return { startup: Promise.resolve() };
  });
  vi.stubEnv("VITE_T3CODE_PROVIDER_PLUGINS", "");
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
