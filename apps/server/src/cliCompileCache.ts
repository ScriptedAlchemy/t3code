// oxlint-disable effecttsgo/node-builtin-import -- Runs before the CLI's Effect runtime loads.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSea from "node:sea";
import * as NodeURL from "node:url";
import * as NodeV8 from "node:v8";
import * as NodeZlib from "node:zlib";

import { enableRuntimeCompileCache } from "../../../scripts/lib/compile-cache.ts";
import packageJson from "../package.json" with { type: "json" };

/** What a finished warm-up should have written. The cache is used only while all of it exists. */
interface Marker {
  readonly build: string;
  readonly folder: string;
  readonly entries: ReadonlyArray<string>;
  /** Warm-ups of this build in a row that finished without all of their entries. */
  readonly unconfirmed: number;
}

// A second try covers a disk that was full. If Node names entries differently, none can succeed.
const MAX_UNCONFIRMED_WARM_UPS = 2;

/** Exit code of a warm-up that will not be tried again for this build. */
export const WARM_UP_GAVE_UP = 3;

interface WarmUp {
  readonly cache: NodeModule.EnableCompileCacheOptions & { readonly directory: string };
  readonly marker: string;
  readonly build: string;
}

/** Set while this build's cache still has to be written by a warm-up process. */
let pendingWarmUp: WarmUp | undefined;

/** The marker a warm-up of this build has to write, if one is needed. */
export const compileCacheMarker = () => pendingWarmUp?.marker;

/** Whether Node is caching compiled modules in this process, and if the desktop prepared the cache. */
export const compileCacheState = () => {
  if (NodeModule.getCompileCacheDir() === undefined) return "off";
  return Reflect.get(globalThis, Symbol.for("t3code.preparedServerCache")) ? "prepared" : "on";
};

function openCompileCacheDirectory(): string | undefined {
  const xdgCacheHome = process.env.XDG_CACHE_HOME;
  const cacheRoot =
    // The XDG spec ignores relative paths.
    xdgCacheHome && NodePath.isAbsolute(xdgCacheHome)
      ? xdgCacheHome
      : // oxlint-disable-next-line t3code/no-global-process-runtime -- Runs before the CLI's Effect runtime loads.
        process.platform === "linux"
        ? NodePath.join(NodeOS.homedir(), ".cache")
        : NodeOS.tmpdir();
  const directory = NodePath.join(cacheRoot, "t3code", "compile-cache");
  // An AppImage's clean-up, also in older versions, removes only engine folders directly in
  // `directory`, so other installs cache one level down.
  if (!process.env.APPIMAGE) return NodePath.join(directory, "installs");
  // AppImage paths change each launch. Older shims cached anyway, filling Node's engine folders.
  for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && /^v\d/.test(entry.name)) {
      NodeFS.rmSync(NodePath.join(directory, entry.name), { recursive: true, force: true });
    }
  }
  return undefined;
}

export function enableCliCompileCache(): void {
  try {
    const directory = openCompileCacheDirectory();
    if (directory !== undefined) enableRuntimeCompileCache(directory);
  } catch {}
}

/**
 * Node writes every new cache entry in one synchronous pass, which on a slow disk blocks for many
 * seconds. A server whose build is not cached yet leaves that to a warm-up process
 * (see `warmCompileCache`) and runs uncached, so it has nothing to write at exit either.
 */
export function enableServerCompileCache(cliUrl: string): void {
  try {
    if (
      process.env.NODE_DISABLE_COMPILE_CACHE ||
      Reflect.get(globalThis, Symbol.for("t3code.preparedServerCache"))
    ) {
      return;
    }
    const directory = openCompileCacheDirectory();
    if (directory === undefined) return;
    // The desktop's --require script names its own folder when it has no prepared cache to use.
    const desktopDirectory: unknown = Reflect.get(
      globalThis,
      Symbol.for("t3code.serverCacheDirectory"),
    );
    const cache =
      typeof desktopDirectory === "string"
        ? { directory: desktopDirectory, portable: true }
        : { directory };
    const cliPath = NodeURL.fileURLToPath(cliUrl);
    const install = NodeZlib.crc32(NodePath.dirname(cliPath)).toString(16);
    const marker = NodePath.join(cache.directory, `warmed-${install}`);
    // A bundle's entry names its chunks by content hash, so it changes with any of them.
    const entry = NodeSea.isSea()
      ? new Uint8Array(NodeSea.getRawAsset("binMain.mjs"))
      : NodeFS.readFileSync(cliPath);
    const build = [
      cliUrl,
      packageJson.version,
      NodeZlib.crc32(entry),
      process.version,
      NodeV8.cachedDataVersionTag(),
    ].join(" ");
    const previous = readMarker(marker, build);
    if (
      previous !== undefined &&
      hasEntries(NodePath.join(cache.directory, previous.folder), previous.entries)
    ) {
      if (typeof desktopDirectory === "string") {
        // The desktop's folder is `<cache root>/server/<install>`.
        enableRuntimeCompileCache(
          NodePath.dirname(NodePath.dirname(desktopDirectory)),
          desktopDirectory,
        );
      } else {
        enableRuntimeCompileCache(cache.directory);
      }
    } else if (previous === undefined || previous.unconfirmed < MAX_UNCONFIRMED_WARM_UPS) {
      pendingWarmUp = { cache, marker, build };
    }
  } catch {}
}

function readMarker(path: string, build: string): Marker | undefined {
  try {
    const marker: Marker = JSON.parse(NodeFS.readFileSync(path, "utf8"));
    return marker.build === build ? marker : undefined;
  } catch {
    return undefined;
  }
}

function hasEntries(folder: string, entries: ReadonlyArray<string>): boolean {
  try {
    const files = new Set(NodeFS.readdirSync(folder));
    return entries.length > 0 && entries.every((entry) => files.has(entry));
  } catch {
    return false;
  }
}

/** Node's names for a module's cache entries, from GetCacheKey in its src/compile_cache.cc. */
function cacheEntryNames(
  url: string,
  format: string,
  portableFolder: string | undefined,
): ReadonlyArray<string> {
  const esm = format.startsWith("module");
  const path = NodeURL.fileURLToPath(url);
  const relative = portableFolder && NodePath.relative(portableFolder, path);
  // There is no relative path between Windows drives.
  const name = relative && !NodePath.isAbsolute(relative) ? relative : esm ? url : path;
  // Node also caches the JavaScript it makes from a TypeScript file.
  const types = [esm ? 1 : 0, ...(format.endsWith("-typescript") ? [2] : [])];
  return types.map((type) =>
    NodeZlib.crc32(name, NodeZlib.crc32(new Uint8Array([type])))
      .toString(16)
      .padStart(8, "0"),
  );
}

/** Runs in the warm-up process, and returns its exit code. */
export async function writeServerCompileCache(
  cliUrl: string,
  loadServer: () => Promise<unknown>,
  staging?: string,
): Promise<number> {
  enableServerCompileCache(cliUrl);
  if (pendingWarmUp === undefined) return 0;
  try {
    NodeOS.setPriority(NodeOS.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // Only ordering; a system that refuses it still gets the cache.
  }
  const { cache, marker, build } = pendingWarmUp;
  // A sibling keeps portable cache keys relative to the same depth as the final folder.
  // Direct invocations without a supervising server own their temporary directory.
  const parent = NodePath.dirname(cache.directory);
  NodeFS.mkdirSync(parent, { recursive: true });
  using scratch = staging
    ? undefined
    : NodeFS.mkdtempDisposableSync(NodePath.join(parent, "warm-"));
  const directory = staging ?? scratch!.path;
  const result = NodeModule.enableCompileCache({ ...cache, directory });
  if (result.status !== NodeModule.constants.compileCacheStatus.ENABLED) return 0;
  const active = NodeModule.getCompileCacheDir();
  if (active === undefined) return 0;
  const entries = new Set<string>();
  NodeModule.registerHooks({
    load(url, context, next) {
      const loaded = next(url, context);
      // Node names no format for a package's plain CommonJS file.
      const format = loaded.format ?? (/\.c?js$/.test(url) ? "commonjs" : "");
      if (url.startsWith("file:") && /^(?:module|commonjs)/.test(format)) {
        const portableFolder = cache.portable ? active : undefined;
        for (const name of cacheEntryNames(url, format, portableFolder)) entries.add(name);
      }
      return loaded;
    },
  });
  await loadServer();
  NodeModule.flushCompileCache();
  const expected = [...entries];
  // Publish only complete entries. Other writers can flush these same keys concurrently.
  const destination = NodePath.join(cache.directory, NodePath.basename(active));
  NodeFS.mkdirSync(destination, { recursive: true });
  for (const entry of expected) {
    try {
      NodeFS.renameSync(NodePath.join(active, entry), NodePath.join(destination, entry));
    } catch {
      // A missing write or a concurrent writer is accounted for by the check below.
    }
  }
  const unconfirmed = hasEntries(destination, expected)
    ? 0
    : (readMarker(marker, build)?.unconfirmed ?? 0) + 1;
  const written: Marker = {
    build,
    folder: NodePath.basename(active),
    entries: expected,
    unconfirmed,
  };
  NodeFS.writeFileSync(marker, JSON.stringify(written));
  return unconfirmed < MAX_UNCONFIRMED_WARM_UPS ? 0 : WARM_UP_GAVE_UP;
}
