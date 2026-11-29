import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";

import { grokProducerShares } from "./federation.shared.config.ts";
import { grokClientShareKeys } from "./src/federation/sharedKeys.ts";

export default defineConfig({
  source: { entry: {} },
  lib: [
    {
      format: "mf",
      dts: false,
      output: {
        target: "web",
        assetPrefix: "auto",
        distPath: { root: "./dist/federation/web" },
        autoExternal: false,
      },
    },
  ],
  plugins: [
    pluginModuleFederation({
      name: "t3_grok_web",
      filename: "remoteEntry.js",
      exposes: { "./provider": "./src/client.ts" },
      dts: false,
      shared: grokProducerShares(grokClientShareKeys),
    }),
  ],
});
