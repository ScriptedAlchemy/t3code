import * as NodeAssert from "node:assert/strict";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { canonicalizeJson } from "@t3tools/contracts/canonicalDigest";
import { DesktopBackendBootstrap } from "@t3tools/contracts/desktopBootstrap";
import {
  BrowserFeatureSelection,
  BrowserProviderSelection,
  FEATURE_SELECTION_PATH,
} from "@t3tools/plugin-api/browser-selection";
import {
  featureInstallationRoot,
  providerInstallationRoot,
  WEB_SELECTION_PATH,
} from "@t3tools/plugin-api/installation";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Net from "@t3tools/shared/Net";
import * as Console from "effect/Console";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { threadContextRelease } from "../../../examples/plugin-thread-context/src/release.ts";
import { stageFixtureDistribution } from "../../../examples/provider-fixture/scripts/artifacts.ts";
import { stageDesktopPluginDefaults } from "../../../scripts/lib/desktop-plugin-defaults.ts";
import { packFeaturePlugin } from "../../../scripts/pack-feature-plugin.ts";
import { resolveServerConfig } from "../src/cli/config.ts";
import * as ServerConfig from "../src/config.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import { layerStaticAndDevRoute } from "../src/http.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as Sqlite from "../src/persistence/Sqlite.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as ProviderPluginSource from "../src/plugins/ProviderPluginSource.ts";
import * as ProviderDriverCatalog from "../src/provider/ProviderDriverCatalog.ts";

const manifest = "web/mf-manifest.json";
const feature = threadContextRelease("node/mf-manifest.json", manifest);
const encodeBootstrap = Schema.encodeEffect(Schema.fromJsonString(DesktopBackendBootstrap));
const decodeProviderSelection = Schema.decodeUnknownEffect(BrowserProviderSelection);
const decodeFeatureSelection = Schema.decodeUnknownEffect(BrowserFeatureSelection);

export const checkPackagedPluginDefaults = Effect.fn("checkPackagedPluginDefaults")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-packaged-plugins-" });
  const home = path.join(root, "home");
  const producer = path.join(root, "producer");
  const resourcesPath = path.join(root, "resources");
  const appPath = path.join(resourcesPath, "app.asar");
  yield* fs.makeDirectory(home);
  yield* fs.makeDirectory(producer);
  yield* fs.makeDirectory(path.join(appPath, "apps/desktop/dist-electron"), { recursive: true });
  const provider = yield* Effect.promise(() =>
    stageFixtureDistribution(path.join(producer, "provider"), "fixture-v1"),
  );
  const featureBuild = path.join(producer, "feature-build");
  yield* fs.makeDirectory(featureBuild);
  // Feature builds may emit additional pilots alongside these two targets.
  const featureDist = path.resolve(
    import.meta.dirname,
    "../../../examples/plugin-thread-context/dist/federation",
  );
  for (const target of ["node", "web"]) {
    yield* fs.copy(path.join(featureDist, target), path.join(featureBuild, target));
  }
  const featureInput = path.join(producer, "feature.json");
  const featureSource = path.join(producer, "feature");
  yield* fs.writeFileString(
    featureInput,
    canonicalizeJson({ format: 1, plugins: [{ enabled: true, release: feature }] }),
  );
  const featurePin = yield* packFeaturePlugin(featureInput, featureBuild, featureSource);
  const providerBytes = yield* fs.readFile(
    path.join(provider.store, "installed", provider.inventorySha256, "files", manifest),
  );
  const featureBytes = yield* fs.readFile(path.join(featureBuild, manifest));
  const providerSha = yield* digest.digestHex(Digest.sha256, providerBytes);
  const featureSha = yield* digest.digestHex(Digest.sha256, featureBytes);
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  NodeAssert.ok(platform === "darwin" || platform === "linux" || platform === "win32");
  NodeAssert.ok(arch === "x64" || arch === "arm64");
  yield* stageDesktopPluginDefaults({
    configured: canonicalizeJson({
      provider: { source: provider.store, lockSha256: provider.lockSha256 },
      features: [{ kind: "distribution", source: featureSource, lockSha256: featurePin }],
    }),
    appPath,
    resourcesPath,
    platform,
    arch,
  });
  yield* fs.remove(producer, { recursive: true });

  const bootstrap = yield* encodeBootstrap({
    mode: "desktop",
    t3Home: home,
    host: "127.0.0.1",
    port: 3773,
    noBrowser: true,
    desktopBootstrapToken: "packaged-fixture",
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
    packagedPluginDefaults: { appPath, resourcesPath },
    featureActivation: "none",
    providerActivation: "none",
  });
  const stateDir = (yield* ServerConfig.deriveServerPaths(home, undefined)).stateDir;
  const providerRoot = yield* providerInstallationRoot(stateDir);
  const featureRoot = yield* featureInstallationRoot(stateDir);
  for (const phase of ["start", "restart", "explicit-empty"] as const) {
    const code = yield* spawner
      .exitCode(
        ChildProcess.make(
          process.execPath,
          [import.meta.filename, phase, providerSha, featureSha],
          {
            cwd: root,
            env: {
              HOME: home,
              USERPROFILE: home,
              TEMP: root,
              TMPDIR: root,
              ...(phase === "explicit-empty" && {
                T3CODE_PROVIDER_PLUGINS: "",
                T3CODE_FEATURE_PLUGINS: "",
              }),
            },
            extendEnv: false,
            additionalFds: {
              fd3: {
                type: "input",
                stream: Stream.make(new TextEncoder().encode(bootstrap + "\n")),
              },
            },
            stdin: "ignore",
            stdout: "inherit",
            stderr: "inherit",
            forceKillAfter: "2 seconds",
          },
        ),
      )
      .pipe(
        Effect.timeout("20 seconds"),
        Effect.withSpan("packagedPluginHost", { attributes: { phase } }),
      );
    NodeAssert.equal(code, 0, `Packaged plugin host failed (${phase}).`);
    NodeAssert.equal(
      yield* fs.exists(providerRoot),
      false,
      "Packaged startup wrote user providers.",
    );
    NodeAssert.equal(yield* fs.exists(featureRoot), false, "Packaged startup wrote user features.");
  }
});

const checkHost = Effect.fn("checkPackagedPluginHost")(function* (
  phase: string,
  providerSha: string,
  featureSha: string,
) {
  const config = yield* resolveServerConfig(
    {
      mode: Option.none(),
      port: Option.none(),
      host: Option.none(),
      baseDir: Option.none(),
      cwd: Option.none(),
      devUrl: Option.none(),
      noBrowser: Option.none(),
      bootstrapFd: Option.some(3),
      autoBootstrapProjectFromCwd: Option.none(),
      logWebSocketEvents: Option.none(),
      tailscaleServeEnabled: Option.none(),
      tailscaleServePort: Option.none(),
      lan: Option.none(),
    },
    Option.none(),
  ).pipe(Effect.provide(Net.layer));
  NodeAssert.equal(config.mode, "desktop");
  NodeAssert.ok(config.packagedPluginDefaults);
  const empty = phase === "explicit-empty";
  const plugins = Layer.mergeAll(ProviderDriverCatalog.layer, FeatureRuntime.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(ServerEnvironment.layerIdentity, ProjectStore.layer, ProjectionStore.layer),
    ),
    Layer.provideMerge(Layer.mergeAll(ProviderPluginSource.layer, FeatureRuntime.layerInstalled)),
    Layer.provideMerge(Layer.succeed(ServerConfig.ServerConfig, config)),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provide(Layer.succeed(References.MinimumLogLevel, "Warn")),
  );
  const expected = [
    {
      selection: WEB_SELECTION_PATH,
      decode: decodeProviderSelection,
      pluginId: "t3/reference-provider",
      releaseId: "fixture-v1",
      sha: providerSha,
    },
    {
      selection: FEATURE_SELECTION_PATH,
      decode: decodeFeatureSelection,
      pluginId: feature.pluginId,
      releaseId: feature.releaseId,
      sha: featureSha,
    },
  ];
  const catalogCheck = Layer.effectDiscard(
    Effect.gen(function* () {
      const providers = yield* ProviderDriverCatalog.ProviderDriverCatalog;
      const features = yield* FeatureRuntime.FeatureRuntime;
      for (const [catalog, release] of [
        [providers.providerPlugins ?? [], expected[0]!],
        [features.catalog, expected[1]!],
      ] as const) {
        NodeAssert.deepEqual(
          catalog.map(({ pluginId, releaseId, available }) => ({ pluginId, releaseId, available })),
          empty
            ? []
            : [{ pluginId: release.pluginId, releaseId: release.releaseId, available: true }],
        );
      }
    }),
  );
  const digest = yield* Digest.Digest;
  const { handler, dispose } = HttpRouter.toWebHandler(
    Layer.merge(catalogCheck, layerStaticAndDevRoute).pipe(Layer.provideMerge(plugins)),
    { disableLogger: true },
  );
  yield* Effect.gen(function* () {
    const request = (file: string) =>
      Effect.promise(() => handler(new Request("http://127.0.0.1" + file)));
    for (const { selection, decode, pluginId, releaseId, sha } of expected) {
      const response = yield* request(selection);
      NodeAssert.equal(response.status, empty ? 204 : 200);
      if (empty) continue;
      const { plugins } = yield* decode(yield* Effect.promise(() => response.json()));
      NodeAssert.equal(plugins.length, 1);
      const selected = plugins[0];
      NodeAssert.ok(selected);
      const { enabled, release } = selected;
      NodeAssert.equal(enabled, true);
      NodeAssert.equal(release.pluginId, pluginId);
      NodeAssert.equal(release.releaseId, releaseId);
      const entry = release.artifacts.web?.entry;
      NodeAssert.ok(entry);
      NodeAssert.match(entry, /^\/federation\/installed\/[a-f0-9]{64}\/web\/mf-manifest\.json$/);
      const asset = yield* request(entry);
      NodeAssert.equal(asset.status, 200);
      const bytes = yield* Effect.promise(() => asset.bytes());
      NodeAssert.equal(yield* digest.digestHex(Digest.sha256, bytes), sha);
    }
  }).pipe(Effect.ensuring(Effect.promise(dispose)));
  yield* Console.log(`Packaged plugin host ${phase} (PID ${process.pid}) passed.`);
});

if (import.meta.main) {
  const [phase, providerSha, featureSha] = process.argv.slice(2);
  NodeAssert.ok(phase && providerSha && featureSha);
  checkHost(phase, providerSha, featureSha).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    NodeRuntime.runMain,
  );
}
