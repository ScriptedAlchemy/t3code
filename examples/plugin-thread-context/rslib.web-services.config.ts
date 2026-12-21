import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";
import { featureClientShareKeys } from "@t3tools/plugin-api/feature-sharing";

import { threadContextProducerShares } from "./federation.shared.config.ts";

export default defineConfig({
  source: { entry: {} },
  lib: (["provider", "consumer"] as const).map((role) => ({
    id: role,
    format: "mf",
    dts: false,
    output: {
      target: "web",
      assetPrefix: "auto",
      distPath: { root: `./dist/web-services/federation/web-service-${role}` },
      autoExternal: false,
    },
    tools: { swc: { jsc: { transform: { react: { runtime: "automatic" } } } } },
    plugins: [
      pluginModuleFederation(
        {
          name: `t3_service_${role}_fixture_web`,
          filename: "remoteEntry.js",
          exposes: {
            "./ui":
              role === "provider" ? "./src/webServiceProvider.ts" : "./src/webServiceConsumer.tsx",
          },
          dts: false,
          shared: threadContextProducerShares(featureClientShareKeys),
        },
        { environment: role },
      ),
    ],
  })),
});
