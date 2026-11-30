import type { ProviderClientDefinition } from "@t3tools/provider-core/client";
import { describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  createInstance: vi.fn(),
  loadRemote: vi.fn<() => Promise<unknown>>(),
  mainCatalog: vi.fn<(definitions: ReadonlyArray<ProviderClientDefinition>) => void>(),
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
    mocks.mainCatalog([...providerClients.definitions]);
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
  const original = clients.providerClients.definitions;
  const grok = original.find((definition) => definition.driverKind === "grok")!;
  return {
    clients,
    original,
    grok,
    error,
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
    await started.promise;
    expect(mocks.mainCatalog).not.toHaveBeenCalled();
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
    expect(mocks.mainCatalog).toHaveBeenCalledExactlyOnceWith([...harness.original, definition]);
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
    await started.promise;
    const importedBeforeRemote = mocks.mainCatalog.mock.calls.length > 0;
    remote.resolve({ grokClient: replacement });
    await boot;

    expect(importedBeforeRemote).toBe(false);
    expect(mocks.mainCatalog).toHaveBeenCalledExactlyOnceWith(
      harness.original.map((definition) =>
        definition === harness.grok ? replacement : definition,
      ),
    );
    expect(harness.clients.getProviderClient("grok")).toBe(replacement);
    expect(harness.error).not.toHaveBeenCalled();
    expect(mocks.showBootError).not.toHaveBeenCalled();
  });

  it.each([
    "unreachable",
    "missing export",
    "wrong driver",
    "invalid schema",
    "malformed model families",
    "malformed icon",
    "malformed environment fields",
    "malformed flags",
  ])(
    "keeps other providers usable without bundled Grok when the remote has %s",
    async (failure) => {
      using harness = await setup();
      switch (failure) {
        case "unreachable":
          mocks.loadRemote.mockRejectedValue(new Error("Remote unavailable"));
          break;
        case "missing export":
          mocks.loadRemote.mockResolvedValue(null);
          break;
        case "wrong driver":
          mocks.loadRemote.mockResolvedValue({
            grokClient: { ...harness.grok, driverKind: "codex" },
          });
          break;
        case "invalid schema":
          mocks.loadRemote.mockResolvedValue({
            grokClient: { ...harness.grok, settingsSchema: { fields: {} } },
          });
          break;
        case "malformed model families":
          mocks.loadRemote.mockResolvedValue({
            grokClient: { ...harness.grok, modelFamilies: 42 },
          });
          break;
        case "malformed icon":
          mocks.loadRemote.mockResolvedValue({
            grokClient: { ...harness.grok, icon: { ...harness.grok.icon, paths: "invalid" } },
          });
          break;
        case "malformed environment fields":
          mocks.loadRemote.mockResolvedValue({
            grokClient: { ...harness.grok, environmentFields: [{ name: "GROK_HOME" }] },
          });
          break;
        case "malformed flags":
          mocks.loadRemote.mockResolvedValue({
            grokClient: { ...harness.grok, featured: "false" },
          });
          break;
      }

      const { boot } = await import("./bootstrap");
      await boot;

      expect(mocks.mainCatalog).toHaveBeenCalledExactlyOnceWith(
        harness.original.filter((definition) => definition !== harness.grok),
      );
      expect(harness.clients.getProviderClient("grok")).toBeUndefined();
      expect(harness.error).toHaveBeenCalledOnce();
      expect(mocks.showBootError).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "https://t3.example.test/settings",
      "https://t3.example.test/federation/grok/mf-manifest.json",
    ],
    ["t3code://app/settings", "t3code://app/federation/grok/mf-manifest.json"],
    ["t3code-dev://app/settings", "t3code-dev://app/federation/grok/mf-manifest.json"],
  ])("resolves installed browser artifacts from %s", async (pageUrl, resolvedEntry) => {
    using harness = await setup("/federation/grok/mf-manifest.json", pageUrl);
    mocks.loadRemote.mockResolvedValue({ grokClient: harness.grok });

    const { boot } = await import("./bootstrap");
    await boot;

    expect(mocks.createInstance).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ remotes: [{ name: "t3_grok_web", entry: resolvedEntry }] }),
    );
    expect(harness.error).not.toHaveBeenCalled();
    expect(harness.clients.getProviderClient("grok")).toBe(harness.grok);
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

    expect(mocks.createInstance).not.toHaveBeenCalled();
    expect(mocks.loadRemote).not.toHaveBeenCalled();
    expect(harness.clients.getProviderClient("grok")).toBeUndefined();
    expect(mocks.mainCatalog).toHaveBeenCalledExactlyOnceWith(
      harness.original.filter((definition) => definition !== harness.grok),
    );
    expect(harness.error).toHaveBeenCalledOnce();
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
      await started.promise;
      await vi.runAllTimersAsync();
      await boot;
      const unavailableCatalog = harness.clients.providerClients;

      remote.resolve({ grokClient: harness.grok });
      await remote.promise;

      expect(harness.clients.providerClients).toBe(unavailableCatalog);
      expect(harness.clients.getProviderClient("grok")).toBeUndefined();
      expect(mocks.mainCatalog).toHaveBeenCalledExactlyOnceWith(
        harness.original.filter((definition) => definition !== harness.grok),
      );
      expect(harness.error).toHaveBeenCalledOnce();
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
    expect(harness.clients.getProviderClient("grok")).toBe(harness.grok);
    expect(harness.error).not.toHaveBeenCalled();
  });
});
