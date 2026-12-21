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
        distPath: { root: "./dist/federation/thread-policy-web" },
        autoExternal: false,
      },
    },
  ],
  plugins: [
    pluginModuleFederation({
      name: "t3_thread_policy_controls_web",
      filename: "remoteEntry.js",
      exposes: { "./controls": "./src/threadPolicyControls.tsx" },
      dts: false,
      shared: threadContextProducerShares(featureClientShareKeys),
    }),
  ],
});
