// oxlint-disable effecttsgo/node-builtin-import -- Runs before the CLI's Effect runtime loads.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSea from "node:sea";
import * as NodeURL from "node:url";
import * as NodeV8 from "node:v8";
import * as NodeZlib from "node:zlib";

import packageJson from "../package.json" with { type: "json" };

/** What a finished warm-up wrote. A cache that no longer holds all of it is written again. */
interface Marker {
  readonly build: string;
  readonly folder: string;
  readonly entries: ReadonlyArray<string>;
}

interface WarmUp {
  readonly cache: NodeModule.EnableCompileCacheOptions & { readonly directory: string };
  readonly marker: string;
  readonly build: string;
}

/** Set while this build's cache still has to be written by a warm-up process. */
let pendingWarmUp: WarmUp | undefined;

export const compileCacheNeedsWarmUp = () => pendingWarmUp !== undefined;

function openCompileCacheDirectory(): string | undefined {
  const cacheRoot =
    process.env.XDG_CACHE_HOME ||
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Runs before the CLI's Effect runtime loads.
    (process.platform === "linux" ? NodePath.join(NodeOS.homedir(), ".cache") : NodeOS.tmpdir());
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
    if (directory !== undefined) NodeModule.enableCompileCache(directory);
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
    if (isWarm(cache.directory, marker, build)) NodeModule.enableCompileCache(cache);
    else pendingWarmUp = { cache, marker, build };
  } catch {}
}

function isWarm(directory: string, markerPath: string, build: string): boolean {
  try {
    const marker: Marker = JSON.parse(NodeFS.readFileSync(markerPath, "utf8"));
    return (
      marker.build === build && hasEntries(NodePath.join(directory, marker.folder), marker.entries)
    );
  } catch {
    return false;
  }
}

function hasEntries(folder: string, entries: ReadonlyArray<string>): boolean {
  const files = new Set(NodeFS.readdirSync(folder));
  return entries.every((entry) => files.has(entry));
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

/** Runs in the warm-up process. */
export async function writeServerCompileCache(
  cliUrl: string,
  loadServer: () => Promise<unknown>,
): Promise<void> {
  enableServerCompileCache(cliUrl);
  if (pendingWarmUp === undefined) return;
  try {
    NodeOS.setPriority(NodeOS.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // Only ordering; a system that refuses it still gets the cache.
  }
  const { cache, marker, build } = pendingWarmUp;
  NodeModule.enableCompileCache(cache);
  const active = NodeModule.getCompileCacheDir();
  if (active === undefined) return;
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
  // Node reports no write errors, so look for the files.
  if (!hasEntries(active, [...entries])) return;
  const written: Marker = { build, folder: NodePath.basename(active), entries: [...entries] };
  NodeFS.writeFileSync(marker, JSON.stringify(written));
}
