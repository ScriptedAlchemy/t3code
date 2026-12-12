import * as NodeModule from "node:module";

const require = NodeModule.createRequire(
  new URL("../../../apps/mobile/package.json", import.meta.url),
);
const [entry, runtimeVersion, platform = "ios", variant] = process.argv.slice(2);
const bridge = variant === "--server-read";
if (variant !== undefined && !bridge) throw new Error("Expected --server-read.");
const token = { id: "example/native-scoped-note", version: "1", target: "native", scope: "thread" };
if (!entry || !runtimeVersion)
  throw new Error(
    "Usage: node selection.mjs <native manifest URL> <installed runtimeVersion> [ios|android] [--server-read]",
  );
if (platform !== "ios" && platform !== "android") throw new Error("Expected ios or android.");
console.log(
  JSON.stringify({
    format: 1,
    plugins: [
      {
        enabled: true,
        release: {
          format: 2,
          pluginId: bridge ? "t3/transaction-fixture" : "example/native-notes",
          releaseId: bridge ? "transaction-v1" : "v1",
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
            ...(bridge ? ["server.read.v1"] : []),
          ],
          requiredServices: [{ localId: "note", token, providers: ["example/native-services"] }],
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
      {
        enabled: true,
        release: {
          format: 2,
          pluginId: "example/native-services",
          releaseId: "v1",
          hostApiVersion: "1",
          reactVersion: require("react/package.json").version,
          reactNativeVersion: require("react-native/package.json").version,
          effectVersion: require("effect/package.json").version,
          runtimeVersion,
          platforms: [platform],
          requiredCapabilities: ["services.scoped.v1"],
          pages: [],
          providedServices: [{ localId: "note", token }],
          artifact: {
            entry: new URL("./services/mf-manifest.json", entry).href,
            expose: "./native",
            container: "t3_native_services",
          },
        },
      },
    ],
  }),
);
