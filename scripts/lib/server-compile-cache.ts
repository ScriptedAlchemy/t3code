/* oxlint-disable t3code/no-global-process-runtime -- Runs in the packaged engine before an Effect runtime exists. */
// oxlint-disable effecttsgo/node-builtin-import -- drives Node's compile cache with node:module, v8 and zlib before an Effect runtime exists
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeModule from "node:module";
import * as NodeV8 from "node:v8";
import * as NodeZlib from "node:zlib";
import * as NodeURL from "node:url";
import { enableRuntimeCompileCache } from "./compile-cache.ts";

export const MAX_WINDOWS_CACHE_MODULES = 128;

export const runtimeIdentity = () =>
  [
    process.versions.electron,
    process.version,
    process.platform,
    process.arch,
    NodeV8.cachedDataVersionTag(),
  ].join("-");

// Node 24's portable key is CRC32 of a one-byte type (CommonJS 0, ESM 1) and the relative filename.
// Generation verifies this against files produced by the packaged engine before shipping them.
export const cacheKey = (active: string, filename: string, esm = filename.endsWith(".mjs")) =>
  NodeZlib.crc32(NodePath.relative(active, filename), NodeZlib.crc32(Buffer.from([esm ? 1 : 0])))
    .toString(16)
    .padStart(8, "0");

/**
 * The folder Node uses inside a portable cache directory, known before the cache is on: once on, it
 * cannot be turned off. Generation verifies this too.
 */
const portableCacheFolder = () =>
  `${process.version}-${process.arch}-${NodeV8.cachedDataVersionTag().toString(16).padStart(8, "0")}`;

/** Keeps different installations and builds separate without reading or copying their source files. */
export const preparedCacheDirectory = (resources: string, cacheRoot: string) =>
  NodePath.join(cacheRoot, "server", NodeZlib.crc32(resources).toString(16));

export function seedPreparedCache(prepared: string, active: string, runtime: string): boolean {
  try {
    const manifest: unknown = JSON.parse(
      NodeFS.readFileSync(NodePath.join(prepared, "manifest.json"), "utf8"),
    );
    if (
      typeof manifest !== "object" ||
      manifest === null ||
      !("format" in manifest) ||
      manifest.format !== 1 ||
      !("runtime" in manifest) ||
      manifest.runtime !== runtime ||
      !("entries" in manifest) ||
      !Array.isArray(manifest.entries) ||
      manifest.entries.length === 0
    )
      return false;
    let checkExisting = false;
    for (const entry of manifest.entries) {
      if (
        typeof entry?.module !== "string" ||
        typeof entry?.file !== "string" ||
        (entry.esm !== undefined && entry.esm !== true) ||
        !/^[a-f0-9]{8}$/.test(entry.file) ||
        !/^(app|server)\.asar\/(apps\/server\/dist\/[^/\\]+\.mjs|node_modules\/(?:undici|node-pty|ffi-rs|@ff-labs\/fff-node)\/[\w/-]+\.js)$/.test(
          entry.module,
        )
      )
        return false;
      const source = NodePath.join(prepared, entry.file);
      const destination = NodePath.join(
        active,
        cacheKey(active, NodePath.join(NodePath.dirname(prepared), entry.module), entry.esm),
      );
      if (checkExisting && NodeFS.existsSync(destination)) continue;
      try {
        // Node replaces cache files atomically. A directory link would instead allow writes into signed resources.
        if (process.platform === "win32") NodeFS.linkSync(source, destination);
        else NodeFS.symlinkSync(source, destination);
      } catch {
        // Once a link already exists, check the remaining destinations before trying to create them.
        checkExisting = true;
      }
      if (!NodeFS.existsSync(destination)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function enablePreparedServerCache(entry: string, cacheRoot: string): boolean {
  try {
    const archive = entry.match(/^(.*[\\/](?:app|server)\.asar)[\\/]/)?.[1];
    if (!archive) return false;
    const resources = NodeFS.realpathSync(NodePath.dirname(archive));
    const prepared = NodePath.join(resources, "server-compile-cache");
    if (process.env.APPIMAGE && !NodeFS.existsSync(NodePath.join(prepared, "manifest.json")))
      return false;
    NodeFS.mkdirSync(NodePath.join(cacheRoot, "server"), { recursive: true });
    if (process.env.APPIMAGE) {
      try {
        for (const candidate of NodeFS.readdirSync(NodePath.join(cacheRoot, "server"), {
          withFileTypes: true,
        })) {
          if (!candidate.isDirectory() || !candidate.name.startsWith("appimage-")) continue;
          const abandoned = NodePath.join(cacheRoot, "server", candidate.name);
          let hasStaleLink = false;
          // Node nests files under an engine/UID directory and can replace links with regular files.
          const removable = NodeFS.readdirSync(abandoned, { withFileTypes: true }).every(
            (engine) =>
              engine.isDirectory() &&
              NodeFS.readdirSync(NodePath.join(abandoned, engine.name), {
                withFileTypes: true,
              }).every((file) => {
                if (!/^[a-f0-9]{8}$/.test(file.name)) return false;
                if (!file.isSymbolicLink()) return file.isFile();
                const target = NodeFS.readlinkSync(
                  NodePath.join(abandoned, engine.name, file.name),
                );
                const mount = target.match(/^(.*[\\/]\.mount_[^/\\]+)[\\/]/)?.[1];
                if (
                  !mount ||
                  !NodePath.isAbsolute(target) ||
                  NodePath.basename(NodePath.dirname(target)) !== "server-compile-cache" ||
                  !/^[a-f0-9]{8}$/.test(NodePath.basename(target))
                )
                  return false;
                if (NodeFS.lstatSync(mount, { throwIfNoEntry: false })) return false;
                hasStaleLink = true;
                return true;
              }),
          );
          if (removable && hasStaleLink) NodeFS.rmSync(abandoned, { recursive: true, force: true });
        }
      } catch {
        // Concurrent removal or restricted permissions must not prevent enabling this launch's cache.
      }
    }
    const directory = process.env.APPIMAGE
      ? NodeFS.mkdtempSync(NodePath.join(cacheRoot, "server", "appimage-"))
      : preparedCacheDirectory(resources, cacheRoot);
    if (process.env.APPIMAGE) {
      // Each mount has different module paths; discard its links rather than accumulating caches.
      process.once("exit", () => {
        try {
          NodeFS.rmSync(directory, { recursive: true, force: true });
        } catch {}
      });
    }
    const active = NodePath.join(directory, portableCacheFolder());
    NodeFS.mkdirSync(active, { recursive: true });
    if (!seedPreparedCache(prepared, active, runtimeIdentity())) {
      // The server's own cache logic takes over in this folder.
      Reflect.set(globalThis, Symbol.for("t3code.serverCacheDirectory"), directory);
      return false;
    }
    if (!enableRuntimeCompileCache(cacheRoot, directory)) return false;
    Reflect.set(globalThis, Symbol.for("t3code.preparedServerCache"), true);
    return true;
  } catch {
    return false;
  }
}

export async function generatePreparedServerCache(resourcesInput: string): Promise<void> {
  const resources = NodeFS.realpathSync(resourcesInput);
  const prepared = NodePath.join(resources, "server-compile-cache");
  const archive = NodeFS.existsSync(NodePath.join(resources, "server.asar"))
    ? "server.asar"
    : "app.asar";
  const dist = NodePath.join(resources, archive, "apps/server/dist");
  NodeFS.mkdirSync(prepared, { recursive: true });
  const result = NodeModule.enableCompileCache({ directory: prepared, portable: true });
  if (result.status !== NodeModule.constants.compileCacheStatus.ENABLED)
    throw new Error("Cannot enable release compile cache");
  const files = NodeFS.readdirSync(dist);
  const clis = files.filter((file) => /^binCli-.*\.mjs$/.test(file));
  if (clis.length > 1) throw new Error("Ambiguous bundled CLI entry");
  const cli = clis[0];
  if (!cli) throw new Error("Missing bundled server CLI");
  const servers = files.filter((file) => /^server-.*\.mjs$/.test(file));
  if (servers.length > 1) throw new Error("Ambiguous bundled server entry");
  const server = servers[0];
  if (!server) throw new Error("Missing bundled server entry");
  await import(NodeURL.pathToFileURL(NodePath.join(dist, cli)).href);
  // The CLI loads the server dynamically; importing its declarative layers does not launch them.
  await import(NodeURL.pathToFileURL(NodePath.join(dist, server)).href);
  const modules = files
    .filter((file) => file !== cli && file !== server && file.endsWith(".mjs"))
    .sort()
    .map((file) => `apps/server/dist/${file}`);
  // Windows terminates the server without flushing and caps the number of packaged files.
  if (process.platform !== "win32") {
    // Importing the CLI and server alone skips the launcher, serve command and first-run migrations.
    const startupChunk =
      /^(binMain|outboundHttp|consoleStdin|serverCommand|MigrationPrograms)-.+\.mjs$/;
    // The Mac desktop loads provider adapters and their shared SDKs on first launch.
    const macStartupChunk = /^(CodexAdapter|providerShares|sdk|client|dist)-.+\.mjs$/;
    for (const file of files) {
      if (
        file === "bin.mjs" ||
        startupChunk.test(file) ||
        (process.platform === "darwin" && macStartupChunk.test(file))
      ) {
        await import(NodeURL.pathToFileURL(NodePath.join(dist, file)).href);
      }
    }
    const require = NodeModule.createRequire(NodePath.join(dist, server));
    const packages =
      process.platform === "darwin"
        ? ["undici", "node-pty", "ffi-rs", "@ff-labs/fff-node"]
        : ["undici"];
    for (const name of packages) require(name);
    const root = NodePath.join(resources, archive);
    for (const file of Object.keys(require.cache)) {
      const module = NodePath.relative(root, file);
      // Only JavaScript wrappers have bytecode. Leave native bindings in place.
      if (
        module.endsWith(".js") &&
        packages.some((name) => module.startsWith(`node_modules/${name}/`))
      )
        modules.push(module);
    }
  }
  NodeModule.flushCompileCache();
  const active = NodeModule.getCompileCacheDir()!;
  if (NodePath.basename(active) !== portableCacheFolder())
    throw new Error("Packaged engine cache folder format is unsupported");
  const candidates = [`apps/server/dist/${cli}`, `apps/server/dist/${server}`, ...modules];
  const entries: Array<{ module: string; file: string; esm?: true }> = [];
  for (const module of candidates) {
    // Some packages export ES modules as .js even through require(). Use the
    // key the packaged engine actually wrote and preserve its type on relocation.
    const filename = NodePath.join(resources, archive, module);
    const defaultKey = cacheKey(active, filename);
    const esm = module.endsWith(".js") && !NodeFS.existsSync(NodePath.join(active, defaultKey));
    const key = esm ? cacheKey(active, filename, true) : defaultKey;
    if (!NodeFS.existsSync(NodePath.join(active, key))) continue;
    NodeFS.copyFileSync(NodePath.join(active, key), NodePath.join(prepared, key));
    entries.push({
      module: `${archive}/${module}`,
      file: key,
      ...(esm ? { esm: true as const } : {}),
    });
    if (process.platform === "win32" && entries.length === MAX_WINDOWS_CACHE_MODULES) break;
  }
  if (![cli, server].every((file) => entries.some((entry) => entry.module.endsWith(`/${file}`))))
    throw new Error("Packaged engine cache key format is unsupported");
  NodeFS.writeFileSync(
    NodePath.join(prepared, "manifest.json"),
    JSON.stringify({ format: 1, runtime: runtimeIdentity(), entries }),
  );
  NodeFS.rmSync(active, { recursive: true });
}
