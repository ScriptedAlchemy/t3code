import * as NodeURL from "node:url";
import { defineConfig } from "@rslib/core";
import { rspack, type Compiler } from "@rspack/core";
import { isExternalCliDependency } from "../../scripts/lib/cli-external-packages.ts";
import { serverDefines, buildVersion, serverManifestPath } from "./scripts/bundleConfig.ts";

export default defineConfig({
  source: {
    entry: {
      bin: "./src/bin.ts",
      "claude-history-worker": "./src/claude-history-worker.ts",
      server: "./src/server.ts",
    },
    define: serverDefines,
  },
  lib: [{ format: "esm", syntax: "es2023", dts: false }],
  resolve: { alias: { "jsonc-parser$": "jsonc-parser/lib/esm/main.js" } },
  output: {
    target: "node",
    autoExternal: false,
    sourceMap: { js: "source-map" },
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
        request && isExternalCliDependency(request) ? callback(null, request) : callback(),
    ],
  },
  tools: {
    swc: { jsc: { transform: { verbatimModuleSyntax: true } } },
    // Node must resolve worker entry points relative to the installed CLI.
    bundlerChain(chain) {
      chain.module.rules.delete("rslib:new-url");
    },
    rspack: {
      // Keep shared plugin namespaces with their re-exports. Rspack otherwise
      // emits namespace getters that reference bindings in other chunks without importing them.
      optimization: {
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
        asyncChunks: true,
      },
      module: {
        parser: {
          javascript: { importMeta: false, url: false },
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
