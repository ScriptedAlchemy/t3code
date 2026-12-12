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
        target: "node",
        assetPrefix: "auto",
        distPath: { root: "./dist/federation/preparation/node" },
        autoExternal: false,
      },
      tools: { rspack: { externalsType: "commonjs" } },
    },
  ],
  plugins: [
    pluginModuleFederation(
      {
        name: "t3_fixture_preparation_node",
        filename: "remoteEntry.js",
        exposes: { "./preparation": "./src/preparationServer.ts" },
        dts: false,
        shared: fixtureProducerShares([
          "@t3tools/contracts",
          "@t3tools/provider-core/server/ProviderHost",
          "effect/Effect",
        ]),
      },
      { target: "node" },
    ),
  ],
});
