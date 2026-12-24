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
        distPath: { root: "./dist/project-reads" },
        autoExternal: false,
      },
      tools: { rspack: { externalsType: "commonjs" } },
    },
  ],
  plugins: [
    pluginModuleFederation(
      {
        name: "t3_project_reads_fixture_node",
        filename: "remoteEntry.js",
        exposes: {
          "./feature": "./src/projectReadsServer.ts",
          "./project-worker": "./src/projectWorkerServer.ts",
        },
        dts: false,
        shared: threadContextProducerShares(featureNodeShareKeys),
      },
      { target: "node" },
    ),
  ],
});
