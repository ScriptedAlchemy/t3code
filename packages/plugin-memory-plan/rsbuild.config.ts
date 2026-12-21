import { defineConfig, rspack } from "@rsbuild/core";

export default defineConfig({
  output: { module: false, target: "node", distPath: { root: "dist/federation" } },
  tools: {
    rspack(config) {
      config.entry = {};
      config.output = { ...config.output, chunkFilename: "[id].[contenthash].cjs" };
      config.plugins = [
        ...(config.plugins ?? []),
        new rspack.container.ModuleFederationPluginV1({
          name: "memory_plan",
          filename: "remoteEntry.cjs",
          library: { type: "commonjs-module" },
          exposes: { "./t3/project-memory-plan/v1": "./src/recall.ts" },
        }),
      ];
    },
  },
});
