const { withModuleFederation } = require("@module-federation/metro");
const { getDefaultConfig } = require("expo/metro-config");
const config = withModuleFederation(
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

// This fixture serves one iOS release. The federation loader also requests plain
// bundle URLs, after the manifest request, without Expo CLI's platform query.
const originalRewrite = config.server.rewriteRequestUrl;
config.server.rewriteRequestUrl = (request) => {
  const rewritten = originalRewrite ? originalRewrite(request) : request;
  const parsed = new URL(rewritten, "http://127.0.0.1:8082");
  if (!parsed.pathname.endsWith(".bundle")) return rewritten;
  const defaults = new URLSearchParams();
  if (!parsed.searchParams.has("platform")) defaults.set("platform", "ios");
  if (!parsed.searchParams.has("dev")) defaults.set("dev", "false");
  return defaults.size ? rewritten + (parsed.search ? "&" : "?") + defaults : rewritten;
};
module.exports = config;
