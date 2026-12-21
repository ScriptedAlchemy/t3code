import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { installer, writeCompanion } from "./featureCompanionFixture.ts";

const setup = Effect.fn("test.setupOfflineIntegrity")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const source = yield* fs.makeTempDirectoryScoped();
  const stateDir = yield* fs.makeTempDirectoryScoped();
  const service = yield* installer(stateDir);
  const previous = yield* writeCompanion(source, { hosted: true });
  yield* service.enable(source, previous.pin);
  const companion = yield* writeCompanion(source, { hosted: true, releaseId: "companion-v2" });
  const active = yield* service.enable(source, companion.pin);
  const root = path.join(stateDir, "feature-artifacts");
  const activation = path.join(root, "activation.json");
  const installed = path.join(root, "installed");
  const cachedWeb = path.join(installed, companion.inventorySha256, "files", "web");
  const before = yield* fs.readFile(activation);
  expect(JSON.parse(new TextDecoder().decode(before))).toMatchObject({
    active: { format: 2, lockSha256: companion.pin, enabled: true },
    previous: { format: 2, lockSha256: previous.pin, enabled: true },
  });
  return {
    fs,
    path,
    source,
    service,
    companion,
    active,
    root,
    activation,
    installed,
    cachedWeb,
    before,
  };
});

const damagedEntry = "self.ui = [];";

const damageCachedEntry = Effect.fn("test.damageCachedEntry")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.chmod(file, 0o644);
  yield* fs.writeFileString(file, damagedEntry);
  yield* fs.chmod(file, 0o444);
});

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))(
  "feature companion offline integrity",
  (it) => {
    it.effect("restores a modified cached lock without changing activation", () =>
      Effect.gen(function* () {
        const { fs, path, source, service, companion, active, root, activation, before } =
          yield* setup();
        const lock = path.join(root, "locks", companion.pin + ".json");
        const manifest = yield* fs.readFile(path.join(source, "federation-artifacts.json"));
        yield* fs.writeFileString(lock, " ", { flag: "a" });
        expect(yield* fs.readFile(lock)).not.toEqual(manifest);
        const failure = yield* service.status().pipe(Effect.flip);
        expect(failure._tag).toBe("ProviderInstallationError");
        expect(failure.message).toBe("Companion manifest SHA-256 differs from the trusted pin.");

        expect(yield* service.enable(source, companion.pin)).toEqual(active);
        expect(yield* fs.readFile(lock)).toEqual(manifest);
        expect(yield* fs.readFile(activation)).toEqual(before);
      }).pipe(Effect.scoped),
    );

    it.effect("detects a modified cached file and retains its damaged copy after repair", () =>
      Effect.gen(function* () {
        const { fs, path, source, service, companion, active, installed, cachedWeb } =
          yield* setup();
        const entry = path.join(cachedWeb, "remoteEntry.js");
        const original = yield* fs.readFile(entry);
        yield* damageCachedEntry(entry);
        const status = yield* service.status();
        expect(status?.unavailable).toEqual([
          {
            pluginId: "example/companion",
            reason: "Artifact file size or SHA-256 differs from inventory.",
          },
        ]);
        expect(status?.plugins[0]?.enabled).toBe(false);

        expect(yield* service.enable(source, companion.pin)).toEqual(active);
        expect(yield* fs.readFile(entry)).toEqual(original);
        const quarantines = (yield* fs.readDirectory(installed)).filter((name) =>
          name.startsWith(".damaged-"),
        );
        expect(quarantines).toHaveLength(1);
        for (const quarantine of quarantines) {
          const damaged = path.join(
            installed,
            quarantine,
            companion.inventorySha256,
            "files",
            "web",
            "remoteEntry.js",
          );
          expect(yield* fs.readFileString(damaged)).toBe(damagedEntry);
        }
        expect(yield* service.status()).toEqual(active);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "refuses a writable cached file with unchanged bytes and restores its pinned mode",
      () =>
        Effect.gen(function* () {
          const { fs, path, source, service, companion, active, cachedWeb } = yield* setup();
          const entry = path.join(cachedWeb, "remoteEntry.js");
          yield* fs.chmod(entry, 0o644);
          const status = yield* service.status();
          expect(status?.plugins[0]?.enabled).toBe(false);
          expect(status?.unavailable).toEqual([
            { pluginId: "example/companion", reason: "Artifact file mode differs from inventory." },
          ]);

          expect(yield* service.enable(source, companion.pin)).toEqual(active);
          expect((yield* fs.lstat(entry)).mode & 0o777).toBe(0o444);
        }).pipe(Effect.scoped),
    );

    it.effect("detects and removes an undeclared file in the installed artifact", () =>
      Effect.gen(function* () {
        const { fs, path, source, service, companion, active, cachedWeb } = yield* setup();
        const extra = path.join(cachedWeb, "undeclared.js");
        yield* fs.writeFileString(extra, "");
        const status = yield* service.status();
        expect(status?.unavailable).toEqual([
          { pluginId: "example/companion", reason: "Artifact contains an undeclared entry." },
        ]);
        expect(status?.plugins[0]?.enabled).toBe(false);

        expect(yield* service.enable(source, companion.pin)).toEqual(active);
        expect(yield* fs.exists(extra)).toBe(false);
        expect(yield* service.status()).toEqual(active);
      }).pipe(Effect.scoped),
    );

    it.effect("refuses a damaged cache offline and preserves both activation pointers", () =>
      Effect.gen(function* () {
        const { fs, path, source, service, companion, activation, cachedWeb, before } =
          yield* setup();
        yield* damageCachedEntry(path.join(cachedWeb, "remoteEntry.js"));
        yield* fs.remove(source, { recursive: true });

        const failure = yield* service.enable(source, companion.pin).pipe(Effect.flip);
        expect(failure._tag).toBe("ProviderInstallationError");
        expect(yield* fs.readFile(activation)).toEqual(before);
      }).pipe(Effect.scoped),
    );

    it.effect("refuses a damaged replacement artifact and preserves both activation pointers", () =>
      Effect.gen(function* () {
        const { fs, path, source, service, companion, activation, cachedWeb, before } =
          yield* setup();
        yield* damageCachedEntry(path.join(cachedWeb, "remoteEntry.js"));
        yield* fs.writeFileString(
          path.join(companion.artifact, "files", "web", "remoteEntry.js"),
          damagedEntry,
        );

        const failure = yield* service.enable(source, companion.pin).pipe(Effect.flip);
        expect(failure._tag).toBe("ProviderInstallationError");
        expect(failure.message).toBe("Artifact file size or SHA-256 differs from inventory.");
        expect(yield* fs.readFile(activation)).toEqual(before);
      }).pipe(Effect.scoped),
    );
  },
);
