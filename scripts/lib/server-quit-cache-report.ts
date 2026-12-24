// oxlint-disable effecttsgo/node-builtin-import -- the standalone launch harness calls this after the packaged app exits
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { listPackage } from "@electron/asar";

import { cacheKey, preparedCacheDirectory } from "./server-compile-cache.ts";

// The server forces its exit after SIGTERM: 130 when only interrupted, 0 when it finished first.
const CLEAN_BACKEND_EXITS: ReadonlyArray<unknown> = [0, 130];

interface TraceSpan {
  readonly name: string;
  readonly durationMs: number;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly exit: { readonly _tag: string };
}

/** Reads one span name from a trace and its rotated files. */
function readSpans(logs: string, trace: string, name: string): TraceSpan[] {
  if (!NodeFS.existsSync(logs)) return [];
  return NodeFS.readdirSync(logs)
    .filter((file) => file === trace || file.startsWith(`${trace}.`))
    .flatMap((file) => NodeFS.readFileSync(NodePath.join(logs, file), "utf8").split("\n"))
    .filter((line) => line.includes(`"${name}"`))
    .flatMap((line) => {
      try {
        const span: TraceSpan = JSON.parse(line);
        return span.name === name ? [span] : [];
      } catch {
        // A killed process can leave a partial last line.
        return [];
      }
    });
}

function cacheFiles(directory: string) {
  if (!NodeFS.existsSync(directory)) return [];
  return NodeFS.readdirSync(directory, { recursive: true, encoding: "utf8" }).flatMap((name) => {
    const path = NodePath.join(directory, name);
    const stat = NodeFS.lstatSync(path, { throwIfNoEntry: false });
    if (!stat || stat.isDirectory()) return [];
    // Node replaces entries by renaming, so a rewritten entry has the same path but a new time.
    return [{ path, id: `${path}:${stat.mtimeMs}`, size: stat.size, link: stat.isSymbolicLink() }];
  });
}
type CacheFile = ReturnType<typeof cacheFiles>[number];

const isEntry = (file: CacheFile) => /^[0-9a-f]{8}$/.test(NodePath.basename(file.path));
// Node writes `<entry>.<random>` and renames it when complete.
const isUnfinished = (file: CacheFile) => /^[0-9a-f]{8}\./.test(NodePath.basename(file.path));

/** Names the packaged module behind each cache file. Node's names are one-way hashes. */
function packagedModules(archive: string, active: string): Map<string, string> {
  const modules = new Map<string, string>();
  if (!NodeFS.existsSync(archive)) return modules;
  for (const entry of listPackage(archive, { isPack: false })) {
    if (!/\.[cm]?js$/.test(entry)) continue;
    const file = NodePath.join(archive, entry);
    for (const esm of [false, true]) modules.set(cacheKey(active, file, esm), entry.slice(1));
  }
  return modules;
}

function describeWrites(files: ReadonlyArray<CacheFile>, modules: ReadonlyMap<string, string>) {
  const names = files.flatMap((file) => modules.get(NodePath.basename(file.path)) ?? []);
  return {
    entries: files.length,
    bytes: files.reduce((sum, file) => sum + file.size, 0),
    serverModules: names.filter((name) => name.startsWith("apps/server/dist/")).length,
    packageModules: names.filter((name) => name.startsWith("node_modules/")).length,
    unnamedEntries: files.length - names.length,
    modules: names.sort(),
  };
}

/**
 * Counts what the packaged server adds to its compile cache during one launch. Prepared entries are
 * links into the app, so a regular file is one the server had to write itself.
 */
export function watchServerQuitCache(resourcesInput: string, cacheRoot: string) {
  const resources = NodeFS.realpathSync(resourcesInput);
  const directory = preparedCacheDirectory(resources, cacheRoot);
  const firstLaunch = !NodeFS.existsSync(directory);
  const written = () => cacheFiles(directory).filter((file) => !file.link && isEntry(file));
  const beforeLaunch = new Set(written().map((file) => file.id));
  let beforeQuit: CacheFile[] | undefined;

  return {
    /** Call before asking the app to quit. */
    quitting: () => {
      beforeQuit = written().filter((file) => !beforeLaunch.has(file.id));
    },
    report: (launch: {
      readonly logs: string;
      readonly smokePassed: boolean;
      /** Null when the app had already exited by itself. */
      readonly quitMs: number | null;
      readonly exitCode: number | null;
    }) => {
      const files = cacheFiles(directory);
      const entries = files.filter(isEntry);
      const unfinishedFiles = files.filter(isUnfinished).length;
      const earlier = new Set([...beforeLaunch, ...(beforeQuit ?? []).map((file) => file.id)]);
      const atQuit = entries.filter((file) => !file.link && !earlier.has(file.id));

      const starts = readSpans(launch.logs, "server.trace.ndjson", "server.startup");
      const serverCaches = starts.map((span) => span.attributes["server.compile_cache"] ?? null);
      const exits = readSpans(
        launch.logs,
        "desktop.trace.ndjson",
        "desktop.backendProcess.awaitExit",
      );
      const backendExits = exits.map((span) =>
        span.exit._tag === "Success" ? (span.attributes["process.exit.code"] ?? null) : "killed",
      );
      const stopMs = readSpans(
        launch.logs,
        "desktop.trace.ndjson",
        "desktop.backendInstance.closeScope",
      ).at(-1)?.durationMs;

      // Each of these can make a low count mean something other than "little was left to write".
      const unconfirmed = Object.entries({
        "the launch check failed": !launch.smokePassed,
        "this app had already used its cache": !firstLaunch,
        "the server did not report using the prepared cache":
          serverCaches.length !== 1 || serverCaches[0] !== "prepared",
        "the cache folder has no entries": entries.length === 0,
        "the app was not asked to quit": beforeQuit === undefined || launch.quitMs === null,
        "the app did not exit cleanly": launch.exitCode !== 0,
        "the server did not run once and exit cleanly":
          backendExits.length !== 1 || !CLEAN_BACKEND_EXITS.includes(backendExits[0]),
        "cache writes were left unfinished": unfinishedFiles > 0,
      }).flatMap(([reason, applies]) => (applies ? [reason] : []));

      const sample = entries.find((file) => file.link) ?? entries[0];
      const modules = packagedModules(
        NodePath.join(resources, "app.asar"),
        sample ? NodePath.dirname(sample.path) : directory,
      );
      return {
        confirmed: unconfirmed.length === 0,
        unconfirmed,
        firstLaunch,
        smokePassed: launch.smokePassed,
        serverCaches,
        preparedEntries: entries.filter((file) => file.link).length,
        unfinishedFiles,
        appExitCode: launch.exitCode,
        appQuitMs: launch.quitMs === null ? null : Math.round(launch.quitMs),
        backendExits,
        backendStopMs: stopMs === undefined ? null : Math.round(stopMs),
        beforeQuit: beforeQuit ? describeWrites(beforeQuit, modules) : null,
        atQuit: describeWrites(atQuit, modules),
      };
    },
  };
}
