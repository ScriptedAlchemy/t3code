import { describe, expect, it, rs } from "@rstest/core";

const mocks = rs.hoisted(() => ({ showBootError: rs.fn().mockName("showBootError") }));

rs.mock("./lib/bootError", () => ({
  showBootError: mocks.showBootError,
  showBootReconnecting: () => {},
}));

rs.mock("./main", () => {
  throw Object.assign(new Error("Loading chunk app-main failed."), { name: "ChunkLoadError" });
});

function createStorageStub(initial: Record<string, string> = {}): Storage {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => store.clear(),
    key: (index) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

async function bootWithFailingMainChunk(storage: Storage) {
  rs.resetModules();
  mocks.showBootError.mockClear();
  const reload = rs.fn().mockName("location.reload");
  rs.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      sessionStorage: storage,
      location: { href: "http://t3.test/", reload },
    }),
  );
  rs.stubGlobal("fetch", async () => new Response());
  try {
    const { boot } = await import("./bootstrap");
    await boot;
    // A reload first hears from the server.
    if (mocks.showBootError.mock.calls.length === 0)
      await rs.waitFor(() => expect(reload).toHaveBeenCalled());
    return { reload, showBootError: mocks.showBootError };
  } finally {
    rs.unstubAllGlobals();
  }
}

describe("bootstrap", () => {
  it("reloads once instead of showing the boot error when the main chunk fails to load", async () => {
    const { reload, showBootError } = await bootWithFailingMainChunk(createStorageStub());

    expect(reload).toHaveBeenCalledTimes(1);
    expect(showBootError).not.toHaveBeenCalled();
  });

  it("shows the boot error when the main chunk fails again after the reload", async () => {
    const { reload, showBootError } = await bootWithFailingMainChunk(
      createStorageStub({ "t3code:chunk-load-reloaded": import.meta.env.APP_VERSION }),
    );

    expect(reload).not.toHaveBeenCalled();
    expect(showBootError).toHaveBeenCalledTimes(1);
  });
});
