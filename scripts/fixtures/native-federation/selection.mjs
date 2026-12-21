import * as NodeModule from "node:module";

const require = NodeModule.createRequire(
  new URL("../../../apps/mobile/package.json", import.meta.url),
);
const [entry, runtimeVersion, platform = "ios", variant] = process.argv.slice(2);
if (!entry || !runtimeVersion)
  throw new Error(
    "Usage: node selection.mjs <native manifest URL> <installed runtimeVersion> [ios|android] [--server-read]",
  );
if (platform !== "ios" && platform !== "android") throw new Error("Expected ios or android.");
if (variant !== undefined && variant !== "--server-read")
  throw new Error("Expected --server-read.");
console.log(
  JSON.stringify({
    format: 1,
    plugins: [
      {
        enabled: true,
        release: {
          format: 1,
          pluginId: "example/native-notes",
          releaseId: "v1",
          hostApiVersion: "1",
          reactVersion: require("react/package.json").version,
          reactNativeVersion: require("react-native/package.json").version,
          effectVersion: require("effect/package.json").version,
          runtimeVersion,
          platforms: [platform],
          requiredCapabilities: [
            "navigation.pages.v1",
            "navigation.sheets.v1",
            "composer.tokens.v1",
            ...(variant ? ["server.read.v1"] : []),
          ],
          pages: [
            {
              localId: "notes",
              title: "Federated notes",
              presentation: "page",
              locations: ["settings", "composer"],
            },
            {
              localId: "note",
              title: "Native note",
              presentation: "sheet",
              locations: ["composer"],
            },
          ],
          artifact: { entry, expose: "./native", container: "t3_native_contract" },
        },
      },
    ],
  }),
);
