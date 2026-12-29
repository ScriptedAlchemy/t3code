// oxlint-disable-next-line effecttsgo/node-builtin-import -- tsdown needs the asset path when it reads this config.
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { defineConfig } from "tsdown";

import rootPackageJson from "../../package.json" with { type: "json" };
import packageJson from "./package.json" with { type: "json" };
import { resolveCliExecutableTarget } from "./scripts/cliExecutableTarget.ts";

import { cliAssets } from "../../scripts/lib/cli-assets.ts";
import {
  isExternalCliDependency,
  shouldBundleCliDependency,
} from "../../scripts/lib/cli-external-packages.ts";

// "bundle" emits the embedded CLI. "1" builds dist-exe/t3 from the bootstrap.
import { serverDefines, buildVersion, serverManifestPath } from "./scripts/bundleConfig.ts";
const packMode = process.env.T3CODE_PACK_EXE;
const packBootstrap = packMode === "1";

const cliAssetDir = process.env.T3CODE_CLI_ASSET_DIR ?? "";
if ((!packBootstrap && packMode !== "bundle") || !cliAssetDir)
  throw new Error("Build the executable with build:exe.");
const bundledOfficeEngines = new Set<string>();
const packExecutableTarget = resolveCliExecutableTarget({
  enabled: true,
  target: process.env.T3CODE_PACK_EXE_TARGET,
  nodeVersion: rootPackageJson.engines.node,
  hostNodeVersion: process.versions.node,
  // The running Node is the one tsdown embeds for a native build.
  hostPlatform: Effect.runSync(HostProcess.Platform),
  hostArch: Effect.runSync(HostProcess.Architecture),
});

export default defineConfig({
  plugins: [
    {
      // Every server module reads its version from this manifest import.
      name: "t3code:build-version",
      load(id) {
        if (NodePath.resolve(id) !== serverManifestPath) return;
        return {
          code: JSON.stringify({ ...packageJson, version: buildVersion }),
          moduleType: "json",
        };
      },
    },
    {
      // T3 always launches the user's Copilot CLI. The SDK's in-process runtime is unused, and
      // it imports koffi, which a single executable cannot load.
      name: "t3code:copilot-in-process-runtime",
      load: {
        filter: { id: /copilot-sdk[\\/]dist[\\/]ffiRuntimeHost\.js$/ },
        handler: () => ({ code: "export const FfiRuntimeHost = undefined;", moduleType: "js" }),
      },
    },
    {
      // The web client beside the bundle already ships these engines.
      name: "t3code:office-engines",
      transform: {
        filter: { id: /@betteroffice/, code: /_bg\.wasm/ },
        handler: (source) => ({
          map: null,
          code: source.replaceAll(
            /new URL\("\.\/generated\/(?:edit\/)?((?:docx_edit|pptx_wasm|xlsx_wasm)_bg)\.wasm",import\.meta\.url\)/g,
            (_, engine: string) => {
              bundledOfficeEngines.add(engine);
              const assets = 'new URL("./client/assets/",import.meta.url)';
              return `new URL(process.getBuiltinModule("node:fs").readdirSync(${assets}).find((name)=>name.startsWith("${engine}-")),${assets})`;
            },
          ),
        }),
      },
      buildEnd() {
        if (!packBootstrap && bundledOfficeEngines.size !== 3)
          this.error("BetterOffice changed how it locates its engines.");
      },
    },
  ],
  // SEA embeds one entry; expose the workers as hidden subcommands.
  entry: packBootstrap ? ["src/bin.ts"] : ["src/binMain.ts"],
  outDir: packBootstrap ? "dist-exe" : cliAssetDir,
  sourcemap: false,
  // V8 keeps every loaded module's source resident.
  minify: true,
  clean: true,
  outputOptions: {
    // One non-ASCII character makes V8 store a chunk's whole source as UTF-16.
    charset: "ascii",
    keepNames: true,
    // The SEA main can only resolve built-ins; bin.ts serves the CLI's chunks from SEA assets.
    ...(packBootstrap ? { codeSplitting: false } : {}),
  },
  ...(packBootstrap
    ? {
        exe: {
          ...packExecutableTarget,
          outDir: "dist-exe",
          // Node SEA useCodeCache breaks import(), which the server needs.
          seaConfig: {
            useCodeCache: false,
            // The bootstrap loads the embedded CLI with require(esm).
            execArgv: ["--require-module"],
            assets: cliAssets(cliAssetDir),
          },
        },
      }
    : {}),
  // jsonc-parser's UMD main requires its own files at runtime, which the bundle cannot follow.
  alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" },
  deps: {
    // alwaysBundle=false has no opinion; neverBundle must retain transitive native acceleration.
    alwaysBundle: shouldBundleCliDependency,
    neverBundle: (id: string) =>
      (packBootstrap && id === "./binMain.ts") || isExternalCliDependency(id),
    onlyBundle: false,
  },
  banner: {
    js: "#!/usr/bin/env node\n",
  },
  define: serverDefines,
});
