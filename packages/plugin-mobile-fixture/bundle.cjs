const path = require("node:path");
const { bundleFederatedRemote } = require("@module-federation/metro/commands");

const platform = process.argv[3];
if (platform !== "ios" && platform !== "android") {
  throw new Error("Usage: vp run build:federation <ios|android> [output-directory]");
}

process.env.NODE_ENV = "production";
bundleFederatedRemote(
  [],
  {
    root: __dirname,
    platforms: { ios: {}, android: {} },
    reactNativePath: path.dirname(require.resolve("react-native/package.json")),
  },
  {
    config: path.join(__dirname, "metro.config.cjs"),
    platform,
    dev: false,
    maxWorkers: 4,
    output: process.argv[4] ?? path.join(__dirname, "dist"),
  },
).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
