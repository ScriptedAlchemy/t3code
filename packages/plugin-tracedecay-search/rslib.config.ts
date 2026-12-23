import * as NodeURL from "node:url";

import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";
import {
  featureClientShareKeys,
  featureNodeShareKeys,
  makeFeatureProducerShares,
} from "@t3tools/plugin-api/feature-sharing";
import * as EffectModules from "effect";

export default defineConfig(({ envMode }) => {
  const node = envMode === "node";
  const target = node ? "node" : "web";
  const keys = node ? featureNodeShareKeys : featureClientShareKeys;
  const shared = makeFeatureProducerShares(keys, EffectModules, (key) =>
    NodeURL.fileURLToPath(import.meta.resolve(key)),
  );
  return {
    source: { entry: {} },
    tools: { swc: { jsc: { transform: { react: { runtime: "automatic" } } } } },
    lib: [
      {
        format: "mf",
        dts: false,
        output: {
          target,
          assetPrefix: "auto",
          distPath: { root: `./dist/federation/${target}` },
          autoExternal: false,
          ...(node ? { copy: [{ from: "./t3-companion.json" }] } : {}),
        },
        ...(node ? { tools: { rspack: { externalsType: "commonjs" } } } : {}),
      },
    ],
    plugins: [
      pluginModuleFederation(
        {
          name: `t3_tracedecay_search_${target}`,
          filename: "remoteEntry.js",
          exposes: node ? { "./feature": "./src/server.ts" } : { "./ui": "./src/client.tsx" },
          dts: false,
          shared,
        },
        node ? { target: "node" } : {},
      ),
    ],
  };
});
