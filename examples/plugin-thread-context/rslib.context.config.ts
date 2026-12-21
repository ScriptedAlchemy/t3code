import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";
import { featureNodeShareKeys } from "@t3tools/plugin-api/feature-sharing";

import { threadContextProducerShares } from "./federation.shared.config.ts";

export const contextConfig = (name: "notes" | "policy", entry: string) =>
  defineConfig({
    source: { entry: {} },
    lib: [
      {
        format: "mf",
        dts: false,
        output: {
          target: "node",
          assetPrefix: "auto",
          distPath: { root: `./dist/federation/context-${name}-node` },
          autoExternal: false,
        },
        tools: { rspack: { externalsType: "commonjs" } },
      },
    ],
    plugins: [
      pluginModuleFederation(
        {
          name: `t3_context_${name}_fixture_node`,
          filename: "remoteEntry.js",
          exposes: { "./feature": entry },
          dts: false,
          shared: threadContextProducerShares(featureNodeShareKeys),
        },
        { target: "node" },
      ),
    ],
  });
