import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";
import { featureNodeShareKeys } from "@t3tools/plugin-api/feature-sharing";

import { threadContextProducerShares } from "./federation.shared.config.ts";

const servers = {
  routing: "./src/policyCompositionRoutingServer.ts",
  continuation: "./src/policyCompositionContinuationServer.ts",
};

export default defineConfig({
  source: { entry: {} },
  lib: (["routing", "continuation"] as const).map((role) => ({
    id: role,
    format: "mf",
    dts: false,
    output: {
      target: "node",
      assetPrefix: "auto",
      distPath: { root: `./dist/policy-composition/${role}` },
      autoExternal: false,
    },
    tools: { rspack: { externalsType: "commonjs" } },
    plugins: [
      pluginModuleFederation(
        {
          name: `t3_composition_${role}_fixture_node`,
          filename: "remoteEntry.js",
          exposes: { "./feature": servers[role] },
          dts: false,
          shared: threadContextProducerShares(featureNodeShareKeys),
        },
        { target: "node", environment: role },
      ),
    ],
  })),
});
