import * as NodeURL from "node:url";
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { defineConfig, type LibConfig } from "@rslib/core";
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

const demo = (name: string): LibConfig => ({
  id: name,
  format: "mf",
  dts: false,
  output: {
    target: "web",
    assetPrefix: "auto",
    distPath: { root: `./dist/${name}` },
    autoExternal: false,
  },
  plugins: [
    pluginModuleFederation(
      {
        name: `t3_${name.replaceAll("-", "_")}_web`,
        filename: "remoteEntry.js",
        exposes: { "./ui": `./${name}/src/client.tsx` },
        dts: false,
        shared,
      },
      { environment: name },
    ),
  ],
});

export default defineConfig({
  source: { entry: {} },
  tools: { swc: { jsc: { transform: { react: { runtime: "automatic" } } } } },
  lib: [demo("composer-layout"), demo("draft-action")],
});
