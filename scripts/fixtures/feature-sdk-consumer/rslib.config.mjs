import * as NodeURL from "node:url";

import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";
import { featureShareConfig } from "@t3tools/plugin-api/feature-sharing";

const shares = Object.fromEntries(
  ["effect/Effect", "@t3tools/plugin-api/feature"].flatMap((key) => {
    const config = { ...featureShareConfig(key), shareKey: key, import: false };
    return [
      [key, config],
      [NodeURL.fileURLToPath(import.meta.resolve(key)), config],
    ];
  }),
);

export default defineConfig({
  source: { entry: {} },
  lib: [
    {
      format: "mf",
      dts: false,
      output: {
        target: "node",
        distPath: { root: "./dist" },
        autoExternal: false,
        minify: true,
      },
      tools: {
        rspack: {
          externalsType: "commonjs",
          optimization: { moduleIds: "natural", chunkIds: "natural" },
        },
      },
    },
  ],
  plugins: [
    pluginModuleFederation(
      {
        name: "feature_sdk_consumer",
        filename: "remoteEntry.js",
        exposes: { "./feature": "./src/feature.ts" },
        dts: false,
        shared: shares,
      },
      { target: "node" },
    ),
  ],
});
