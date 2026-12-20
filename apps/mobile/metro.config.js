const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { getDefaultConfig } = require("expo/metro-config");
const { withUniwindConfig } = require("uniwind/metro");
const extraThemes = require("./generated-uniwind-theme-names.json");

/** @type {import("expo/metro-config").MetroConfig} */
const config = getDefaultConfig(__dirname);
const workspaceRoot = path.resolve(__dirname, "../..");
const generatedLicenseModuleRoot = path.join(__dirname, ".generated", "third-party-licenses");
const licenseGeneratorSource = path.join(
  workspaceRoot,
  "scripts",
  "lib",
  "third-party-licenses.ts",
);
const escapedWorkspaceRoot = workspaceRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const generatedDeviceStreamRoot = path.join(__dirname, ".generated", "device-stream");
const generatedPreviewStreamRoot = path.join(__dirname, ".generated", "preview-stream");

config.watchFolders = [...new Set([...(config.watchFolders ?? []), workspaceRoot])];
config.resolver = {
  ...config.resolver,
  blockList: [
    ...(Array.isArray(config.resolver?.blockList)
      ? config.resolver.blockList
      : config.resolver?.blockList
        ? [config.resolver.blockList]
        : []),
    new RegExp(`${escapedWorkspaceRoot}[/\\\\]\\.t3[/\\\\].*`),
  ],
  extraNodeModules: {
    ...config.resolver?.extraNodeModules,
    "@t3tools/mobile-third-party-licenses": generatedLicenseModuleRoot,
    "@t3tools/mobile-device-stream": generatedDeviceStreamRoot,
    "@t3tools/mobile-preview-stream": generatedPreviewStreamRoot,
  },
};

async function writeFileIfChanged(filePath, contents) {
  try {
    if ((await fs.promises.readFile(filePath, "utf8")) === contents) return;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  await fs.promises.writeFile(filePath, contents, "utf8");
}

async function generateMobileThirdPartyLicenses() {
  await fs.promises.mkdir(generatedLicenseModuleRoot, { recursive: true });
  const generatorVersion = (await fs.promises.stat(licenseGeneratorSource)).mtimeMs;
  const { generateThirdPartyLicenseManifest } = await import(
    `${pathToFileURL(licenseGeneratorSource).href}?version=${String(generatorVersion)}`
  );
  const manifest = await generateThirdPartyLicenseManifest({
    configFile: path.join(workspaceRoot, "third-party-licenses.config.json"),
    packageManifests: [{ bundle: "mobile", path: path.join(__dirname, "package.json") }],
  });

  await Promise.all([
    writeFileIfChanged(
      path.join(generatedLicenseModuleRoot, "index.js"),
      `module.exports = ${JSON.stringify(manifest)};\n`,
    ),
    writeFileIfChanged(
      path.join(generatedLicenseModuleRoot, "package.json"),
      '{"main":"index.js"}\n',
    ),
  ]);
}

async function prepareStreamScripts() {
  const { generateDeviceStreamScript, generatePreviewStreamScript } = await import(
    pathToFileURL(path.join(__dirname, "scripts", "generate-device-stream.mts")).href
  );
  const generateAll = () =>
    Promise.all([generateDeviceStreamScript(), generatePreviewStreamScript()]);
  await generateAll();
  if (process.env.NODE_ENV !== "production") {
    let rebuild = Promise.resolve();
    for (const [directory, files, generate] of [
      [
        "apps/mobile/src/features/devices",
        ["device-stream.browser.ts"],
        generateDeviceStreamScript,
      ],
      [
        "apps/mobile/src/features/browser",
        ["preview-stream.browser.ts"],
        generatePreviewStreamScript,
      ],
      ["packages/client-runtime/src/device", ["stream.ts", "hubAccess.ts"], generateAll],
      [
        "packages/client-runtime/src/preview",
        ["serverBrowserStream.ts"],
        generatePreviewStreamScript,
      ],
    ]) {
      fs.watch(path.join(workspaceRoot, directory), { persistent: false }, (_event, filename) => {
        if (filename && !files.includes(String(filename))) return;
        rebuild = rebuild
          .then(generate)
          .then(() => undefined)
          .catch((error) => {
            console.error("Could not rebuild a WebView stream script:", error);
          });
      });
    }
  }
}

const getTransformOptions = config.transformer.getTransformOptions;
let bundleAssets;
const prepareBundleAssets = () =>
  (bundleAssets ??= Promise.all([generateMobileThirdPartyLicenses(), prepareStreamScripts()]));
// Metro calls this before traversing bundle dependencies, including generated modules.
config.transformer.getTransformOptions = async (...args) => {
  await prepareBundleAssets();
  return getTransformOptions(...args);
};

const styled = withUniwindConfig(config, {
  cssEntryFile: "./global.css",
  extraThemes,
  polyfills: { rem: 14 },
});

async function withNativeFederation(selection) {
  const { withModuleFederation } = require("@module-federation/metro");
  const { nativeShares } = require("./federation.config.cjs");
  const { withExpoFederation, withUniwindFederation } = require("./metro-federation.cjs");
  const { decodeNativePluginSelection } = await import("@t3tools/plugin-api/native-release");
  decodeNativePluginSelection(JSON.parse(selection));
  // Expo's createUpdatesResources.js (argv[2] is the platform) only harvests asset
  // hashes through Metro; the JS bundle is written by the bundle-mf-host phases.
  const isExpoUpdatesResources =
    path.basename(process.argv[1] ?? "") === "createUpdatesResources.js";
  if (!["start", "bundle-mf-host"].includes(process.argv[2]) && !isExpoUpdatesResources) {
    throw new Error(
      "Selected native extensions require the federation host bundle command. Use vp run bundle:federation or the native build plugin.",
    );
  }
  // The federation host resolves its generated graph before Metro asks for transform options.
  await prepareBundleAssets();
  global.__METRO_FEDERATION_ORIGINAL_ENTRY_PATH = path.join(__dirname, "index.js");
  const federated = withModuleFederation(
    styled,
    {
      name: "t3_mobile",
      remotes: {},
      shareStrategy: "loaded-first",
      shared: nativeShares({
        react: require("react/package.json").version,
        reactNative: require("react-native/package.json").version,
        effect: require("effect/package.json").version,
      }),
    },
    {
      flags: {
        unstable_patchInitializeCore: false,
        unstable_patchRuntimeRequire: true,
        unstable_patchHMRClient: true,
      },
    },
  );
  const shared = withUniwindFederation(federated, styled.resolver.resolveRequest);
  return process.argv[2] === "start"
    ? withExpoFederation(shared, {
        entryFile: path.resolve(__dirname, require("./package.json").main),
        hostEntryFile: global.__METRO_FEDERATION_HOST_ENTRY_PATH,
      })
    : shared;
}

function withoutFederationRuntime(config) {
  const resolve = config.resolver.resolveRequest;
  return {
    ...config,
    resolver: {
      ...config.resolver,
      resolveRequest(context, moduleName, platform) {
        // Builds without a native selection never load remotes, so the federation
        // runtime stays out of their graph instead of shipping unused.
        if (
          moduleName === "@module-federation/runtime" ||
          moduleName === "@module-federation/metro/bootstrap"
        )
          return { type: "empty" };
        return resolve(context, moduleName, platform);
      },
    },
  };
}

// Builds without a native extension selection keep the plain Expo graph.
const nativeSelection = process.env.EXPO_PUBLIC_T3CODE_NATIVE_PLUGINS?.trim();
module.exports = nativeSelection
  ? withNativeFederation(nativeSelection)
  : withoutFederationRuntime(styled);
