import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { canonicalizeJson } from "@t3tools/contracts";
import { NodeApiVersion } from "@t3tools/plugin-api/feature-installation";
import { FEATURE_PLUGIN_API_VERSION } from "@t3tools/plugin-api/feature-release";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import effectPackageJson from "effect/package.json" with { type: "json" };

import * as FeaturePluginInstaller from "./FeaturePluginInstaller.ts";

const encoder = new TextEncoder();
const manifest = (expose: string) =>
  JSON.stringify({
    metaData: { publicPath: "auto", remoteEntry: { name: "remoteEntry.js", path: "" } },
    shared: [],
    exposes: [{ name: expose }],
    remotes: [],
  });

const writeCompanion = Effect.fn("test.writeCompanion")(function* (
  root: string,
  options: { readonly nativeWorker?: boolean; readonly releaseId?: string } = {},
) {
  const releaseId = options.releaseId ?? "companion-v1";
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const sha = (bytes: Uint8Array) => digest.digestHex(Digest.sha256, bytes);
  const resources = "resources/release";
  const contents = new Map<string, Uint8Array>([
    ["node/mf-manifest.json", encoder.encode(manifest("feature"))],
    ["node/remoteEntry.js", encoder.encode("module.exports = {};")],
    ["web/mf-manifest.json", encoder.encode(manifest("ui"))],
    ["web/remoteEntry.js", encoder.encode("self.ui = {};")],
    [`${resources}/engine.mjs`, encoder.encode("export {};")],
  ]);
  const files = [];
  for (const [file, bytes] of contents) {
    files.push({ path: file, sha256: yield* sha(bytes), size: bytes.length, mode: 0o444 });
  }
  const inventoryBytes = encoder.encode(
    canonicalizeJson({
      format: 1,
      pluginId: "example/companion",
      releaseId,
      platforms: ["darwin"],
      architectures: ["arm64"],
      targets: { node: "node/mf-manifest.json", web: "web/mf-manifest.json", resources },
      files,
    }),
  );
  const inventorySha256 = yield* sha(inventoryBytes);
  const engine = files.find((file) => file.path.endsWith("engine.mjs"))!;
  const release = {
    format: 29,
    pluginId: "example/companion",
    releaseId,
    hostApiVersion: FEATURE_PLUGIN_API_VERSION,
    effectVersion: effectPackageJson.version,
    reactVersion: "19.2.4",
    operations: [{ localId: "project-map", version: "1", scope: "project", access: "read" }],
    contributions: [],
    artifacts: {
      node: { entry: "http://127.0.0.1:1/unavailable/mf-manifest.json", expose: "./feature" },
      web: {
        entry: `/federation/installed/${inventorySha256}/web/mf-manifest.json`,
        expose: "./ui",
      },
    },
    projectWorkers: [
      {
        localId: "project",
        version: 1,
        resources: [
          {
            localId: "engine",
            kind: options.nativeWorker ? "native-worker" : "node-worker",
            path: "engine.mjs",
            sha256: engine.sha256,
            size: engine.size,
            platforms: ["darwin"],
            architectures: ["arm64"],
            maxInputBytes: 1024,
            maxFrameBytes: 1024,
          },
        ],
      },
    ],
  };
  const artifact = path.join(root, "plugin-artifacts", "installed", inventorySha256);
  for (const [file, bytes] of contents) {
    yield* fs.makeDirectory(path.dirname(path.join(artifact, "files", file)), { recursive: true });
    yield* fs.writeFile(path.join(artifact, "files", file), bytes);
  }
  yield* fs.writeFile(path.join(artifact, "inventory.json"), inventoryBytes);
  const manifestBytes = encoder.encode(
    canonicalizeJson({
      format: 1,
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      variants: [
        { platform: "darwin", architecture: "arm64", minNapi: 8, release, inventorySha256 },
      ],
    }),
  );
  yield* fs.writeFile(path.join(root, "federation-artifacts.json"), manifestBytes);
  return { pin: yield* sha(manifestBytes), inventorySha256, artifact };
});

const installer = (stateDir: string, napi = 10) =>
  FeaturePluginInstaller.FeaturePluginInstaller.pipe(
    Effect.provide(FeaturePluginInstaller.layer(stateDir)),
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provideService(HostProcess.Architecture, "arm64"),
    Effect.provideService(NodeApiVersion, napi),
  );

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))(
  "feature companion installation",
  (it) => {
    describe("stage", () => {
      it.effect("stages the host variant idempotently without activating a plugin", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const source = yield* fs.makeTempDirectoryScoped();
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const { pin, inventorySha256 } = yield* writeCompanion(source);
          const service = yield* installer(stateDir);
          const staged = yield* service.stage(source, pin);
          expect(staged).toContain(inventorySha256);
          expect(yield* service.stage(source, pin)).toEqual(staged);
          yield* fs.remove(source, { recursive: true });
          const root = path.join(stateDir, "feature-artifacts");
          expect(
            yield* fs.readFileString(
              path.join(
                root,
                "installed",
                inventorySha256,
                "files",
                "resources",
                "release",
                "engine.mjs",
              ),
            ),
          ).toBe("export {};");
          expect(yield* fs.exists(path.join(root, "locks", pin + ".json"))).toBe(true);
          expect(yield* service.status()).toBeUndefined();
          expect(yield* fs.exists(path.join(stateDir, "plugin-artifacts"))).toBe(false);
        }).pipe(Effect.scoped),
      );

      it.effect.each([
        ["a wrong pin", "pin", "Companion manifest SHA-256 differs from the trusted pin."],
        [
          "a modified inventory",
          "inventory",
          "Inventory SHA-256 differs from the companion manifest.",
        ],
        ["a modified file", "file", "Artifact file size or SHA-256 differs from inventory."],
        ["an undeclared file", "extra", "Artifact contains an undeclared entry."],
        [
          "a worker resource with the wrong mode",
          "mode",
          "Invalid feature inventory or worker resources.",
        ],
        [
          "a host below the Node-API minimum",
          "napi",
          "No companion variant supports darwin/arm64 with Node-API 7.",
        ],
      ] as const)("refuses %s and keeps the previous selection", ([, fault, problem]) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const good = yield* fs.makeTempDirectoryScoped();
          const bad = yield* fs.makeTempDirectoryScoped();
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const previous = yield* writeCompanion(good);
          yield* (yield* installer(stateDir)).stage(good, previous.pin);
          const selectionPath = path.join(stateDir, "feature-artifacts", "activation.json");
          const before = "existing selection";
          yield* fs.writeFileString(selectionPath, before);
          const candidate = yield* writeCompanion(bad, {
            releaseId: "companion-v2",
            nativeWorker: fault === "mode",
          });
          if (fault === "inventory") {
            yield* fs.writeFileString(path.join(candidate.artifact, "inventory.json"), "{}", {
              flag: "a",
            });
          }
          if (fault === "file") {
            yield* fs.writeFileString(
              path.join(candidate.artifact, "files", "web", "remoteEntry.js"),
              "self.ui = {}",
            );
          }
          if (fault === "extra") {
            yield* fs.writeFileString(path.join(candidate.artifact, "files", "web", "x.js"), "");
          }
          const pin = fault === "pin" ? "0".repeat(64) : candidate.pin;
          const failure = yield* (yield* installer(stateDir, fault === "napi" ? 7 : 10))
            .stage(bad, pin)
            .pipe(Effect.flip);
          expect(failure.message).toBe(problem);
          expect(yield* fs.readFileString(selectionPath)).toBe(before);
        }).pipe(Effect.scoped),
      );
    });
  },
);
