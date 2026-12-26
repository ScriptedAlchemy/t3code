import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "effect-rstest";
import { canonicalizeJson } from "@t3tools/contracts/canonicalDigest";
import { projectBrowserFeatures } from "@t3tools/plugin-api/browser-selection";
import { FEATURE_COMPANION_MANIFEST } from "@t3tools/plugin-api/feature-installation";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import {
  encodeFeatureActivation,
  featureInstallationRoot,
  PACKAGED_PLUGIN_DEFAULTS_DIR,
  packagedPluginPinFile,
  readFeatureInstallation,
} from "@t3tools/plugin-api/installation";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as DesktopConfig from "../apps/desktop/src/app/DesktopConfig.ts";
import * as DesktopEnvironment from "../apps/desktop/src/app/DesktopEnvironment.ts";
import * as PreviewOriginPolicy from "../apps/desktop/src/preview/PreviewOriginPolicy.ts";
import { stageDesktopPluginDefaults } from "./lib/desktop-plugin-defaults.ts";
import { preparePluginArtifacts } from "./lib/plugin-artifact-staging.ts";
import { packFeaturePlugin } from "./pack-feature-plugin.ts";

const deniedOrigin = "https://packaged.example";
const webOnlyOrigin = "https://web-only.example";
const overrideOrigin = "https://override.example";
const policyRelease = {
  format: 29,
  pluginId: "example/packaged",
  releaseId: "packaged-v1",
  ...featureHostCompatibility,
  operations: [{ localId: "inspect", version: "1", scope: "project", access: "read" }],
  contributions: [
    {
      kind: "browser.navigation.deny",
      localId: "deny",
      order: 0,
      origins: [deniedOrigin],
    },
  ],
  artifacts: {
    node: { entry: "node/mf-manifest.json", expose: "./inspect" },
    web: { entry: "/federation/test/mf-manifest.json", expose: "./ui" },
  },
} satisfies FeaturePluginRelease;

const webOnlyPolicyRelease = {
  format: 1,
  pluginId: "example/web-only",
  releaseId: "web-only-v1",
  reactVersion: featureHostCompatibility.reactVersion,
  hostApiVersion: featureHostCompatibility.hostApiVersion,
  contributions: [
    { kind: "browser.navigation.deny", localId: "deny", order: 0, origins: [webOnlyOrigin] },
  ],
  artifacts: { web: policyRelease.artifacts.web },
};

const writeKit = Effect.fn("test.writeKit")(function* (
  root: string,
  architectures: ReadonlyArray<"arm64" | "x64"> = ["arm64"],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const manifest = (name: string) =>
    canonicalizeJson({
      name: "packaged_" + name,
      metaData: {
        globalName: "packaged_" + name,
        publicPath: "auto",
        remoteEntry: { name: "entry.js", path: "" },
      },
      exposes: [{ name }],
      shared: [],
      remotes: [],
    });
  const files = path.join(root, "build");
  yield* fs.makeDirectory(path.join(files, "web"), { recursive: true });
  yield* fs.writeFileString(path.join(files, "web", "mf-manifest.json"), manifest("ui"));
  yield* fs.writeFileString(path.join(files, "web", "entry.js"), "export const origin = 'web';");
  const uiSource = path.join(root, "ui-dist");
  const uiSelection = path.join(root, "ui.json");
  yield* fs.writeFileString(
    uiSelection,
    canonicalizeJson({
      format: 1,
      plugins: [{ enabled: true, release: webOnlyPolicyRelease }],
    }),
  );
  const uiPin = yield* packFeaturePlugin(uiSelection, files, uiSource);

  yield* fs.makeDirectory(path.join(files, "node"));
  yield* fs.makeDirectory(path.join(files, "resources", "release"), { recursive: true });
  yield* fs.writeFileString(path.join(files, "node", "mf-manifest.json"), manifest("inspect"));
  yield* fs.writeFileString(path.join(files, "node", "entry.js"), "module.exports = 'node';");
  const companion = path.join(root, "companion");
  const variants = yield* Effect.forEach(architectures, (architecture) =>
    Effect.gen(function* () {
      yield* fs.writeFileString(path.join(files, "resources", "release", "data.txt"), architecture);
      const prepared = yield* Effect.promise(() =>
        preparePluginArtifacts({
          release: policyRelease,
          files,
          store: path.join(companion, "plugin-artifacts"),
          platforms: ["darwin"],
          architectures: [architecture],
          targets: {
            node: "node/mf-manifest.json",
            web: "web/mf-manifest.json",
            resources: "resources/release",
          },
        }),
      );
      return {
        platform: "darwin",
        architecture,
        minNapi: 8,
        release: prepared.release,
        inventorySha256: prepared.lock.plugins[0]!.inventorySha256,
      };
    }),
  );
  const manifestBytes = new TextEncoder().encode(
    canonicalizeJson({
      format: 1,
      pluginId: policyRelease.pluginId,
      releaseId: policyRelease.releaseId,
      variants,
    }),
  );
  yield* fs.writeFile(path.join(companion, FEATURE_COMPANION_MANIFEST), manifestBytes);
  const pin = yield* digest.digestHex(Digest.sha256, manifestBytes);
  return {
    configured: canonicalizeJson({
      features: [
        { kind: "distribution", source: uiSource, lockSha256: uiPin },
        { kind: "companion", source: companion, lockSha256: pin },
      ],
    }),
    uiSource,
    companion,
    pin,
    variants,
    webEntry: variants[0]!.release.artifacts.web.entry,
  };
});

it.live("requires release declarations and canonical deny origins in packer input", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const source = path.join(root, "selection.json");
    const output = path.join(root, "distribution");
    const selection = {
      format: 1,
      plugins: [{ enabled: true, release: webOnlyPolicyRelease }],
    };
    const withContribution = (contribution: unknown) => ({
      ...selection,
      plugins: [
        { enabled: true, release: { ...webOnlyPolicyRelease, contributions: [contribution] } },
      ],
    });
    const malformedDeny = {
      ...webOnlyPolicyRelease.contributions[0],
      origins: [webOnlyOrigin + "/page"],
    };
    const invalid = [
      { ...selection, selectedViews: { "timeline.message": "example/web-only/view" } },
      { ...selection, selectedLayout: "example/web-only/layout" },
      { ...selection, selectedReplacement: "example/web-only/replacement" },
      { ...selection, selectedEditor: "example/web-only/editor" },
      withContribution({
        kind: "view.replacement",
        localId: "view",
        order: 0,
        surface: "timeline.message",
      }),
      withContribution(malformedDeny),
      {
        ...selection,
        plugins: [{ enabled: true, release: { ...policyRelease, contributions: [malformedDeny] } }],
      },
    ];
    for (const input of invalid) {
      yield* fs.writeFileString(source, canonicalizeJson(input));
      const error = yield* Effect.flip(packFeaturePlugin(source, root, output));
      expect(error.message, JSON.stringify(input)).toBe("Invalid feature plugin selection.");
    }
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);

it.live("requires both companion variants before publishing a universal desktop selection", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const architectures of [["x64"], ["arm64"], ["arm64", "x64"]] as const) {
      const root = yield* fs.makeTempDirectoryScoped();
      const appPath = path.join(root, "app.asar");
      const resourcesPath = path.join(root, "resources");
      const dist = path.join(appPath, "apps/desktop/dist-electron");
      yield* fs.makeDirectory(dist, { recursive: true });
      const kit = yield* writeKit(root, architectures);
      const stage = stageDesktopPluginDefaults({
        appPath,
        resourcesPath,
        configured: kit.configured,
        platform: "darwin",
        arch: "universal",
      });
      const feature = path.join(resourcesPath, PACKAGED_PLUGIN_DEFAULTS_DIR, "feature");
      if (architectures.length === 1) {
        const missing = architectures[0] === "arm64" ? "x64" : "arm64";
        const error = yield* Effect.flip(stage);
        expect(error.message).toContain(`No companion variant supports darwin/${missing}`);
        expect(yield* fs.exists(path.join(feature, "selection.json"))).toBe(false);
        expect(yield* fs.exists(path.join(dist, packagedPluginPinFile("feature")))).toBe(false);
        continue;
      }
      expect(yield* stage).toBe(true);
      yield* fs.remove(kit.companion, { recursive: true });
      for (const variant of kit.variants) {
        const resource = path.join(
          feature,
          "installed",
          variant.inventorySha256,
          "files/resources/release/data.txt",
        );
        expect(yield* fs.readFileString(resource)).toBe(variant.architecture);
      }
    }
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live(
  "restores the verified packaged selection on a fresh desktop and preserves override precedence",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const resourcesPath = path.join(root, "resources");
      const appPath = path.join(resourcesPath, "app.asar");
      const dirname = path.join(appPath, "apps/desktop/dist-electron");
      yield* fs.makeDirectory(dirname, { recursive: true });
      const kit = yield* writeKit(root);
      const input = { appPath, resourcesPath, platform: "darwin", arch: "arm64" } as const;
      const stage = (configured: string) => stageDesktopPluginDefaults({ ...input, configured });
      expect(yield* stage("{}")).toBe(false);
      expect(yield* Effect.isFailure(stage(kit.configured.replace(kit.pin, "f".repeat(64))))).toBe(
        true,
      );
      // Each packaging attempt owns a fresh staging directory.
      yield* fs.remove(path.join(resourcesPath, PACKAGED_PLUGIN_DEFAULTS_DIR), { recursive: true });
      expect(yield* stage(kit.configured)).toBe(true);
      yield* fs.remove(kit.uiSource, { recursive: true });
      yield* fs.remove(kit.companion, { recursive: true });

      const desktop = (env: NodeJS.ProcessEnv = {}, isPackaged = true) =>
        DesktopEnvironment.layer({
          ...input,
          dirname,
          homeDirectory: path.join(root, "home"),
          processArch: "arm64",
          isPackaged,
          appVersion: "0.1.16",
          runningUnderArm64Translation: false,
        }).pipe(Layer.provide(DesktopConfig.layerTest(env)));
      const startup = (env: NodeJS.ProcessEnv = {}, isPackaged = true) =>
        Effect.gen(function* () {
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          const activation = yield* environment.featureActivation.pipe(Effect.result);
          const policy = yield* PreviewOriginPolicy.PreviewOriginPolicy;
          return { environment, activation, policy };
        }).pipe(
          Effect.provide(
            PreviewOriginPolicy.layer.pipe(Layer.provideMerge(desktop(env, isPackaged))),
          ),
          Effect.provideService(HostProcess.Environment, env),
        );

      const first = yield* startup();
      expect(first.policy.denies(deniedOrigin)).toBe(true);
      expect(first.policy.denies(webOnlyOrigin)).toBe(true);
      expect(first.policy.denies(overrideOrigin)).toBe(false);
      const fresh = yield* startup();
      expect(fresh.policy.denies(deniedOrigin)).toBe(true);
      const { stateDir, packagedPluginDefaults } = fresh.environment;
      const installed = yield* readFeatureInstallation(stateDir, "none", packagedPluginDefaults);
      expect(
        projectBrowserFeatures(installed!.selection).plugins.map(({ release }) => release.pluginId),
      ).toEqual(["example/web-only", policyRelease.pluginId]);
      expect(installed?.webFiles.has(kit.webEntry)).toBe(true);
      expect(
        [...installed!.nodeFiles.values()].some(
          (bytes) => new TextDecoder().decode(bytes) === "module.exports = 'node';",
        ),
      ).toBe(true);
      expect(yield* fs.exists(stateDir)).toBe(false);

      const override = canonicalizeJson({
        format: 1,
        plugins: [
          {
            enabled: true,
            release: {
              ...policyRelease,
              contributions: [{ ...policyRelease.contributions[0], origins: [overrideOrigin] }],
            },
          },
        ],
      });
      const explicit = yield* startup({ T3CODE_FEATURE_PLUGINS: override });
      expect(explicit.policy.denies(deniedOrigin)).toBe(false);
      expect(explicit.policy.denies(overrideOrigin)).toBe(true);
      expect((yield* startup({ T3CODE_FEATURE_PLUGINS: "" })).policy.denies(deniedOrigin)).toBe(
        false,
      );
      expect((yield* startup({}, false)).policy.denies(deniedOrigin)).toBe(false);

      const activeRoot = yield* featureInstallationRoot(stateDir);
      const packagedFeature = path.join(resourcesPath, PACKAGED_PLUGIN_DEFAULTS_DIR, "feature");
      const selectionFile = path.join(packagedFeature, "selection.json");
      yield* fs.copy(packagedFeature, activeRoot);
      const activation = yield* encodeFeatureActivation(
        { format: 2, enabled: false, lockSha256: kit.pin },
        undefined,
      );
      const activationFile = path.join(activeRoot, "activation.json");
      yield* fs.writeFileString(activationFile, activation);
      expect((yield* startup()).policy.denies(deniedOrigin)).toBe(false);
      yield* fs.writeFileString(activationFile, "{");
      expect((yield* startup()).policy.unavailable).toBe(true);
      yield* fs.remove(activeRoot, { recursive: true });

      const artifactFolder = path.join(
        packagedFeature,
        "installed",
        kit.webEntry.split("/")[3]!,
        "files/web",
      );
      yield* fs.remove(path.join(artifactFolder, "entry.js"));
      expect((yield* startup()).policy.denies(deniedOrigin)).toBe(true);
      const incomplete = yield* readFeatureInstallation(stateDir, "none", packagedPluginDefaults);
      expect(incomplete?.webFiles.has(kit.webEntry)).toBe(false);
      expect(incomplete?.unavailable.map(({ pluginId }) => pluginId)).toEqual([
        policyRelease.pluginId,
      ]);

      yield* fs.remove(selectionFile);
      expect((yield* startup()).policy.unavailable).toBe(true);
      yield* fs.writeFileString(selectionFile, "{}");
      expect((yield* startup()).policy.unavailable).toBe(true);
      expect((yield* startup({ T3CODE_FEATURE_PLUGINS: "" })).policy.unavailable).toBe(false);
      yield* fs.remove(path.join(dirname, packagedPluginPinFile("feature")));
      expect((yield* startup()).policy.denies(deniedOrigin)).toBe(false);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "darwin"),
      Effect.provideService(HostProcess.Architecture, "arm64"),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
);
