const { execFile } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { promisify } = require("node:util");
const config = require("./metro.base.js");

const workspaceRoot = path.resolve(__dirname, "../..");
const generatedLicenseModuleRoot =
  config.resolver.extraNodeModules["@t3tools/mobile-third-party-licenses"];
const licenseGeneratorSource = path.join(
  workspaceRoot,
  "scripts",
  "lib",
  "third-party-licenses.ts",
);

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

// The commit this JavaScript comes from. Not in app.config.ts: the native fingerprint hashes that,
// so every commit would need its own store build.
async function generateBuildInfo() {
  const directory = config.resolver.extraNodeModules["@t3tools/mobile-build-info"];
  // EAS builds run in a copy of the project without its Git data.
  const commit =
    process.env.EAS_BUILD_GIT_COMMIT_HASH ||
    (await promisify(execFile)("git", ["rev-parse", "HEAD"], { cwd: __dirname }).then(
      ({ stdout }) => stdout.trim(),
      () => "",
    ));
  await fs.promises.mkdir(directory, { recursive: true });
  await writeFileIfChanged(
    path.join(directory, "index.js"),
    `module.exports = ${JSON.stringify({ commit: commit.slice(0, 9) })};\n`,
  );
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
  (bundleAssets ??= Promise.all([
    generateMobileThirdPartyLicenses(),
    generateBuildInfo(),
    prepareStreamScripts(),
  ]));
// Metro calls this before traversing bundle dependencies, including generated modules.
config.transformer.getTransformOptions = async (...args) => {
  await prepareBundleAssets();
  return getTransformOptions(...args);
};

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
      "Selected native extensions require the federation host bundle command. Use pnpm run bundle:federation or the native build plugin.",
    );
  }
  // The federation host resolves its generated graph before Metro asks for transform options.
  await prepareBundleAssets();
  global.__METRO_FEDERATION_ORIGINAL_ENTRY_PATH = path.join(__dirname, "index.js");
  const federated = withModuleFederation(
    config,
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
  const shared = withUniwindFederation(federated, config.resolver.resolveRequest);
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
  : withoutFederationRuntime(config);
