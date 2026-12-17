import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { prepareArtifactSelection } from "@t3tools/plugin-api/artifact-selection";
import { canonicalArtifactJson, type PluginArtifactLock } from "@t3tools/plugin-api/artifacts";
import { browserHostPolicy } from "@t3tools/plugin-api/browser-host-policy";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopPluginSelection from "./DesktopPluginSelection.ts";

it.effect("restores packaged preview origin policy before creating the desktop engines", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const crypto = yield* Digest.Digest;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-selection-" });
    const artifacts = path.join(root, "plugin-artifacts");
    yield* fs.makeDirectory(artifacts);
    const release = {
      format: 1,
      pluginId: "example/browser-policy",
      releaseId: "v1",
      hostApiVersion: "1",
      reactVersion: "19.3.0",
      contributions: [
        {
          localId: "deny",
          kind: "browser.navigation.deny",
          order: 0,
          origins: ["https://denied.example.test"],
        },
      ],
      artifacts: { web: { entry: "/federation/policy/mf-manifest.json", expose: "./ui" } },
    };
    const lock: PluginArtifactLock = {
      format: 1,
      plugins: [
        {
          pluginId: release.pluginId,
          releaseId: release.releaseId,
          descriptorSha256: Hex.encode(
            yield* crypto.digest(
              Digest.sha256,
              new TextEncoder().encode(canonicalArtifactJson(release)),
            ),
          ),
          inventorySha256: "a".repeat(64),
        },
      ],
    };
    const selected = yield* prepareArtifactSelection(
      {
        T3CODE_UI_PLUGINS: canonicalArtifactJson({
          format: 1,
          plugins: [{ enabled: true, release }],
        }),
      },
      lock,
    );
    yield* fs.writeFileString(path.join(artifacts, "lock.json"), canonicalArtifactJson(lock));
    yield* fs.writeFileString(
      path.join(artifacts, "selection.json"),
      canonicalArtifactJson(selected),
    );

    const selectedEnvironment = DesktopPluginSelection.selectedEnvironment.pipe(
      Effect.provide(
        DesktopPluginSelection.layer.pipe(
          Layer.provide(
            DesktopEnvironment.layer({
              dirname: path.join(root, "app"),
              homeDirectory: root,
              platform: "darwin",
              processArch: "arm64",
              appVersion: "0.0.22",
              appPath: path.join(root, "app.asar"),
              isPackaged: true,
              resourcesPath: root,
              runningUnderArm64Translation: false,
            }).pipe(Layer.provide(DesktopConfig.layerTest({}))),
          ),
        ),
      ),
    );
    const clean = yield* selectedEnvironment.pipe(
      Effect.provideService(HostProcess.Environment, {}),
    );
    assert.isTrue(browserHostPolicy(clean).denies("https://denied.example.test/path"));
    assert.isFalse(browserHostPolicy(clean).denies("https://allowed.example.test/path"));
    const disabled = yield* selectedEnvironment.pipe(
      Effect.provideService(HostProcess.Environment, {
        T3CODE_UI_PLUGINS: "",
      }),
    );
    assert.isFalse(browserHostPolicy(disabled).denies("https://denied.example.test/path"));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped),
);
