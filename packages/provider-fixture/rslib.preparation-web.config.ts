import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";

import { fixtureProducerShares } from "./federation.shared.config.ts";

export default defineConfig({
  source: { entry: {} },
  lib: [
    {
      format: "mf",
      dts: false,
      output: {
        target: "web",
        assetPrefix: "auto",
        distPath: { root: "./dist/federation/preparation/web" },
        autoExternal: false,
      },
    },
  ],
  plugins: [
    pluginModuleFederation({
      name: "t3_fixture_preparation_web",
      filename: "remoteEntry.js",
      exposes: { "./preparation": "./src/preparationClient.ts" },
      dts: false,
      shared: fixtureProducerShares(["@t3tools/contracts"]),
    }),
  ],
});
