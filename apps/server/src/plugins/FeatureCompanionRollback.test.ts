import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { installer, writeCompanion } from "./featureCompanionFixture.ts";

const pointer = (lockSha256: string, enabled = true) => ({ format: 2, lockSha256, enabled });

const enabledPair = Effect.fn("test.enabledPair")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const firstSource = yield* fs.makeTempDirectoryScoped();
  const secondSource = yield* fs.makeTempDirectoryScoped();
  const stateDir = yield* fs.makeTempDirectoryScoped();
  const first = yield* writeCompanion(firstSource, { hosted: true });
  const second = yield* writeCompanion(secondSource, { hosted: true, releaseId: "companion-v2" });
  const service = yield* installer(stateDir);
  yield* service.enable(firstSource, first.pin);
  yield* service.enable(secondSource, second.pin);
  const root = path.join(stateDir, "feature-artifacts");
  const activationPath = path.join(root, "activation.json");
  const readActivation = fs.readFileString(activationPath);
  const installedFile = (inventorySha256: string, file: string) =>
    path.join(root, "installed", inventorySha256, "files", file);
  return {
    service,
    root,
    first: { ...first, source: firstSource },
    second: { ...second, source: secondSource },
    readActivation,
    installedFile,
  };
});

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))(
  "feature companion rollback",
  (it) => {
    describe("rollback", () => {
      it.effect("swaps the active and previous companion releases in both directions", () =>
        Effect.gen(function* () {
          const { service, first, second, readActivation } = yield* enabledPair();
          expect(JSON.parse(yield* readActivation)).toEqual({
            format: 1,
            active: pointer(second.pin),
            previous: pointer(first.pin),
          });

          const restored = yield* service.rollback();
          expect(restored).toMatchObject({ canRollback: true, lockSha256: first.pin });
          expect(restored.unavailable).toEqual([]);
          expect(
            restored.plugins.map(({ enabled, release }) => [enabled, release.releaseId]),
          ).toEqual([[true, "companion-v1"]]);
          expect(JSON.parse(yield* readActivation)).toEqual({
            format: 1,
            active: pointer(first.pin),
            previous: pointer(second.pin),
          });
          expect(yield* service.status()).toEqual(restored);

          const forward = yield* service.rollback();
          expect(forward).toMatchObject({ canRollback: true, lockSha256: second.pin });
          expect(JSON.parse(yield* readActivation)).toEqual({
            format: 1,
            active: pointer(second.pin),
            previous: pointer(first.pin),
          });
        }).pipe(Effect.scoped),
      );

      it.effect("re-enables the same release after disable", () =>
        Effect.gen(function* () {
          const { service, second, readActivation } = yield* enabledPair();
          const disabled = yield* service.disable();
          expect(disabled.plugins.map(({ enabled }) => enabled)).toEqual([false]);
          expect(JSON.parse(yield* readActivation)).toMatchObject({
            active: pointer(second.pin, false),
            previous: pointer(second.pin),
          });

          const restored = yield* service.rollback();
          expect(restored).toMatchObject({ canRollback: true, lockSha256: second.pin });
          expect(restored.plugins.map(({ enabled }) => enabled)).toEqual([true]);
          expect(JSON.parse(yield* readActivation)).toEqual({
            format: 1,
            active: pointer(second.pin),
            previous: pointer(second.pin, false),
          });
        }).pipe(Effect.scoped),
      );

      it.effect.each([
        ["a modified file", "file", "Artifact file size or SHA-256 differs from inventory."],
        ["an undeclared file", "extra", "Artifact contains an undeclared entry."],
        ["a tampered lock", "lock", "Companion manifest SHA-256 differs from the trusted pin."],
        ["a missing lock", "missing-lock", "Invalid feature selection or lock."],
      ] as const)(
        "refuses to restore a previous release with %s and keeps both pointers",
        ([, fault, problem]) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const { service, root, first, second, readActivation, installedFile } =
              yield* enabledPair();
            const before = yield* readActivation;
            const statusBefore = yield* service.status();
            const lock = path.join(root, "locks", first.pin + ".json");
            if (fault === "file") {
              const file = installedFile(first.inventorySha256, "web/remoteEntry.js");
              yield* fs.chmod(file, 0o644);
              yield* fs.writeFileString(file, "self.ui = {}");
            }
            if (fault === "extra") {
              yield* fs.writeFileString(installedFile(first.inventorySha256, "web/x.js"), "");
            }
            if (fault === "lock") yield* fs.writeFileString(lock, "{}");
            if (fault === "missing-lock") yield* fs.remove(lock);

            const failure = yield* service.rollback().pipe(Effect.flip);
            expect(failure._tag).toBe("ProviderInstallationError");
            expect(failure.message).toBe(problem);
            expect(yield* readActivation).toBe(before);
            const statusAfter = yield* service.status();
            expect(statusAfter).toEqual(statusBefore);
            expect(statusAfter).toMatchObject({ lockSha256: second.pin, unavailable: [] });

            // Restaging the previous release from its pinned source repairs the cache, and the
            // preserved pointer then restores.
            yield* service.stage(first.source, first.pin);
            expect(yield* service.rollback()).toMatchObject({
              lockSha256: first.pin,
              unavailable: [],
            });
          }).pipe(Effect.scoped),
      );

      it.effect("rolls away from a damaged active release but will not restore it", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { service, first, second, readActivation, installedFile } = yield* enabledPair();
          const file = installedFile(second.inventorySha256, "node/remoteEntry.js");
          yield* fs.chmod(file, 0o644);
          // Same length as the original, so only the SHA-256 check can catch it.
          yield* fs.writeFileString(file, "module.exports = [];");

          const damaged = yield* service.status();
          expect(damaged).toMatchObject({ lockSha256: second.pin, canRollback: true });
          expect(damaged?.unavailable).toEqual([
            {
              pluginId: "example/companion",
              reason: "Artifact file size or SHA-256 differs from inventory.",
            },
          ]);
          expect(damaged?.plugins.map(({ enabled }) => enabled)).toEqual([false]);

          const restored = yield* service.rollback();
          expect(restored).toMatchObject({ lockSha256: first.pin, unavailable: [] });
          const afterRollback = yield* readActivation;
          expect(JSON.parse(afterRollback)).toEqual({
            format: 1,
            active: pointer(first.pin),
            previous: pointer(second.pin),
          });

          const failure = yield* service.rollback().pipe(Effect.flip);
          expect(failure.message).toBe("Artifact file size or SHA-256 differs from inventory.");
          expect(yield* readActivation).toBe(afterRollback);
          expect(yield* service.status()).toEqual(restored);
        }).pipe(Effect.scoped),
      );
    });
  },
);
