import * as NodeURL from "node:url";
import { defineConfig } from "@rslib/core";
import { rspack, type Compiler } from "@rspack/core";
import { isExternalCliDependency } from "../../scripts/lib/cli-external-packages.ts";
import { serverDefines, buildVersion, serverManifestPath } from "./scripts/bundleConfig.ts";

const cliBuildMode = process.env.T3CODE_CLI_BUILD?.trim();
const cliAssetDir = process.env.T3CODE_CLI_ASSET_DIR?.trim() ?? "";
const cliModules = cliBuildMode === "modules";
const cliBootstrap = cliBuildMode === "bootstrap";
const packExecutable = cliModules || cliBootstrap;
if (cliBuildMode !== undefined && !packExecutable) {
  throw new Error(`T3CODE_CLI_BUILD must be "modules" or "bootstrap", got "${cliBuildMode}".`);
}
if (cliModules && !cliAssetDir) {
  throw new Error("T3CODE_CLI_ASSET_DIR is required when T3CODE_CLI_BUILD=modules.");
}

const entry = cliModules
  ? { binMain: "./src/binMain.ts" }
  : cliBootstrap
    ? { bin: "./src/bin.ts" }
    : {
        bin: "./src/bin.ts",
        "claude-history-worker": "./src/claude-history-worker.ts",
        server: "./src/server.ts",
      };

export default defineConfig({
  source: {
    entry,
    define: serverDefines,
  },
  lib: [{ format: "esm", syntax: "es2023", dts: false }],
  resolve: { alias: { "jsonc-parser$": "jsonc-parser/lib/esm/main.js" } },
  output: {
    target: "node",
    autoExternal: false,
    ...(packExecutable
      ? {
          distPath: { root: cliModules ? cliAssetDir : "dist-exe" },
          cleanDistPath: true,
        }
      : {}),
    sourceMap: packExecutable ? false : { js: "source-map" },
    minify: {
      js: true,
      jsOptions: {
        minimizerOptions: {
          mangle: { keep_classnames: true, keep_fnames: true },
          format: { asciiOnly: true },
        },
      },
    },
    externals: [
      ({ request }, callback) =>
        request &&
        (isExternalCliDependency(request) || (cliBootstrap && request === "./binMain.ts"))
          ? callback(null, request)
          : callback(),
    ],
  },
  tools: {
    swc: { jsc: { transform: { verbatimModuleSyntax: true } } },
    // Node must resolve worker entry points relative to the installed CLI.
    bundlerChain(chain) {
      chain.module.rules.delete("rslib:new-url");
    },
    rspack: {
      optimization: cliBootstrap
        ? { splitChunks: false, runtimeChunk: false }
        : {
            // Keep shared plugin namespaces with their re-exports. Rspack otherwise
            // emits namespace getters that reference bindings in other chunks without importing them.
            splitChunks: {
              cacheGroups: {
                pluginShares: {
                  test: /[\\/](?:packages[\\/](?:contracts|plugin-api)[\\/]src|node_modules[\\/]effect)[\\/]/,
                  name: "plugin-shares",
                  chunks: "all",
                  enforce: true,
                },
              },
            },
          },
      output: {
        filename: "[name].mjs",
        chunkFilename: "[name]-[contenthash:8].mjs",
        asyncChunks: !cliBootstrap,
      },
      module: {
        parser: {
          javascript: {
            importMeta: false,
            url: false,
            ...(cliBootstrap ? { dynamicImportMode: "eager" } : {}),
          },
          "javascript/esm": { importMeta: false, url: false },
        },
        rules: [
          {
            test: (file) => file === serverManifestPath,
            type: "json",
            parser: {
              parse: (source: string) => ({ ...JSON.parse(source), version: buildVersion }),
            },
          },
          {
            test: /@betteroffice[\\/].*\.m?js$/,
            loader: NodeURL.fileURLToPath(new URL("./scripts/officeLoader.cjs", import.meta.url)),
          },
        ],
      },
      plugins: [
        new rspack.BannerPlugin({ banner: "#!/usr/bin/env node", raw: true, entryOnly: true }),
        new rspack.NormalModuleReplacementPlugin(
          /copilot-sdk[\\/]dist[\\/]ffiRuntimeHost\.js$/,
          NodeURL.fileURLToPath(new URL("./scripts/ffiRuntimeHost.mjs", import.meta.url)),
        ),
        {
          apply(compiler: Compiler) {
            compiler.hooks.compilation.tap("t3code:office-engines", (compilation) => {
              compilation.hooks.finishModules.tap("t3code:office-engines", (modules) => {
                if (cliBootstrap) return;
                const engines = new Set(
                  Array.from(modules, (module) => module.buildInfo?.officeEngine).filter(Boolean),
                );
                if (engines.size !== 3)
                  throw new Error("BetterOffice changed how it locates its engines.");
              });
            });
          },
        },
      ],
    },
  },
});
