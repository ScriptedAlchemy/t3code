import * as NodeURL from "node:url";

import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";
import {
  featureNodeShareKeys,
  featureClientShareKeys,
  featureShareConfig,
} from "@t3tools/plugin-api/feature-sharing";

export const threadContextProducerShares = (keys: ReadonlyArray<string>) =>
  Object.fromEntries(
    keys.flatMap((key) => {
      const config = { ...featureShareConfig(key), shareKey: key, import: false as const };
      return [
        [key, config],
        [NodeURL.fileURLToPath(import.meta.resolve(key)), config],
      ];
    }),
  );

export function nodeRemote(directory: string, name: string, exposes: Record<string, string>) {
  return defineConfig({
    source: { entry: {} },
    lib: [
      {
        format: "mf",
        dts: false,
        output: {
          target: "node",
          assetPrefix: "auto",
          distPath: { root: `./dist/federation/${directory}` },
          autoExternal: false,
        },
        tools: { rspack: { externalsType: "commonjs" } },
      },
    ],
    plugins: [
      pluginModuleFederation(
        {
          name,
          filename: "remoteEntry.js",
          exposes,
          dts: false,
          shared: threadContextProducerShares(featureNodeShareKeys),
        },
        { target: "node" },
      ),
    ],
  });
}

export function webRemote(directory: string, name: string, exposes: Record<string, string>) {
  return defineConfig({
    source: { entry: {} },
    tools: { swc: { jsc: { transform: { react: { runtime: "automatic" } } } } },
    lib: [
      {
        format: "mf",
        dts: false,
        output: {
          target: "web",
          assetPrefix: "auto",
          distPath: { root: `./dist/federation/${directory}` },
          autoExternal: false,
        },
      },
    ],
    plugins: [
      pluginModuleFederation({
        name,
        filename: "remoteEntry.js",
        exposes,
        dts: false,
        shared: threadContextProducerShares(featureClientShareKeys),
      }),
    ],
  });
}
