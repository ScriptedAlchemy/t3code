import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";
import { featureClientShareKeys, featureNodeShareKeys } from "@t3tools/plugin-api/feature-sharing";

import { threadContextProducerShares } from "./federation.shared.config.ts";

export default defineConfig({
  source: { entry: {} },
  lib: [
    {
      id: "transaction-node",
      format: "mf",
      dts: false,
      output: {
        target: "node",
        assetPrefix: "auto",
        distPath: { root: "./dist/transaction/node" },
        autoExternal: false,
      },
      tools: { rspack: { externalsType: "commonjs" } },
      plugins: [
        pluginModuleFederation(
          {
            name: "t3_transaction_fixture_node",
            filename: "remoteEntry.js",
            exposes: { "./transaction": "./src/transactionServer.ts" },
            dts: false,
            shared: threadContextProducerShares(featureNodeShareKeys),
          },
          { target: "node", environment: "transaction-node" },
        ),
      ],
    },
    {
      id: "transaction-web",
      format: "mf",
      dts: false,
      output: {
        target: "web",
        assetPrefix: "auto",
        distPath: { root: "./dist/transaction/web" },
        autoExternal: false,
      },
      tools: { swc: { jsc: { transform: { react: { runtime: "automatic" } } } } },
      plugins: [
        pluginModuleFederation(
          {
            name: "t3_transaction_fixture_web",
            filename: "remoteEntry.js",
            exposes: { "./transaction": "./src/transactionClient.tsx" },
            dts: false,
            shared: threadContextProducerShares(featureClientShareKeys),
          },
          { environment: "transaction-web" },
        ),
      ],
    },
  ],
});
