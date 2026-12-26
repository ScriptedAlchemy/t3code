import * as NodeURL from "node:url";

import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";
import { shareContractSubpaths } from "@t3tools/plugin-api/contracts-sharing";
import {
  type secretProviderNodeShareKeys,
  secretProviderShareConfig,
} from "@t3tools/plugin-api/secret-provider-sharing";

const shared = shareContractSubpaths(
  Object.fromEntries(
    (
      [
        "@t3tools/contracts",
        "@t3tools/plugin-api/secret-provider-release",
        "@t3tools/provider-core/server/snapshotProbe",
        "@t3tools/secret-provider-core/server/driver",
        "@t3tools/secret-provider-core/shared/definition",
        "@t3tools/shared/shell",
        "effect/Duration",
        "effect/Effect",
        "effect/FileSystem",
        "effect/Option",
        "effect/Schema",
        "effect/Stream",
        "effect/crypto/SecureRandom",
        "effect/process/ChildProcess",
      ] satisfies ReadonlyArray<(typeof secretProviderNodeShareKeys)[number]>
    ).flatMap((key) => {
      const config = { ...secretProviderShareConfig(key), shareKey: key, import: false as const };
      return [
        [key, config],
        [NodeURL.fileURLToPath(import.meta.resolve(key)), config],
      ];
    }),
  ),
  (request) => NodeURL.fileURLToPath(import.meta.resolve(request)),
);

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
        name: "t3_one_password_node",
        filename: "remoteEntry.js",
        exposes: { "./secret-provider": "./src/server.ts" },
        dts: false,
        shared,
      },
      { target: "node" },
    ),
  ],
});
