const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");
const { withModuleFederation } = require("@module-federation/metro");
const { nativeFederationShares } = require("../../scripts/lib/native-federation-shares.cjs");

const config = getDefaultConfig(__dirname);
config.watchFolders = [...new Set([...config.watchFolders, path.resolve(__dirname, "../..")])];
config.resolver.useWatchman = false;
config.server.unstable_serverRoot = __dirname;

module.exports = withModuleFederation(
  config,
  {
    name: "t3NativeFixture",
    exposes: { "./component": "./src/component.ts", "./service": "./src/service.ts" },
    shared: nativeFederationShares(require, true),
  },
  { flags: { unstable_patchRuntimeRequire: true } },
);
