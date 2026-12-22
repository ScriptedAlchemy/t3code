// oxlint-disable effecttsgo/node-builtin-import -- Runs before the CLI's Effect runtime loads.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeZlib from "node:zlib";

import packageJson from "../package.json" with { type: "json" };

/** Records the build whose modules a warm-up has cached. Set while that build still needs one. */
let pendingMarker: { readonly path: string; readonly build: string } | undefined;

export const compileCacheNeedsWarmUp = () => pendingMarker !== undefined;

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
    const directory = openCompileCacheDirectory();
    if (directory === undefined || process.env.NODE_DISABLE_COMPILE_CACHE) return;
    const install = NodeZlib.crc32(NodePath.dirname(NodeURL.fileURLToPath(cliUrl))).toString(16);
    const path = NodePath.join(directory, `warmed-${install}`);
    const build = `${cliUrl} ${packageJson.version} ${process.version}`;
    if (readMarker(path) === build) NodeModule.enableCompileCache(directory);
    else if (!Reflect.get(globalThis, Symbol.for("t3code.preparedServerCache"))) {
      pendingMarker = { path, build };
    }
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
  if (pendingMarker === undefined) return;
  try {
    NodeOS.setPriority(NodeOS.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // Only ordering; a system that refuses it still gets the cache.
  }
  enableCliCompileCache();
  await loadServer();
  NodeModule.flushCompileCache();
  NodeFS.writeFileSync(pendingMarker.path, pendingMarker.build);
}
