import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";

import { grokProducerShares } from "./federation.shared.config.ts";
import { grokNodeShareKeys } from "./src/federation/sharedKeys.ts";

export default defineConfig({
  source: { entry: {} },
  lib: [
    {
      format: "mf",
      dts: false,
      output: {
        target: "node",
        assetPrefix: "auto",
        distPath: { root: "./dist/federation/node" },
        autoExternal: false,
      },
      // Rslib's MF format otherwise looks up Node built-ins as globals.
      tools: { rspack: { externalsType: "commonjs" } },
    },
  ],
  plugins: [
    pluginModuleFederation(
      {
        name: "t3_grok_node",
        filename: "remoteEntry.js",
        exposes: { "./provider": "./src/server.ts" },
        dts: false,
        shared: grokProducerShares(grokNodeShareKeys),
      },
      { target: "node" },
    ),
  ],
});
