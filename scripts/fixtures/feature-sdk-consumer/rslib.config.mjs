import * as NodeURL from "node:url";

import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";
import { featureShareConfig } from "@t3tools/plugin-api/feature-sharing";

export function consumerConfig(target) {
  const node = target === "node";
  const keys = node ? ["effect/Effect", "@t3tools/plugin-api/feature"] : ["react"];
  const shared = Object.fromEntries(
    keys.flatMap((key) => {
      const config = { ...featureShareConfig(key), shareKey: key, import: false };
      return [
        [key, config],
        [NodeURL.fileURLToPath(import.meta.resolve(key)), config],
      ];
    }),
  );
  return defineConfig({
    source: { entry: {} },
    lib: [
      {
        format: "mf",
        dts: false,
        output: {
          target,
          assetPrefix: "auto",
          distPath: { root: "./dist/" + target },
          autoExternal: false,
          minify: true,
        },
        tools: {
          rspack: {
            ...(node ? { externalsType: "commonjs" } : {}),
            optimization: { moduleIds: "natural", chunkIds: "natural" },
          },
        },
      },
    ],
    plugins: [
      pluginModuleFederation(
        {
          name: "feature_sdk_consumer_" + target,
          filename: "remoteEntry.js",
          exposes: node ? { "./feature": "./src/feature.ts" } : { "./ui": "./src/ui.mjs" },
          dts: false,
          shared,
        },
        node ? { target } : undefined,
      ),
    ],
  });
}
