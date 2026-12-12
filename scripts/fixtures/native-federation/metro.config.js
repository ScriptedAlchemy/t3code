const path = require("node:path");
const { createRequire } = require("node:module");
const workspaceRoot = path.resolve(__dirname, "../../..");
const mobileRoot = path.join(workspaceRoot, "apps/mobile");
const hostRequire = createRequire(path.join(mobileRoot, "package.json"));
const { withModuleFederation } = hostRequire("@module-federation/metro");
const { getDefaultConfig } = hostRequire("expo/metro-config");
const { nativeShares } = hostRequire("./federation.config.cjs");
const services = process.env.T3_NATIVE_FIXTURE_TARGET === "services";
const config = getDefaultConfig(__dirname);
config.watchFolders = [workspaceRoot];
config.resolver.nodeModulesPaths = [
  path.join(mobileRoot, "node_modules"),
  path.join(workspaceRoot, "node_modules"),
];
module.exports = withModuleFederation(
  config,
  {
    name: services ? "t3_native_services" : "t3_native_contract",
    filename: services ? "t3_native_services.bundle" : "t3_native_contract.bundle",
    exposes: { "./native": services ? "./services.js" : "./native.js" },
    dts: false,
    shared: nativeShares(
      {
        react: hostRequire("react/package.json").version,
        reactNative: hostRequire("react-native/package.json").version,
        effect: hostRequire("effect/package.json").version,
      },
      true,
    ),
  },
  {
    flags: {
      unstable_patchInitializeCore: false,
      unstable_patchRuntimeRequire: true,
      unstable_patchHMRClient: true,
    },
  },
);
