import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";
import { featureNodeShareKeys } from "@t3tools/plugin-api/feature-sharing";

import { threadContextProducerShares } from "./federation.shared.config.ts";

export default defineConfig({
  source: { entry: {} },
  lib: [
    {
      format: "mf",
      dts: false,
      output: {
        target: "node",
        assetPrefix: "auto",
        distPath: { root: "./dist/federation/thread-routing-node" },
        autoExternal: false,
      },
      tools: { rspack: { externalsType: "commonjs" } },
    },
  ],
  plugins: [
    pluginModuleFederation(
      {
        name: "t3_thread_routing_node",
        filename: "remoteEntry.js",
        exposes: {
          "./review": "./src/threadRoutingServer.ts",
          "./review-v2": "./src/threadRoutingServerV2.ts",
        },
        dts: false,
        shared: threadContextProducerShares(featureNodeShareKeys),
      },
      { target: "node" },
    ),
  ],
});
