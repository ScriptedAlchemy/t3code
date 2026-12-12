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
        distPath: { root: "./dist/federation/web-service-consumer" },
        autoExternal: false,
      },
    },
  ],
  plugins: [
    pluginModuleFederation({
      name: "t3_web_service_consumer_fixture",
      filename: "remoteEntry.js",
      exposes: {
        "./web-service-consumer": "./src/webServiceConsumer.tsx",
        "./web-service-views": "./src/webServiceViews.tsx",
      },
      dts: false,
      shared: threadContextProducerShares(featureClientShareKeys),
    }),
  ],
});
