// oxlint-disable effecttsgo/node-builtin-import -- Desktop build configuration runs before the app starts.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import type { DesktopBridge } from "@t3tools/contracts/ipc";
import { defineConfig } from "@rslib/core";
import type { Compiler } from "@rspack/core";

import { isDesktopRuntimeExternalDependency } from "../../scripts/lib/desktop-external-packages.ts";
import { loadRepoEnv } from "../../scripts/lib/public-config.ts";

const repoEnv = loadRepoEnv();

// Install only bundle externals; the server bundle already carries its dependency tree.
const isMainProcessExternal = (id: string) =>
  // dbus-next optionally loads x11 only for its X11 session address fallback.
  id === "x11" ||
  id === "bufferutil" ||
  id === "utf-8-validate" ||
  id === "electron" ||
  id.startsWith("electron/") ||
  isDesktopRuntimeExternalDependency(id);
const clerkPublishableKey = repoEnv.T3CODE_CLERK_PUBLISHABLE_KEY?.trim();
const clerkJwtTemplate = repoEnv.T3CODE_CLERK_JWT_TEMPLATE?.trim();
const relayUrl = repoEnv.T3CODE_RELAY_URL?.trim();
const connectConfig: DesktopBridge["connectConfig"] =
  clerkPublishableKey && clerkJwtTemplate && relayUrl
    ? { clerkPublishableKey, clerkJwtTemplate, relayUrl }
    : null;
const publicConfigDefine = {
  __T3CODE_BUILD_CLERK_PUBLISHABLE_KEY__: JSON.stringify(clerkPublishableKey ?? ""),
  __T3CODE_BUILD_CONNECT_CONFIG__: JSON.stringify(connectConfig),
};

const entries = [
  "main",
  "app/DesktopWaylandOutputWorker",
  "backend/DesktopBackendRecoveryWorker",
  "electron/WindowsForegroundFocusWorker",
  "snapShot/GlobalShiftShortcutWorker",
  "snapShot/RegionSnapShotWorker",
  "snapShot/SnapShotAccessibilityWorker",
  "boot",
  "compileCache",
  "serverCompileCache",
];
const preloads = [
  "preload",
  "preview-pick-preload",
  "preview-pip-preload",
  "mac-permission-preload",
];

const entry = (names: string[]) =>
  Object.fromEntries(names.map((name) => [name, `./src/${name}.ts`]));

export default defineConfig({
  source: {
    define: publicConfigDefine,
  },
  lib: [
    {
      id: "desktop",
      format: "cjs",
      syntax: "es2023",
      dts: false,
      source: { entry: entry(entries) },
    },
    // Electron's sandbox does not provide CommonJS exports or a shared chunk loader.
    {
      id: "preloads",
      format: "iife",
      syntax: "es2023",
      dts: false,
      source: { entry: entry(preloads) },
    },
  ],
  output: {
    target: "node",
    autoExternal: false,
    distPath: { root: "dist-electron" },
    sourceMap: { js: "source-map" },
    externals: [
      ({ request }, callback) =>
        request &&
        (isMainProcessExternal(request) ||
          request === "./main.cjs" ||
          request === "./compileCache.cjs")
          ? callback(null, "commonjs " + request)
          : callback(),
    ],
  },
  tools: {
    swc: { jsc: { transform: { verbatimModuleSyntax: true } } },
    bundlerChain(chain) {
      chain.module.rules.delete("rslib:new-url");
    },
    rspack: {
      // Sandboxed preloads and workers cannot load chunks from another entry.
      optimization: { splitChunks: false, runtimeChunk: false },
      output: { filename: "[name].cjs", asyncChunks: false },
      module: {
        parser: { javascript: { dynamicImportMode: "eager", url: false } },
        rules: [
          { resourceQuery: /^\?raw$/, type: "asset/source" },
          {
            test: /[\\/]src[\\/]preview[\\/]PageWorld\.ts$/,
            loader: NodeURL.fileURLToPath(
              new URL("./scripts/page-world-loader.cjs", import.meta.url),
            ),
          },
          { test: /[\\/]packages[\\/]contracts[\\/]src[\\/][^\\/]+\.ts$/, sideEffects: false },
          {
            test: /[\\/]packages[\\/]client-runtime[\\/]src[\\/][^\\/]+[\\/]index\.ts$/,
            sideEffects: false,
          },
        ],
      },
      plugins:
        process.env.T3CODE_DESKTOP_DEV === "1"
          ? [
              {
                apply(compiler: Compiler): void {
                  // The supervisor handles subsequent rebuilds and watches its direct parent.
                  if (compiler.name !== "desktop") return;
                  let launched = false;
                  compiler.hooks.done.tap("t3code:electron", (stats) => {
                    if (launched || stats.hasErrors()) return;
                    launched = true;
                    NodeChildProcess.spawn(process.execPath, ["scripts/dev-electron.mjs"], {
                      stdio: "inherit",
                    });
                  });
                },
              },
            ]
          : [],
    },
  },
});
