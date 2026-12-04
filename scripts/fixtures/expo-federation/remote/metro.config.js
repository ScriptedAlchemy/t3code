const { withModuleFederation } = require("@module-federation/metro");
const { getDefaultConfig } = require("expo/metro-config");
module.exports = withModuleFederation(
  getDefaultConfig(__dirname),
  {
    name: "t3_mobile_panel",
    filename: "t3_mobile_panel.bundle",
    exposes: { "./Panel": "./Panel.js" },
    shared: {
      react: { singleton: true, import: false },
      "react-native": { singleton: true, import: false },
    },
  },
  {
    flags: {
      unstable_patchInitializeCore: false,
      unstable_patchRuntimeRequire: true,
      unstable_patchHMRClient: true,
    },
  },
);
