// oxlint-disable effecttsgo/node-builtin-import -- lays out a packaged app, its cache folder and its traces on disk
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { createPackage } from "@electron/asar";
import { expect, it } from "@rstest/core";

import { cacheKey, preparedCacheDirectory } from "./server-compile-cache.ts";
import { watchServerQuitCache } from "./server-quit-cache-report.ts";

const LINKED = "apps/server/dist/bin.mjs";
const EARLY = "apps/server/dist/early.mjs";
const LATE = "apps/server/dist/late.mjs";
const PACKAGE = "node_modules/undici/index.js";

interface Launch {
  readonly usedBefore?: boolean;
  readonly seeded?: boolean;
  readonly serverCache?: string;
  readonly smokePassed?: boolean;
  readonly askedToQuit?: boolean;
  readonly exitCode?: number | null;
  readonly backendExits?: ReadonlyArray<number | "killed">;
  readonly atQuit?: ReadonlyArray<string>;
}

async function launchReport(launch: Launch = {}) {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-quit-cache-")),
  );
  try {
    const source = NodePath.join(root, "source");
    for (const module of [LINKED, EARLY, LATE, PACKAGE]) {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(source, module)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(source, module), "");
    }
    const resources = NodePath.join(root, "resources");
    NodeFS.mkdirSync(resources);
    const archive = NodePath.join(resources, "app.asar");
    await createPackage(source, archive);
    const prepared = NodePath.join(root, "prepared-entry");
    NodeFS.writeFileSync(prepared, "prepared");

    const cacheRoot = NodePath.join(root, "cache");
    const active = NodePath.join(preparedCacheDirectory(resources, cacheRoot), "engine");
    const key = (module: string) => cacheKey(active, NodePath.join(archive, module));
    const write = (name: string) => NodeFS.writeFileSync(NodePath.join(active, name), "12345");
    if (launch.usedBefore) NodeFS.mkdirSync(active, { recursive: true });

    const watch = watchServerQuitCache(resources, cacheRoot);
    NodeFS.mkdirSync(active, { recursive: true });
    if (launch.seeded !== false) {
      NodeFS.symlinkSync(prepared, NodePath.join(active, key(LINKED)));
      write(key(EARLY));
    }
    const askedToQuit = launch.askedToQuit !== false;
    if (askedToQuit) watch.quitting();
    for (const name of launch.atQuit ?? []) write(name.includes("/") ? key(name) : name);

    const logs = NodePath.join(root, "logs");
    NodeFS.mkdirSync(logs);
    const span = (name: string, attributes: object, tag = "Success") =>
      `${JSON.stringify({ name, durationMs: 12.4, attributes, exit: { _tag: tag } })}\n`;
    NodeFS.writeFileSync(
      NodePath.join(logs, "server.trace.ndjson"),
      span("server.startup", { "server.compile_cache": launch.serverCache ?? "prepared" }),
    );
    NodeFS.writeFileSync(
      NodePath.join(logs, "desktop.trace.ndjson"),
      [
        ...(launch.backendExits ?? [130]).map((code) =>
          code === "killed"
            ? span("desktop.backendProcess.awaitExit", {}, "Failure")
            : span("desktop.backendProcess.awaitExit", { "process.exit.code": code }),
        ),
        span("desktop.backendInstance.closeScope", {}),
      ].join(""),
    );
    return watch.report({
      logs,
      smokePassed: launch.smokePassed ?? true,
      quitMs: askedToQuit ? 20 : null,
      exitCode: launch.exitCode === undefined ? 0 : launch.exitCode,
    });
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

it("counts writes before and during the first quit separately from entries it cannot name", async () => {
  expect(await launchReport({ atQuit: [LATE, PACKAGE, "deadbeef"] })).toMatchObject({
    confirmed: true,
    unconfirmed: [],
    preparedEntries: 1,
    unfinishedFiles: 0,
    backendStopMs: 12,
    beforeQuit: { entries: 1, bytes: 5, unnamedEntries: 0, modules: [EARLY] },
    atQuit: {
      entries: 3,
      bytes: 15,
      serverModules: 1,
      packageModules: 1,
      unnamedEntries: 1,
      modules: [LATE, PACKAGE],
    },
  });
});

it.each<Launch & { readonly reason: string }>([
  { reason: "the launch check failed", smokePassed: false },
  { reason: "this app had already used its cache", usedBefore: true },
  { reason: "the server did not report using the prepared cache", serverCache: "off" },
  { reason: "the cache folder has no entries", seeded: false },
  { reason: "the app was not asked to quit", askedToQuit: false },
  { reason: "the app did not exit cleanly", exitCode: null },
  { reason: "the server did not run once and exit cleanly", backendExits: ["killed"] },
  { reason: "the server did not run once and exit cleanly", backendExits: [1] },
  { reason: "the server did not run once and exit cleanly", backendExits: [130, 130] },
  { reason: "cache writes were left unfinished", atQuit: ["deadbeef.a1B2c3"] },
])("does not confirm a first quit when $reason", async ({ reason, ...launch }) => {
  expect(await launchReport(launch)).toMatchObject({ confirmed: false, unconfirmed: [reason] });
});
