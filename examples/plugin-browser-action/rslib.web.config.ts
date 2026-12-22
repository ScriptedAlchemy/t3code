import * as NodeURL from "node:url";
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig } from "@rslib/core";
import { uiClientShareKeys, uiShareConfig } from "@t3tools/plugin-api/ui-sharing";

const shared = Object.fromEntries(
  uiClientShareKeys.flatMap((key) => {
    const config = { ...uiShareConfig(key), shareKey: key, import: false as const };
    return [
      [key, config],
      [NodeURL.fileURLToPath(import.meta.resolve(key)), config],
    ];
  }),
);

export default defineConfig({
  source: { entry: {} },
  tools: { swc: { jsc: { transform: { react: { runtime: "automatic" } } } } },
  lib: [
    {
      format: "mf",
      dts: false,
      output: {
        target: "web",
        assetPrefix: "auto",
        distPath: { root: "./dist/federation/web" },
        autoExternal: false,
      },
    },
  ],
  plugins: [
    pluginModuleFederation({
      name: "t3_browser_action_web",
      filename: "remoteEntry.js",
      exposes: { "./ui": "./src/client.tsx" },
      dts: false,
      shared,
    }),
  ],
});
