import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";
import { featureNodeShareKeys } from "@t3tools/plugin-api/feature-sharing";

import { threadContextProducerShares } from "./federation.shared.config.ts";

export default defineConfig({
  source: { entry: {} },
  lib: (["provider", "consumer"] as const).map((role) => ({
    id: role,
    format: "mf",
    dts: false,
    output: {
      target: "node",
      assetPrefix: "auto",
      distPath: { root: `./dist/node-services/${role}` },
      autoExternal: false,
    },
    tools: { rspack: { externalsType: "commonjs" } },
    plugins: [
      pluginModuleFederation(
        {
          name: `t3_service_${role}_fixture_node`,
          filename: "remoteEntry.js",
          exposes: {
            "./feature":
              role === "provider"
                ? "./src/serviceProviderServer.ts"
                : "./src/serviceConsumerServer.ts",
          },
          dts: false,
          shared: threadContextProducerShares(featureNodeShareKeys),
        },
        { target: "node", environment: role },
      ),
    ],
  })),
});
