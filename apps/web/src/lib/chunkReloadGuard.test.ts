import { describe, expect, it, rs } from "@rstest/core";

import {
  isChunkLoadError,
  pageServerAway,
  preloadChunk,
  reloadOnceForChunkLoadError,
  trackRequiredChunkLoad,
} from "./chunkReloadGuard";

function createStorageStub(): Storage {
  const store = new Map<string, string>();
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

const chunkError = () =>
  Object.assign(new Error("Loading chunk 12 failed."), { name: "ChunkLoadError" });
/** A page whose server answers the guard's probe with `probe`. */
function stubPage(reload: () => void, probe: () => Promise<Response>) {
  const location = { href: "http://t3.test/", reload };
  rs.stubGlobal("window", { sessionStorage: createStorageStub(), location });
  rs.stubGlobal("fetch", probe);
}

describe("reloadOnceForChunkLoadError", () => {
  it("reloads on the first failure and lets the second one surface", () => {
    const storage = createStorageStub();
    const reload = rs.fn();

    expect(reloadOnceForChunkLoadError(() => storage, reload, "1.0.0")).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);

    expect(reloadOnceForChunkLoadError(() => storage, reload, "1.0.0")).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("isChunkLoadError", () => {
  it.each([
    ["Failed to fetch dynamically imported module: t3code://app/assets/a.js", true],
    ["Unable to preload CSS for /assets/route.css", true],
    ["Loading CSS chunk 2 failed.\\n(/assets/route.css)", true],
    ["Cannot read properties of undefined", false],
  ])("%s", (message, expected) => {
    expect(isChunkLoadError(new TypeError(message))).toBe(expected);
  });
});

describe("preloadChunk and trackRequiredChunkLoad", () => {
  it("only reloads when a required consumer sees the failed preload", async () => {
    const reload = rs.fn();
    stubPage(reload, async () => new Response());
    try {
      const error = chunkError();
      const shared = Promise.reject(error);
      preloadChunk(() => shared);
      await expect(shared).rejects.toBe(error);
      expect(reload).not.toHaveBeenCalled();
      await expect(trackRequiredChunkLoad(() => shared)).rejects.toBe(error);
      await rs.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    } finally {
      rs.unstubAllGlobals();
    }
  });

  it.each([
    ["refuses connections", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["is down behind its proxy", async () => new Response(null, { status: 502 })],
  ])("waits for a server that %s, then loads the chunk without a reload", async (_, away) => {
    rs.useFakeTimers();
    const reload = rs.fn();
    let answers = away;
    stubPage(reload, () => answers());
    try {
      let chunks = 0;
      const panel = trackRequiredChunkLoad(async () => {
        chunks += 1;
        if (answers === away) throw chunkError();
        return "panel";
      });
      await rs.advanceTimersByTimeAsync(60_000);
      expect(pageServerAway.getSnapshot()).toBe(true);
      expect(chunks).toBe(1);
      answers = async () => new Response();
      await rs.advanceTimersByTimeAsync(10_000);
      await expect(panel).resolves.toBe("panel");
      expect(pageServerAway.getSnapshot()).toBe(false);
      expect(reload).not.toHaveBeenCalled();
    } finally {
      rs.useRealTimers();
      rs.unstubAllGlobals();
    }
  });

  it("reloads only once the server is back when another build replaced the chunk", async () => {
    rs.useFakeTimers();
    const reload = rs.fn();
    let up = false;
    stubPage(reload, async () => new Response(null, { status: up ? 200 : 503 }));
    try {
      const failed = trackRequiredChunkLoad(async () => Promise.reject(chunkError()));
      const seen = expect(failed).rejects.toThrow("Loading chunk 12 failed.");
      await rs.advanceTimersByTimeAsync(60_000);
      expect(reload).not.toHaveBeenCalled();
      up = true;
      await rs.advanceTimersByTimeAsync(10_000);
      await seen;
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      rs.useRealTimers();
      rs.unstubAllGlobals();
    }
  });
});
