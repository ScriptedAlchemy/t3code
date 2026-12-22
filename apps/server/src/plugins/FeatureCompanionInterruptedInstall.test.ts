import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { installer, writeCompanion } from "./featureCompanionFixture.ts";

const scratch = Effect.fn("test.scratch")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped();
  const root = path.join(stateDir, "feature-artifacts");
  return {
    stateDir,
    root,
    activation: path.join(root, "activation.json"),
    installed: path.join(root, "installed"),
    locks: path.join(root, "locks"),
  };
});

const readActivation = Effect.fn("test.readActivation")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return JSON.parse(yield* fs.readFileString(file)) as unknown;
});

const leftovers = Effect.fn("test.leftovers")(function* (directory: string, prefixes: string[]) {
  const fs = yield* FileSystem.FileSystem;
  return (yield* fs.readDirectory(directory)).filter((entry) =>
    prefixes.some((prefix) => entry.startsWith(prefix)),
  );
});

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))(
  "interrupted feature companion installation",
  (it) => {
    describe("enable", () => {
      it.effect(
        "resumes from the verified cache after staging finished but activation did not",
        () =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const source = yield* fs.makeTempDirectoryScoped();
            const profile = yield* scratch();
            const companion = yield* writeCompanion(source, { hosted: true });
            yield* (yield* installer(profile.stateDir)).stage(source, companion.pin);

            // A crash during a later copy and during the activation write leaves these behind.
            const torn = path.join(profile.installed, ".install-interrupted");
            yield* fs.makeDirectory(path.join(torn, "files"), { recursive: true });
            yield* fs.writeFileString(path.join(torn, "inventory.json"), '{"format":', {
              mode: 0o444,
            });
            const tornLock = path.join(profile.locks, ".lock-interrupted");
            yield* fs.makeDirectory(tornLock);
            const tornRepair = path.join(profile.root, ".repair-interrupted");
            yield* fs.makeDirectory(path.join(tornRepair, "installed"), { recursive: true });
            const tornWrite = path.join(profile.root, "t3-write-interrupted");
            yield* fs.makeDirectory(tornWrite);
            yield* fs.writeFileString(path.join(tornWrite, "contents.tmp"), '{"format":1,"act');
            yield* fs.remove(source, { recursive: true });

            const outside = yield* fs.makeTempDirectoryScoped();
            yield* fs.writeFileString(path.join(outside, "keep"), "");
            yield* fs.symlink(outside, path.join(profile.installed, ".install-linked"));
            yield* fs.makeDirectory(path.join(profile.installed, ".damaged-earlier"));
            yield* fs.makeDirectory(path.join(profile.installed, "unrelated"));

            // A restarted host reopens the same profile.
            const restarted = yield* installer(profile.stateDir);
            expect(yield* restarted.status()).toBeUndefined();
            expect(yield* fs.exists(profile.activation)).toBe(false);

            // Without the activation lock, a stage may belong to a live install.
            const heldLock = profile.activation + ".selection-lock";
            yield* fs.makeDirectory(path.join(heldLock, "unknown-owner"), { recursive: true });
            yield* restarted.enable(source, companion.pin).pipe(Effect.flip);
            for (const stage of [torn, tornLock, tornRepair]) {
              expect(yield* fs.exists(stage)).toBe(true);
            }
            yield* fs.remove(heldLock, { recursive: true });

            const enabled = yield* restarted.enable(source, companion.pin);
            expect(enabled).toMatchObject({
              canRollback: false,
              lockSha256: companion.pin,
              unavailable: [],
            });
            expect(
              enabled.plugins.map(({ enabled, release }) => [enabled, release.releaseId]),
            ).toEqual([[true, companion.releaseId]]);
            expect(yield* readActivation(profile.activation)).toEqual({
              format: 1,
              active: { format: 2, lockSha256: companion.pin, enabled: true },
            });
            expect(yield* (yield* installer(profile.stateDir)).status()).toEqual(enabled);
            expect((yield* fs.readDirectory(profile.installed)).sort()).toEqual(
              [
                ".damaged-earlier",
                ".install-linked",
                companion.inventorySha256,
                "unrelated",
              ].sort(),
            );
            expect(yield* fs.readDirectory(outside)).toEqual(["keep"]);
            expect(yield* leftovers(profile.locks, [".lock-"])).toEqual([]);
            expect(yield* leftovers(profile.root, [".repair-"])).toEqual([]);
          }).pipe(Effect.scoped),
      );

      it.effect(
        "keeps the previous selection when an enable fails partway and recovers on retry",
        () =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const first = yield* fs.makeTempDirectoryScoped();
            const second = yield* fs.makeTempDirectoryScoped();
            const profile = yield* scratch();
            const v1 = yield* writeCompanion(first, { hosted: true });
            const v2 = yield* writeCompanion(second, { hosted: true, releaseId: "companion-v2" });
            const service = yield* installer(profile.stateDir);
            const before = yield* service.enable(first, v1.pin);
            const activationBefore = yield* fs.readFileString(profile.activation);

            // Something in the scratch profile occupies the lock path, so the artifact copy lands
            // and the lock write that follows it fails.
            const blocked = path.join(profile.locks, v2.pin + ".json");
            yield* fs.makeDirectory(blocked);
            yield* fs.writeFileString(path.join(blocked, "occupied"), "");
            const failure = yield* service.enable(second, v2.pin).pipe(Effect.flip);
            expect(failure._tag).toBe("ProviderInstallationError");

            expect(yield* fs.exists(path.join(profile.installed, v2.inventorySha256))).toBe(true);
            expect(yield* fs.readFileString(profile.activation)).toBe(activationBefore);
            expect(yield* service.status()).toEqual(before);
            expect(yield* leftovers(profile.installed, [".install-"])).toEqual([]);
            expect(yield* leftovers(profile.locks, [".lock-"])).toEqual([]);

            yield* fs.remove(blocked, { recursive: true });
            const recovered = yield* (yield* installer(profile.stateDir)).enable(second, v2.pin);
            expect(recovered).toMatchObject({
              canRollback: true,
              lockSha256: v2.pin,
              unavailable: [],
            });
            expect(recovered.plugins.map(({ enabled }) => enabled)).toEqual([true]);
            expect(yield* readActivation(profile.activation)).toEqual({
              format: 1,
              active: { format: 2, lockSha256: v2.pin, enabled: true },
              previous: { format: 2, lockSha256: v1.pin, enabled: true },
            });
            // The artifact copied before the failure verified, so the retry reused it.
            expect(yield* leftovers(profile.installed, [".damaged-", ".install-"])).toEqual([]);

            expect(yield* service.rollback()).toEqual({ ...before, canRollback: true });
          }).pipe(Effect.scoped),
      );

      it.effect("completes when an abandoned stage cannot be removed or its folder is a link", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const source = yield* fs.makeTempDirectoryScoped();
          const profile = yield* scratch();
          const companion = yield* writeCompanion(source, { hosted: true });
          const service = yield* installer(profile.stateDir);
          yield* service.enable(source, companion.pin);

          // Its files cannot be unlinked from a read-only directory.
          const stuck = path.join(profile.installed, ".install-stuck", "files");
          yield* fs.makeDirectory(stuck, { recursive: true });
          yield* fs.writeFileString(path.join(stuck, "held"), "");
          yield* Effect.acquireRelease(fs.chmod(stuck, 0o500), () =>
            fs.chmod(stuck, 0o700).pipe(Effect.ignore),
          );
          yield* service.disable(companion.pluginId);
          expect((yield* service.status())?.plugins.map(({ enabled }) => enabled)).toEqual([false]);
          yield* fs.chmod(stuck, 0o700);

          const elsewhere = path.join(yield* fs.makeTempDirectoryScoped(), "installed");
          yield* fs.rename(profile.installed, elsewhere);
          yield* fs.symlink(elsewhere, profile.installed);
          yield* service.disable(companion.pluginId);
          expect(yield* leftovers(elsewhere, [".install-"])).toEqual([".install-stuck"]);
        }).pipe(Effect.scoped),
      );

      it.effect("reports a damaged cached companion and repairs it from its source", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const source = yield* fs.makeTempDirectoryScoped();
          const missing = path.join(yield* fs.makeTempDirectoryScoped(), "unmounted");
          const profile = yield* scratch();
          const companion = yield* writeCompanion(source, { hosted: true });
          const service = yield* installer(profile.stateDir);
          const healthy = yield* service.enable(source, companion.pin);

          // A copy interrupted outside the installer truncates one installed file.
          const file = path.join(
            profile.installed,
            companion.inventorySha256,
            "files",
            "web",
            "remoteEntry.js",
          );
          yield* fs.chmod(file, 0o600);
          yield* fs.writeFileString(file, "self.ui");

          const damaged = yield* (yield* installer(profile.stateDir)).status();
          expect(damaged).toMatchObject({
            lockSha256: companion.pin,
            unavailable: [
              {
                pluginId: "example/companion",
                reason: "Artifact file size or SHA-256 differs from inventory.",
              },
            ],
          });
          expect(damaged?.plugins.map(({ enabled }) => enabled)).toEqual([false]);

          const activationBefore = yield* fs.readFileString(profile.activation);
          const offline = yield* service.enable(missing, companion.pin).pipe(Effect.flip);
          expect(offline._tag).toBe("ProviderInstallationError");
          expect(yield* fs.readFileString(profile.activation)).toBe(activationBefore);

          expect(yield* service.enable(source, companion.pin)).toEqual(healthy);
          expect(yield* fs.readFileString(file)).toBe("self.ui = {};");
          expect(yield* fs.readFileString(profile.activation)).toBe(activationBefore);
          const quarantined = yield* leftovers(profile.installed, [".damaged-"]);
          expect(quarantined).toHaveLength(1);
          expect(
            yield* fs.readFileString(
              path.join(
                profile.installed,
                quarantined[0]!,
                companion.inventorySha256,
                "files",
                "web",
                "remoteEntry.js",
              ),
            ),
          ).toBe("self.ui");
          expect(yield* (yield* installer(profile.stateDir)).status()).toEqual(healthy);
        }).pipe(Effect.scoped),
      );
    });
  },
);
