import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";
import { featureClientShareKeys, featureNodeShareKeys } from "@t3tools/plugin-api/feature-sharing";

import { threadContextProducerShares } from "./federation.shared.config.ts";

export default defineConfig({
  source: { entry: {} },
  lib: [
    {
      id: "scoring-node",
      format: "mf",
      dts: false,
      output: {
        target: "node",
        assetPrefix: "auto",
        distPath: { root: "./dist/scoring/node" },
        autoExternal: false,
      },
      tools: { rspack: { externalsType: "commonjs" } },
      plugins: [
        pluginModuleFederation(
          {
            name: "t3_result_scoring_fixture_node",
            filename: "remoteEntry.js",
            exposes: { "./scoring": "./src/scoringServer.ts" },
            dts: false,
            shared: threadContextProducerShares(featureNodeShareKeys),
          },
          { target: "node", environment: "scoring-node" },
        ),
      ],
    },
    {
      id: "scoring-web",
      format: "mf",
      dts: false,
      output: {
        target: "web",
        assetPrefix: "auto",
        distPath: { root: "./dist/scoring/web" },
        autoExternal: false,
      },
      tools: { swc: { jsc: { transform: { react: { runtime: "automatic" } } } } },
      plugins: [
        pluginModuleFederation(
          {
            name: "t3_result_scoring_fixture_web",
            filename: "remoteEntry.js",
            exposes: { "./scoring-ui": "./src/scoringClient.tsx" },
            dts: false,
            shared: threadContextProducerShares(featureClientShareKeys),
          },
          { environment: "scoring-web" },
        ),
      ],
    },
  ],
});
