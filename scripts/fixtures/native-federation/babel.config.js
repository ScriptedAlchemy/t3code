const path = require("node:path");
const { createRequire } = require("node:module");
const hostRequire = createRequire(path.resolve(__dirname, "../../../apps/mobile/package.json"));
module.exports = {
  presets: [[hostRequire.resolve("babel-preset-expo"), { unstable_transformImportMeta: true }]],
  plugins: [hostRequire.resolve("./babel-native-federation.cjs")],
};
