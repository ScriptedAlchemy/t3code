import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";

import { lastPassProducerShares } from "./federation.shared.config.ts";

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
        name: "t3_lastpass_node",
        filename: "remoteEntry.js",
        exposes: { "./secret-provider": "./src/server.ts" },
        dts: false,
        shared: lastPassProducerShares([
          "@t3tools/contracts",
          "@t3tools/secret-provider-core/server/driver",
          "@t3tools/secret-provider-core/shared/definition",
          "effect/Effect",
          "effect/Schema",
          "effect/Option",
          "effect/FileSystem",
          "effect/Stream",
          "effect/process/ChildProcess",
          "effect/process/ChildProcessSpawner",
        ]),
      },
      { target: "node" },
    ),
  ],
});
