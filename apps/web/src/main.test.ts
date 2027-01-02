import { expect, it, rs } from "@rstest/core";

rs.mock("./appInit", () => ({ startAppServices: () => ({ load: async () => {} }) }));
rs.mock("./AppRoot", () => ({ AppRoot: () => null }));
rs.mock("./cloud/publicConfig", () => ({
  resolveCloudPublicConfig: () => ({}),
  hasCloudPublicConfig: () => false,
}));
rs.mock("./i18n/runtime", () => ({ whenLocaleReady: async () => {} }));
rs.mock("react-dom/client", () => ({ default: { createRoot: () => ({ render: () => {} }) } }));

// Boots the entry in a fresh page that shares the tab's sessionStorage, as a reload does.
async function bootThenFailLazyChunk(sessionStorage: Map<string, string>) {
  rs.resetModules();
  const reload = rs.fn().mockName("location.reload");
  const page = Object.assign(new EventTarget(), {
    sessionStorage: {
      getItem: (key: string) => sessionStorage.get(key) ?? null,
      setItem: (key: string, value: string) => sessionStorage.set(key, value),
      removeItem: (key: string) => sessionStorage.delete(key),
    },
    location: Object.assign(new URL("http://127.0.0.1/"), { reload }),
  });
  rs.stubGlobal("fetch", () => Promise.resolve(new Response(null, { status: 404 })));
  rs.stubGlobal("window", page);
  rs.stubGlobal("document", { getElementById: () => ({}) });
  try {
    const { boot } = await import("./bootstrap");
    await boot;
    const { reloadOnChunkLoadError } = await import("./lib/chunkReloadGuard");
    // A reload first hears from the server.
    if (reloadOnChunkLoadError(new Error("Loading CSS chunk 2 failed.")))
      await rs.waitFor(() => expect(reload).toHaveBeenCalled());
    return reload;
  } finally {
    rs.unstubAllGlobals();
  }
}

it("reloads only once when a lazy chunk fails after every boot", async () => {
  const sessionStorage = new Map<string, string>();

  expect(await bootThenFailLazyChunk(sessionStorage)).toHaveBeenCalledTimes(1);
  expect(await bootThenFailLazyChunk(sessionStorage)).not.toHaveBeenCalled();
});

it("releases the early hosted connection when the main module takes over", async () => {
  rs.resetModules();
  const main = Promise.withResolvers<void>();
  const release = rs.fn();
  rs.doMock("./lib/telemetryFleet", () => ({
    startTelemetry: () => release,
  }));
  rs.stubEnv("VITE_HOSTED_APP_CHANNEL", "latest");
  rs.stubEnv("VITE_HTTP_URL", "");
  rs.stubEnv("VITE_WS_URL", "");
  rs.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { location: new URL("https://app.t3.codes/env/thread") }),
  );
  try {
    const { startHostedConnection } = await import("./connection/startHostedConnection");
    startHostedConnection(main.promise);
    expect(release).not.toHaveBeenCalled();
    main.resolve();
    await main.promise;
    expect(release).toHaveBeenCalledOnce();
  } finally {
    main.resolve();
    rs.doUnmock("./lib/telemetryFleet");
    rs.unstubAllGlobals();
    rs.unstubAllEnvs();
  }
});
