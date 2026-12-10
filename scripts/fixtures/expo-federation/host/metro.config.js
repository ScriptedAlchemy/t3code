const { withModuleFederation } = require("@module-federation/metro");
const { getDefaultConfig } = require("expo/metro-config");
module.exports = withModuleFederation(
  getDefaultConfig(__dirname),
  {
    name: "t3_mobile_host",
    remotes: { t3_mobile_panel: "t3_mobile_panel@http://127.0.0.1:8082/mf-manifest.json" },
    shared: {
      react: { singleton: true, eager: true },
      "react-native": { singleton: true, eager: true },
    },
    shareStrategy: "loaded-first",
  },
  {
    flags: {
      unstable_patchInitializeCore: false,
      unstable_patchRuntimeRequire: true,
      unstable_patchHMRClient: true,
    },
  },
);
