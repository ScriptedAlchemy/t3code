const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { bundleFederatedHost, bundleFederatedRemote } = require("@module-federation/metro/commands");
const reactNativePath = path.dirname(require.resolve("react-native/package.json"));
const { unstable_createBundleCommandParser } = require(
  require.resolve("@react-native/community-cli-plugin", { paths: [reactNativePath] }),
);

// An embedded build with OTA disabled reports no runtime version to JS, so stamp
// the host's resolved version (Expo's own fingerprint computation) into the bundle.
async function stampEmbeddedRuntimeVersion(root, platform) {
  const { createFingerprintForBuildAsync } = require(
    require.resolve("expo-updates/utils/build/createFingerprintForBuildAsync.js", {
      paths: [root],
    }),
  );
  const destination = fs.mkdtempSync(path.join(os.tmpdir(), "t3-native-fingerprint-"));
  try {
    await createFingerprintForBuildAsync(platform, root, destination);
    const fingerprint = path.join(destination, "fingerprint");
    if (fs.existsSync(fingerprint))
      process.env.EXPO_PUBLIC_T3CODE_NATIVE_RUNTIME_VERSION = fs
        .readFileSync(fingerprint, "utf8")
        .trim();
  } finally {
    fs.rmSync(destination, { recursive: true, force: true });
  }
}

async function main() {
  const command = process.argv[2];
  if (command !== "bundle-mf-host" && command !== "bundle-mf-remote")
    throw new Error("Expected bundle-mf-host or bundle-mf-remote.");
  const { parser } = unstable_createBundleCommandParser([
    { name: "--project-root <path>" },
    { name: "--output <path>" },
    // React Native's Xcode script passes these; the workspace config below is authoritative.
    { name: "--config-cmd <string>" },
    { name: "--load-config <string>" },
  ]);
  parser.allowUnknownOption(false).parse(process.argv.slice(3), { from: "user" });
  const options = parser.opts();
  const root = path.resolve(options.projectRoot ?? path.join(__dirname, ".."));
  if (options.platform !== "ios" && options.platform !== "android")
    throw new Error("Native federation supports ios or android.");
  const cfg = { root, reactNativePath, platforms: { ios: {}, android: {} } };
  if (command === "bundle-mf-remote") {
    await bundleFederatedRemote([], cfg, options);
    return;
  }
  if (!process.env.EXPO_PUBLIC_T3CODE_NATIVE_PLUGINS?.trim())
    throw new Error(
      "Select native releases with EXPO_PUBLIC_T3CODE_NATIVE_PLUGINS before bundling the federation host.",
    );
  if (!options.bundleOutput) throw new Error("--bundle-output is required.");
  fs.mkdirSync(path.dirname(path.resolve(options.bundleOutput)), { recursive: true });
  await stampEmbeddedRuntimeVersion(root, options.platform);
  await bundleFederatedHost([], cfg, { ...options, entryFile: path.join(root, "index.js") });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
