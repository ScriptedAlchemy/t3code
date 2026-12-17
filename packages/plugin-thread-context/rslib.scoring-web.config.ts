import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";
import { featureClientShareKeys } from "@t3tools/plugin-api/feature-sharing";

import { threadContextProducerShares } from "./federation.shared.config.ts";

export default defineConfig({
  source: { entry: {} },
  tools: { swc: { jsc: { transform: { react: { runtime: "automatic" } } } } },
  lib: [
    {
      format: "mf",
      dts: false,
      output: {
        target: "web",
        assetPrefix: "auto",
        distPath: { root: "./dist/federation/scoring-web" },
        autoExternal: false,
      },
    },
  ],
  plugins: [
    pluginModuleFederation({
      name: "t3_result_scoring_fixture_web",
      filename: "remoteEntry.js",
      exposes: { "./scoring": "./src/scoringClient.tsx" },
      dts: false,
      shared: threadContextProducerShares(featureClientShareKeys),
    }),
  ],
});
