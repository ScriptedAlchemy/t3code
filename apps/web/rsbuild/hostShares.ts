import { rspack, type RsbuildPlugin } from "@rsbuild/core";
import { featureEffectModules } from "@t3tools/plugin-api/feature-sharing";
import * as EffectModules from "effect";

// Rspack only provides requests in the host graph. Include Effect subpaths
// used solely by remotes and keep the other shares lazy.
export function pluginProvideHostShares(root: string, keys: ReadonlyArray<string>): RsbuildPlugin {
  const path = `${root}/rsbuild/.host-shares.virtual.js`;
  const eager = Object.keys(featureEffectModules(EffectModules))
    .map((key) => `import ${JSON.stringify(key)};`)
    .join("\n");
  const source = `${eager}\nexport const hostShares = [\n${keys
    .filter((key) => key !== "effect" && key !== "effect/")
    .map((key) => `  () => import(${JSON.stringify(key)}),`)
    .join("\n")}\n];\n`;
  return {
    name: "t3code:provide-host-shares",
    setup(api) {
      api.modifyRsbuildConfig((config, { mergeRsbuildConfig }) =>
        mergeRsbuildConfig(config, {
          source: { preEntry: [path] },
          tools: {
            rspack: { plugins: [new rspack.experiments.VirtualModulesPlugin({ [path]: source })] },
          },
        }),
      );
    },
  };
}
