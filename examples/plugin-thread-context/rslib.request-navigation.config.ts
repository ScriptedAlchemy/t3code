import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";
import { featureClientShareKeys, featureNodeShareKeys } from "@t3tools/plugin-api/feature-sharing";

import { threadContextProducerShares } from "./federation.shared.config.ts";

export default defineConfig({
  source: { entry: {} },
  lib: [
    {
      id: "request-navigation-node",
      format: "mf",
      dts: false,
      output: {
        target: "node",
        assetPrefix: "auto",
        distPath: { root: "./dist/request-navigation/node" },
        autoExternal: false,
      },
      tools: { rspack: { externalsType: "commonjs" } },
      plugins: [
        pluginModuleFederation(
          {
            name: "t3_request_navigation_fixture_node",
            filename: "remoteEntry.js",
            exposes: { "./feature": "./src/requestNavigationServer.ts" },
            dts: false,
            shared: threadContextProducerShares(featureNodeShareKeys),
          },
          { target: "node", environment: "request-navigation-node" },
        ),
      ],
    },
    {
      id: "request-navigation-web",
      format: "mf",
      dts: false,
      output: {
        target: "web",
        assetPrefix: "auto",
        distPath: { root: "./dist/request-navigation/web" },
        autoExternal: false,
      },
      tools: { swc: { jsc: { transform: { react: { runtime: "automatic" } } } } },
      plugins: [
        pluginModuleFederation(
          {
            name: "t3_request_navigation_fixture_web",
            filename: "remoteEntry.js",
            exposes: { "./ui": "./src/requestNavigationClient.tsx" },
            dts: false,
            shared: threadContextProducerShares(featureClientShareKeys),
          },
          { environment: "request-navigation-web" },
        ),
      ],
    },
  ],
});
