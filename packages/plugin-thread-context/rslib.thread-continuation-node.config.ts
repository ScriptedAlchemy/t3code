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
        distPath: { root: "./dist/federation/thread-continuation-node" },
        autoExternal: false,
      },
      tools: { rspack: { externalsType: "commonjs" } },
    },
  ],
  plugins: [
    pluginModuleFederation(
      {
        name: "t3_thread_continuation_fixture_node",
        filename: "remoteEntry.js",
        exposes: { "./thread-continuation": "./src/threadContinuationServer.ts" },
        dts: false,
        shared: threadContextProducerShares(featureNodeShareKeys),
      },
      { target: "node" },
    ),
  ],
});
