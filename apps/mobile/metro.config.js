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

module.exports = Promise.all([generateMobileThirdPartyLicenses(), prepareStreamScripts()]).then(
  () => {
    const mobileConfig = withUniwindConfig(config, {
      cssEntryFile: "./global.css",
      extraThemes,
      polyfills: { rem: 14 },
    });
    const resolveRequest = mobileConfig.resolver.resolveRequest;
    if (process.env.APP_VARIANT !== "development" || process.env.T3_NATIVE_FEDERATION !== "1") {
      mobileConfig.resolver.resolveRequest = (context, name, platform) => {
        // Dev Metro still resolves dependencies inside branches gated by Expo's public env.
        if (
          name === "./src/features/development/native-federation-entry" ||
          name === "../development/NativeFederationProbe"
        ) {
          return { type: "empty" };
        }
        return (resolveRequest ?? context.resolveRequest)(context, name, platform);
      };
      return mobileConfig;
    }

    const { withModuleFederation } = require("@module-federation/metro");
    const { nativeFederationShares } = require("../../scripts/lib/native-federation-shares.cjs");
    const federationConfig = withModuleFederation(
      {
        ...mobileConfig,
        resolver: {
          ...mobileConfig.resolver,
          resolveRequest(context, name, platform) {
            // The generated initializer uses require for eager shares. Plugin API exposes ESM.
            if (name === "@t3tools/plugin-api/feature-services") {
              context = { ...context, isESMImport: true };
            }
            return (resolveRequest ?? context.resolveRequest)(context, name, platform);
          },
        },
      },
      { name: "t3NativeHost", shared: nativeFederationShares(require) },
      { flags: { unstable_patchRuntimeRequire: true } },
    );
    const resolveFederatedRequest = federationConfig.resolver.resolveRequest;
    const uniwindRoot = path.dirname(require.resolve("uniwind/package.json")) + path.sep;
    federationConfig.resolver.resolveRequest = (context, name, platform) => {
      // The shared host export is Uniwind's wrapper. Its internals need the underlying RN module.
      if (name === "react-native" && context.originModulePath.startsWith(uniwindRoot)) {
        return (resolveRequest ?? context.resolveRequest)(context, name, platform);
      }
      return resolveFederatedRequest(context, name, platform);
    };
    federationConfig.server.rewriteRequestUrl = mobileConfig.server.rewriteRequestUrl;
    return federationConfig;
  },
);
