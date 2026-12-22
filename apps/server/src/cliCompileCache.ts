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
  if (!process.env.APPIMAGE) return directory;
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
    if (readMarker(marker) === build) NodeModule.enableCompileCache(cache);
    else pendingWarmUp = { cache, marker, build };
  } catch {}
}

function readMarker(path: string): string | undefined {
  try {
    return NodeFS.readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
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
  NodeModule.enableCompileCache(pendingWarmUp.cache);
  const active = NodeModule.getCompileCacheDir();
  if (active === undefined) return;
  await loadServer();
  // Node reports no write errors, but a failed write leaves its temporary file behind.
  const temporaryFiles = () =>
    NodeFS.readdirSync(active).filter((name) => !/^[0-9a-f]{8}$/.test(name));
  const earlier = new Set(temporaryFiles());
  NodeModule.flushCompileCache();
  if (temporaryFiles().some((name) => !earlier.has(name))) return;
  NodeFS.writeFileSync(pendingWarmUp.marker, pendingWarmUp.build);
}
