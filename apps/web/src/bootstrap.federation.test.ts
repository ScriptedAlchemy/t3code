import { describe, expect, it, vi } from "vite-plus/test";

type CatalogEntry = [driver: string, label: string];

const mocks = vi.hoisted(() => ({
  registerRemotes: vi.fn(),
  loadRemote: vi.fn<() => Promise<unknown>>(),
  mainCatalog: vi.fn<(catalog: CatalogEntry[]) => void>(),
  showBootError: vi.fn(),
}));

vi.mock("@module-federation/runtime", () => ({
  getInstance: (find: (instance: { name: string }) => boolean) => {
    return find({ name: "t3_web_host" })
      ? { loadRemote: mocks.loadRemote, registerRemotes: mocks.registerRemotes }
      : null;
  },
}));
vi.mock("./lib/bootError", () => ({ showBootError: mocks.showBootError }));

async function setup(
  entry = "https://plugins.example.test/grok/web/mf-manifest.json",
  pageUrl = "https://t3.example.test/",
) {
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
  vi.stubEnv("VITE_T3CODE_GROK_CLIENT_REMOTE", entry);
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
  const grok = clients.getProviderClient("cursor")!;
  const withoutGrok = original.filter(([kind]) => kind !== "cursor");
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
    remote.resolve({ cursorClient: replacement });
    await boot;

    expect(mocks.mainCatalog).toHaveBeenCalledExactlyOnceWith(
      harness.original.map(([kind, label]) => [
        kind,
        kind === "cursor" ? "Grok from the remote artifact" : label,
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
    mocks.loadRemote.mockResolvedValue({ cursorClient: { ...harness.grok, ...fields } });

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
      cursorClient: { ...harness.grok, label: "Installed Grok" },
    });

    const { boot } = await import("./bootstrap");
    await boot;

    expect(mocks.registerRemotes).toHaveBeenCalledWith([
      expect.objectContaining({ entry: resolvedEntry }),
    ]);
    expect(harness.clients.getProviderClient("cursor")?.label).toBe("Installed Grok");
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

      remote.resolve({ cursorClient: harness.grok });
      await remote.promise;

      expect(harness.clients.getProviderClient("cursor")).toBeUndefined();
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
    expect(harness.clients.getProviderClient("cursor")?.label).toBe("Grok Build");
  });
});
