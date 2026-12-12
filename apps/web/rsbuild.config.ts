import * as NodeURL from "node:url";

import { defineConfig, loadEnv, rspack } from "@rsbuild/core";
import { pluginModuleFederation } from "@module-federation/rsbuild-plugin";
import { pluginReact } from "@rsbuild/plugin-react";
import { pluginTailwindcss } from "@rsbuild/plugin-tailwindcss";
import { rspack as gtCompiler } from "@generaltranslation/compiler";
import { tanstackRouter } from "@tanstack/router-plugin/rspack";
import { featureClientShareKeys, featureShareConfig } from "@t3tools/plugin-api/feature-sharing";
import { providerClientShareKeys, providerShareConfig } from "@t3tools/plugin-api/sharing";
import {
  makeUiHostContextShares,
  uiClientShareKeys,
  uiHostContextShareKeys,
  uiShareConfig,
} from "@t3tools/plugin-api/ui-sharing";
import reactRouterPackageJson from "@tanstack/react-router/package.json" with { type: "json" };
import * as ReactRouter from "@tanstack/react-router";
import * as GtReact from "gt-react";
import webPackageJson from "./package.json" with { type: "json" };

import {
  pluginPdfjsGlobRealPath,
  pluginQueryImports,
  pluginWholeCjkFontsOnly,
} from "./rsbuild/assets";
import { devServerConfig } from "./rsbuild/devServer";
import { pluginHtml } from "./rsbuild/html";
import { pluginInstalledPluginArtifacts } from "./rsbuild/installedPlugins";
import { pluginProvideHostShares } from "./rsbuild/hostShares";
import { pluginThirdPartyLicenses } from "./rsbuild/licenses";
import { builtDev, publicEnvDefine } from "./rsbuild/publicEnv";
import { pluginReactCompiler } from "./rsbuild/reactCompiler";

const root = import.meta.dirname;

const flag = (name: string) => process.env[name]?.trim().toLowerCase();
const disabled = (value: string | undefined) => value === "0" || value === "false";

const sourcemapEnv = flag("T3CODE_WEB_SOURCEMAP");
const buildSourceMap = disabled(sourcemapEnv)
  ? false
  : ({ js: sourcemapEnv === "hidden" ? "hidden-source-map" : "source-map" } as const);

const providerShareConfigs = Object.fromEntries(
  providerClientShareKeys.map((key) => [key, providerShareConfig(key)]),
);
const uiShareConfigs = Object.fromEntries(
  uiClientShareKeys.map((key) => [key, uiShareConfig(key)]),
);
const gtReactVersion = webPackageJson.dependencies["gt-react"]!;
if (!/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(gtReactVersion))
  throw new Error(`gt-react must be pinned to an exact version, found '${gtReactVersion}'.`);
const uiHostContextShares = makeUiHostContextShares(
  {
    "@tanstack/react-router": ReactRouter,
    "gt-react": GtReact,
  },
  {
    reactRouter: reactRouterPackageJson.version,
    gtReact: gtReactVersion,
  },
);
const featureShareConfigs = Object.fromEntries(
  featureClientShareKeys.map((key) => [key, featureShareConfig(key)]),
);
const hostShared = Object.fromEntries(
  [
    ...new Set([
      ...providerClientShareKeys,
      ...uiClientShareKeys,
      ...uiHostContextShareKeys,
      ...featureClientShareKeys,
    ]),
  ].map((key) => {
    const providerConfig = providerShareConfigs[key as keyof typeof providerShareConfigs];
    const uiConfig = uiShareConfigs[key as keyof typeof uiShareConfigs];
    const uiContextShare = uiHostContextShares[key as keyof typeof uiHostContextShares];
    const featureConfig = featureShareConfigs[key as keyof typeof featureShareConfigs];
    const uiContextConfig = uiContextShare?.shareConfig;
    const configs = [providerConfig, uiConfig, uiContextConfig, featureConfig].filter(
      (config): config is NonNullable<typeof config> => config !== undefined,
    );
    if (configs.some((config) => JSON.stringify(config) !== JSON.stringify(configs[0]))) {
      throw new Error(`Federation share config mismatch for ${key}`);
    }
    const config = providerConfig ?? uiConfig ?? uiContextConfig ?? featureConfig!;
    return [
      key,
      {
        ...config,
        version: uiContextShare?.version ?? (config.requiredVersion || "0.0.0"),
      },
    ];
  }),
);

export default defineConfig(({ command }) => {
  const isBuild = command === "build";
  return {
    root,
    plugins: [
      pluginProvideHostShares(root, Object.keys(hostShared)),
      pluginInstalledPluginArtifacts(),
      pluginHtml(),
      pluginQueryImports(),
      pluginWholeCjkFontsOnly(),
      pluginPdfjsGlobRealPath(root),
      pluginReact(),
      pluginReactCompiler(),
      pluginTailwindcss(),
      pluginModuleFederation({
        name: "t3_web_host",
        dts: false,
        manifest: false,
        shareStrategy: "loaded-first",
        experiments: { asyncStartup: true },
        shared: hostShared,
      }),
      ...(builtDev ? [] : [pluginThirdPartyLicenses()]),
    ],
    source: {
      entry: {
        index: "./src/bootstrap.ts",
        "epub-preview": "./src/epubPreviewMain.tsx",
      },
      define: {
        // Vite exposed every VITE_ variable; the app reads a few the map below does not name.
        ...Object.fromEntries(
          Object.entries(loadEnv({ cwd: root, prefixes: ["VITE_"] }).rawPublicVars).map(
            ([key, value]) => [`import.meta.env.${key}`, JSON.stringify(value)],
          ),
        ),
        ...publicEnvDefine(isBuild),
      },
    },
    resolve: {
      dedupe: ["react", "react-dom"],
      // Bootstrap writes these registries before Settings and the connection layer read them.
      alias: {
        "@t3tools/client-runtime/provider-clients$": NodeURL.fileURLToPath(
          import.meta.resolve("@t3tools/client-runtime/provider-clients"),
        ),
        "@t3tools/client-runtime/provider-plugins$": NodeURL.fileURLToPath(
          import.meta.resolve("@t3tools/client-runtime/provider-plugins"),
        ),
      },
    },
    html: {
      template: ({ entryName }) => `./${entryName}.html`,
    },
    output: {
      // apps/server marks `assets/<name>-<hash>.<ext>` files immutable, so every emitted file
      // keeps that layout.
      distPath: {
        js: "assets",
        jsAsync: "assets",
        css: "assets",
        cssAsync: "assets",
        svg: "assets",
        font: "assets",
        image: "assets",
        media: "assets",
        wasm: "assets",
        assets: "assets",
      },
      ...(isBuild
        ? {
            filename: {
              js: "[name]-[contenthash:8].js",
              css: "[name]-[contenthash:8].css",
              svg: "[name]-[contenthash:8].svg",
              font: "[name]-[contenthash:8][ext]",
              image: "[name]-[contenthash:8][ext]",
              media: "[name]-[contenthash:8][ext]",
              wasm: "[name]-[contenthash:8].module.wasm",
              assets: "[name]-[contenthash:8][ext]",
            },
            sourceMap: buildSourceMap,
          }
        : {}),
      // The client metrics script profiles an unminified build to keep component names.
      minify: !disabled(flag("T3CODE_WEB_MINIFY")),
      legalComments: "none",
      overrideBrowserslist: [
        "chrome >= 111",
        "edge >= 111",
        "firefox >= 114",
        "safari >= 16.4",
        "ios_saf >= 16.4",
      ],
      // apps/server and the CLI archive smoke test read Vite's manifest path and entry shape.
      manifest: {
        filename: ".vite/manifest.json",
        generate: ({ files }) =>
          Object.fromEntries(
            files
              .map((file) => file.path.replace(/^\//, ""))
              .filter((file) => file.startsWith("assets/") && !file.endsWith(".map"))
              .map((file) => [file, { file }]),
          ),
      },
    },
    performance: {
      printFileSize: { detail: false },
    },
    tools: {
      rspack: {
        // Node-only branches these packages guard at runtime, and an optional font pack.
        ignoreWarnings: [
          ({ module }) =>
            module instanceof rspack.NormalModule &&
            /[\\/]@(?:zip\.js[\\/]zip\.js|betteroffice[\\/]fonts)[\\/]/.test(module.resource),
        ],
        module: {
          parser: {
            javascript: {
              worker: ["*audioWorklet.addModule()", "..."],
            },
          },
        },
        plugins: [
          tanstackRouter({ target: "react", autoCodeSplitting: true }),
          // Hashes each <T> and message template before React Compiler reads the file. Builds only until generaltranslation/gt#3093: it doubles dev start, and the runtime computes the same hashes.
          ...(isBuild ? [gtCompiler()] : []),
        ],
      },
    },
    ...devServerConfig(root),
  };
});
