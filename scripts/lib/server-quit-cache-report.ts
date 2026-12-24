// oxlint-disable effecttsgo/node-builtin-import -- the standalone launch harness calls this after the packaged app exits
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { listPackage } from "@electron/asar";

import { cacheKey, preparedCacheDirectory } from "./server-compile-cache.ts";

// The desktop sends SIGKILL after this grace, which would cut the server's cache write short.
const BACKEND_STOP_GRACE_MS = 5_000;

const cacheFiles = (directory: string) =>
  NodeFS.existsSync(directory)
    ? NodeFS.readdirSync(directory, { recursive: true, withFileTypes: true }).map((file) => ({
        path: NodePath.join(file.parentPath, file.name),
        link: file.isSymbolicLink(),
        regular: file.isFile(),
      }))
    : [];

/** Names the packaged module behind each cache file. Node's names are one-way hashes. */
function packagedModules(archive: string, active: string): Map<string, string> {
  const modules = new Map<string, string>();
  for (const entry of listPackage(archive, { isPack: false })) {
    if (!/\.[cm]?js$/.test(entry)) continue;
    const file = NodePath.join(archive, entry);
    for (const esm of [false, true]) modules.set(cacheKey(active, file, esm), entry.slice(1));
  }
  return modules;
}

function backendStopMs(desktopTrace: string): number | null {
  if (!NodeFS.existsSync(desktopTrace)) return null;
  const stops = NodeFS.readFileSync(desktopTrace, "utf8")
    .split("\n")
    .filter((line) => line.includes('"desktop.backendInstance.closeScope"'))
    .map((line) => (JSON.parse(line) as { readonly durationMs: number }).durationMs);
  return stops.at(-1) ?? null;
}

/**
 * Counts what the packaged server adds to its compile cache during one launch. Prepared entries are
 * links into the app, so a regular file is one the server had to write itself.
 */
export function watchServerQuitCache(resourcesInput: string, cacheRoot: string) {
  const resources = NodeFS.realpathSync(resourcesInput);
  const prepared = NodeFS.existsSync(
    NodePath.join(resources, "server-compile-cache/manifest.json"),
  );
  const directory = preparedCacheDirectory(resources, cacheRoot);
  const firstLaunch = !NodeFS.existsSync(directory);
  const before = new Set(
    cacheFiles(directory)
      .filter((file) => file.regular)
      .map((file) => file.path),
  );
  let beforeQuit: number | undefined;
  const added = () =>
    cacheFiles(directory).filter((file) => file.regular && !before.has(file.path));

  return {
    quitting: () => {
      beforeQuit = added().length;
    },
    report: (desktopTrace: string, exit: { readonly code: number | null; readonly ms: number }) => {
      const files = cacheFiles(directory);
      const links = files.filter((file) => file.link);
      const written = added();
      const entries = written.filter((file) => /^[0-9a-f]{8}$/.test(NodePath.basename(file.path)));
      const active = NodePath.dirname((links[0] ?? entries[0])?.path ?? directory);
      const modules = packagedModules(NodePath.join(resources, "app.asar"), active);
      const names = entries.map(
        (file) => modules.get(NodePath.basename(file.path)) ?? NodePath.basename(file.path),
      );
      const stopMs = backendStopMs(desktopTrace);
      return {
        prepared,
        firstLaunch,
        // Without all of these a low count could mean that the write never ran or was cut short.
        confirmed:
          prepared &&
          links.length > 0 &&
          beforeQuit !== undefined &&
          exit.code === 0 &&
          stopMs !== null &&
          stopMs < BACKEND_STOP_GRACE_MS,
        preparedEntries: links.length,
        writtenBeforeQuit: beforeQuit ?? null,
        written: entries.length,
        writtenBytes: entries.reduce((sum, file) => sum + NodeFS.statSync(file.path).size, 0),
        serverModules: names.filter((name) => name.startsWith("apps/server/dist/")).length,
        packageModules: names.filter((name) => name.startsWith("node_modules/")).length,
        unfinishedFiles: written.length - entries.length,
        appQuitMs: Math.round(exit.ms),
        backendStopMs: stopMs === null ? null : Math.round(stopMs),
        modules: names.sort(),
      };
    },
  };
}
