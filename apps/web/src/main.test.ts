import { expect, it, rs } from "@rstest/core";
import * as tanstackReactRouter from "@tanstack/react-router" with { rstest: "importActual" };

rs.mock("./routeTree.gen", () => ({
  routeTree: tanstackReactRouter.createRootRoute(),
}));
rs.mock("./appInit", () => ({ startAppServices: () => ({ load: async () => {} }) }));
rs.mock("./AppRoot", () => ({ AppRoot: () => null }));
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
    location: { reload },
  });
  const { createMemoryHistory } = await import("@tanstack/react-router");
  const { getRouter } = await import("./router");
  const router = getRouter(createMemoryHistory());
  rs.stubGlobal("window", page);
  rs.stubGlobal("document", { getElementById: () => ({}) });
  try {
    const { boot } = await import("./bootstrap");
    await boot;
    router.options.defaultOnCatch?.(
      Object.assign(new Error("Loading CSS chunk 2 failed."), { name: "ChunkLoadError" }),
      {},
    );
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
