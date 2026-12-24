const { execFileSync } = require("node:child_process");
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
  // An inherited stamp would override the app version under other runtime version policies.
  delete process.env.EXPO_PUBLIC_T3CODE_NATIVE_RUNTIME_VERSION;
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
    return process.env.EXPO_PUBLIC_T3CODE_NATIVE_RUNTIME_VERSION;
  } finally {
    fs.rmSync(destination, { recursive: true, force: true });
  }
}

/** Compiles the selected host with the Hermes compiler its React Native release ships. */
function checkHostBytecode(bundle, runtimeVersion) {
  const code = fs.readFileSync(bundle, "utf8");
  if (runtimeVersion && !code.includes(runtimeVersion))
    throw new Error(`The host bundle is missing its embedded runtime version ${runtimeVersion}.`);
  const { plugins } = JSON.parse(process.env.EXPO_PUBLIC_T3CODE_NATIVE_PLUGINS);
  for (const { enabled, release } of plugins)
    if (enabled && !code.includes(release.artifact.entry))
      throw new Error(`The host bundle is missing the selected release ${release.pluginId}.`);

  const compilerPackage = require.resolve("hermes-compiler/package.json", {
    paths: [reactNativePath],
  });
  // oxlint-disable-next-line t3code/no-global-process-runtime -- A standalone build script picks the compiler for the machine it runs on.
  const hostPlatform = process.platform;
  const compiler = {
    darwin: "osx-bin/hermesc",
    linux: "linux64-bin/hermesc",
    win32: "win64-bin/hermesc.exe",
  }[hostPlatform];
  if (!compiler) throw new Error(`Hermes has no compiler for ${hostPlatform}.`);
  const output = fs.mkdtempSync(path.join(os.tmpdir(), "t3-native-bytecode-"));
  try {
    execFileSync(
      path.join(path.dirname(compilerPackage), "hermesc", compiler),
      ["-O", "-emit-binary", "-w", "-out", path.join(output, "main.hbc"), bundle],
      { stdio: "inherit" },
    );
  } finally {
    fs.rmSync(output, { recursive: true, force: true });
  }
  console.log("The selected host compiled to Hermes bytecode.");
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
    // Native builds compile the bundle themselves, so only the standalone command asks for this.
    { name: "--check-bytecode" },
  ]);
  parser.allowUnknownOption(false).parse(process.argv.slice(3), { from: "user" });
  const { checkBytecode, ...options } = parser.opts();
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
  const runtimeVersion = await stampEmbeddedRuntimeVersion(root, options.platform);
  await bundleFederatedHost([], cfg, { ...options, entryFile: path.join(root, "index.js") });
  if (checkBytecode) checkHostBytecode(options.bundleOutput, runtimeVersion);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
