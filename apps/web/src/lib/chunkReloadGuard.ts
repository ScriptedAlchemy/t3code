// Deploys and desktop server swaps can invalidate lazy chunks; one reload fetches the fresh index.
// Keyed by build and kept across boots: a chunk loaded after boot can fail on every visit.
const CHUNK_RELOAD_GUARD_KEY = "t3code:chunk-load-reloaded";

const PROBE_TIMEOUT_MS = 5_000;
const MAX_PROBE_DELAY_MS = 10_000;

/** Whether whatever serves this page answers. A proxy in front of a stopped server gives a 5xx. */
async function pageIsServed(): Promise<boolean> {
  try {
    const { status } = await fetch(window.location.href, {
      method: "HEAD",
      cache: "no-store",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return status < 500;
  } catch {
    return false;
  }
}

let away = false;
const awayListeners = new Set<() => void>();
function setAway(next: boolean) {
  if (away === next) return;
  away = next;
  for (const listener of awayListeners) listener();
}

/** True while a reload or a chunk waits for the page's server to answer again. */
export const pageServerAway = {
  getSnapshot: () => away,
  subscribe: (listener: () => void) => {
    awayListeners.add(listener);
    return () => void awayListeners.delete(listener);
  },
};

/** Resolves once the page's server answers, and to whether it had to wait for that. */
async function whenPageIsServed(): Promise<boolean> {
  let waited = false;
  for (
    let delay = 1_000;
    !(await pageIsServed());
    delay = Math.min(delay * 2, MAX_PROBE_DELAY_MS)
  ) {
    waited = true;
    setAway(true);
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
  setAway(false);
  return waited;
}

/** Reloading onto a stopped server leaves the browser's own error page, which never comes back. */
export const reloadWhenServed = (): void =>
  void whenPageIsServed().then(() => window.location.reload());

export function reloadOnceForChunkLoadError(
  getStorage: () => Storage = () => window.sessionStorage,
  reload: () => void = reloadWhenServed,
  build = import.meta.env.APP_VERSION,
): boolean {
  let alreadyReloaded: boolean;
  try {
    const storage = getStorage();
    alreadyReloaded = storage.getItem(CHUNK_RELOAD_GUARD_KEY) === build;
    if (!alreadyReloaded) storage.setItem(CHUNK_RELOAD_GUARD_KEY, build);
  } catch {
    // Without storage, the reload guard cannot prevent an infinite loop.
    return false;
  }
  if (alreadyReloaded) return false;
  reload();
  return true;
}

// Browsers cache a failed dynamic import per document, so only a reload can retry it.
const CHUNK_LOAD_ERROR_PREFIXES = [
  "Failed to fetch dynamically imported module", // Chromium
  "error loading dynamically imported module", // Firefox
  "Importing a module script failed", // Safari
  "Unable to preload CSS for ", // Vite
  "Loading CSS chunk ", // Rspack, which names only JS failures ChunkLoadError
];

export function isChunkLoadError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "ChunkLoadError" ||
      CHUNK_LOAD_ERROR_PREFIXES.some((prefix) => error.message.startsWith(prefix)))
  );
}

export function reloadOnChunkLoadError(error: unknown): boolean {
  return isChunkLoadError(error) && reloadOnceForChunkLoadError();
}

// Rspack rejects the import directly. Only a required consumer should trigger a reload.
export function preloadChunk(load: () => Promise<unknown>): void {
  void load().catch(() => {});
}

export async function trackRequiredChunkLoad<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (!isChunkLoadError(error)) throw error;
    // A server that was away says nothing about the build, so the chunk gets another try first.
    if (await whenPageIsServed()) return trackRequiredChunkLoad(load);
    reloadOnChunkLoadError(error);
    throw error;
  }
}
