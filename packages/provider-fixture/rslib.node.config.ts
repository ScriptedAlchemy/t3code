import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";

import { fixtureProducerShares } from "./federation.shared.config.ts";

export default defineConfig({
  source: { entry: {} },
  lib: [
    {
      format: "mf",
      dts: false,
      output: {
        target: "node",
        assetPrefix: "auto",
        distPath: { root: "./dist/federation/node" },
        autoExternal: false,
      },
      tools: { rspack: { externalsType: "commonjs" } },
    },
  ],
  plugins: [
    pluginModuleFederation(
      {
        name: "t3_fixture_node",
        filename: "remoteEntry.js",
        exposes: {
          "./provider": "./src/server.ts",
          "./provider-v2": "./src/server-v2.ts",
          "./usage-provider": "./src/usage.ts",
        },
        dts: false,
        shared: fixtureProducerShares([
          "@effect/platform-node/NodeServices",
          "@t3tools/contracts",
          "@t3tools/provider-core/server/ProviderHost",
          "@t3tools/provider-core/server/ProviderAdapter",
          "effect/DateTime",
          "effect/Effect",
          "effect/FileSystem",
          "effect/Path",
          "effect/Queue",
          "effect/Schema",
          "effect/Semaphore",
          "effect/Stream",
        ]),
      },
      { target: "node" },
    ),
  ],
});
