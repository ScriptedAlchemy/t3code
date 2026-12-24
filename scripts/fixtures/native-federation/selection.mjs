import * as NodeModule from "node:module";

const require = NodeModule.createRequire(
  new URL("../../../apps/mobile/package.json", import.meta.url),
);
const [entry, runtimeVersion, platform = "ios", variant] = process.argv.slice(2);
if (!entry || !runtimeVersion)
  throw new Error(
    "Usage: node selection.mjs <native manifest URL> <installed runtimeVersion> [ios|android] [--server-read|--services]",
  );
if (platform !== "ios" && platform !== "android") throw new Error("Expected ios or android.");
if (variant !== undefined && variant !== "--server-read" && variant !== "--services")
  throw new Error("Expected --server-read or --services.");
// Must match the Thread Context example's Node release so the host admits its reads.
const paired = variant === "--server-read";
const services = variant === "--services";
const token = { id: "example/native-scoped-note", version: "1", target: "native", scope: "thread" };
const runtime = {
  hostApiVersion: "1",
  reactVersion: require("react/package.json").version,
  reactNativeVersion: require("react-native/package.json").version,
  effectVersion: require("effect/package.json").version,
  runtimeVersion,
  platforms: [platform],
};
console.log(
  JSON.stringify({
    format: 1,
    plugins: [
      {
        enabled: true,
        release: {
          format: services ? 2 : 1,
          pluginId: paired ? "t3/thread-context" : "example/native-notes",
          releaseId: paired ? "thread-context-state-v2" : "v1",
          ...runtime,
          ...(services
            ? {
                requiredServices: [
                  { localId: "note", token, providers: ["example/native-services"] },
                ],
              }
            : {}),
          requiredCapabilities: [
            "navigation.pages.v1",
            "navigation.sheets.v1",
            "composer.tokens.v1",
            ...(paired ? ["server.read.v1"] : []),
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
      ...(services
        ? [
            {
              enabled: true,
              release: {
                ...runtime,
                format: 2,
                pluginId: "example/native-services",
                releaseId: "v1",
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
          ]
        : []),
    ],
  }),
);
