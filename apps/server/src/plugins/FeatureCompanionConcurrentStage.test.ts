import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { installer, writeCompanion } from "./featureCompanionFixture.ts";

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))(
  "concurrent feature companion staging",
  (it) => {
    it.effect("keeps both releases cached and leaves the profile inactive", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const sourceV1 = yield* fs.makeTempDirectoryScoped();
        const sourceV2 = yield* fs.makeTempDirectoryScoped();
        const v1 = yield* writeCompanion(sourceV1, { hosted: true, releaseId: "companion-v1" });
        const v2 = yield* writeCompanion(sourceV2, { hosted: true, releaseId: "companion-v2" });
        const first = yield* installer(stateDir);
        const second = yield* installer(stateDir);
        expect(first).not.toBe(second);

        const messages = yield* Effect.all(
          [
            first.stage(sourceV1, v1.pin),
            second.stage(sourceV1, v1.pin),
            first.stage(sourceV2, v2.pin),
            second.stage(sourceV2, v2.pin),
          ],
          { concurrency: "unbounded" },
        );
        const messageV1 = `Staged example/companion companion-v1 (${v1.inventorySha256}). Feature activation unchanged.`;
        const messageV2 = `Staged example/companion companion-v2 (${v2.inventorySha256}). Feature activation unchanged.`;
        expect(messages).toEqual([messageV1, messageV1, messageV2, messageV2]);

        const root = path.join(stateDir, "feature-artifacts");
        const installed = path.join(root, "installed");
        const locks = path.join(root, "locks");
        const activation = path.join(root, "activation.json");
        const readRelease = Effect.fnUntraced(function* (artifactPath: string, lockPath: string) {
          return {
            lock: yield* fs.readFile(lockPath),
            inventory: yield* fs.readFile(path.join(artifactPath, "inventory.json")),
            engine: yield* fs.readFile(
              path.join(artifactPath, "files", "resources", "release", "engine.mjs"),
            ),
          };
        });
        const readCache = Effect.fnUntraced(function* () {
          return {
            installedEntries: (yield* fs.readDirectory(installed)).sort(),
            lockEntries: (yield* fs.readDirectory(locks)).sort(),
            v1: yield* readRelease(
              path.join(installed, v1.inventorySha256),
              path.join(locks, v1.pin + ".json"),
            ),
            v2: yield* readRelease(
              path.join(installed, v2.inventorySha256),
              path.join(locks, v2.pin + ".json"),
            ),
          };
        });

        expect(yield* first.status()).toBeUndefined();
        expect(yield* fs.exists(activation)).toBe(false);
        const cache = yield* readCache();
        expect(cache).toEqual({
          installedEntries: [v1.inventorySha256, v2.inventorySha256].sort(),
          lockEntries: [v1.pin + ".json", v2.pin + ".json"].sort(),
          v1: yield* readRelease(v1.artifact, path.join(sourceV1, "federation-artifacts.json")),
          v2: yield* readRelease(v2.artifact, path.join(sourceV2, "federation-artifacts.json")),
        });

        expect(yield* second.stage(sourceV1, v1.pin)).toBe(messageV1);
        expect(yield* first.stage(sourceV2, v2.pin)).toBe(messageV2);
        expect(yield* readCache()).toEqual(cache);
        expect(yield* second.status()).toBeUndefined();
        expect(yield* fs.exists(activation)).toBe(false);
      }).pipe(Effect.scoped),
    );
  },
);
