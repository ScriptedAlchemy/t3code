import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "effect-rstest";
import type { ProviderInstallPointer } from "@t3tools/contracts/desktopBootstrap";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { NodeApiVersion } from "@t3tools/plugin-api/feature-installation";
import {
  WEB_INSTALLED_PREFIX,
  encodeProviderActivation,
  featureInstallationRoot,
  providerInstallationRoot,
  readFeatureInstallation,
} from "@t3tools/plugin-api/installation";
import { resolveRemoteProviderRelease } from "@t3tools/plugin-api/release";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { installer, writeCompanion } from "./featureCompanionFixture.ts";
import * as ProviderPluginInstaller from "./ProviderPluginInstaller.ts";

const source = "https://plugins.example.test/provider/release.json";
const driverKind = ProviderDriverKind.make("isolationFixtureProvider");
const release = resolveRemoteProviderRelease(
  {
    format: 1,
    pluginId: "example/provider",
    releaseId: "provider-v1",
    ...providerHostCompatibility,
    providers: [{ localId: "fixture", driverKind, driverOrder: 50 }],
    artifacts: {
      node: { entry: "node/mf-manifest.json", expose: "./provider" },
      web: { entry: "web/mf-manifest.json", expose: "./provider" },
    },
  },
  source,
);
const providerPointer: ProviderInstallPointer = {
  format: 2,
  remotes: [{ source, release, enabled: true }],
};

const readFeatureStore = Effect.fn("test.readFeatureStore")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fs.readDirectory(root, { recursive: true });
  return yield* Effect.forEach(entries.sort(), (entry) =>
    Effect.gen(function* () {
      const absolute = path.join(root, entry);
      const { type, mode } = yield* fs.lstat(absolute);
      const bytes = type === "File" ? yield* fs.readFile(absolute) : undefined;
      return { entry, type, mode, bytes };
    }),
  );
});

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))(
  "provider installer isolation from feature companions",
  (it) => {
    it.effect.each([
      ["enabled", true],
      ["disabled", false],
    ] as const)("preserves the %s feature across provider operations", ([, enabled]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const firstSource = yield* fs.makeTempDirectoryScoped();
        const secondSource = yield* fs.makeTempDirectoryScoped();
        const first = yield* writeCompanion(firstSource, {
          hosted: true,
          releaseId: "companion-v1",
        });
        const second = yield* writeCompanion(secondSource, {
          hosted: true,
          releaseId: "companion-v2",
        });
        const feature = yield* installer(stateDir);
        yield* feature.enable(firstSource, first.pin);
        yield* feature.enable(secondSource, second.pin);
        if (!enabled) yield* feature.disable();

        const featureRoot = yield* featureInstallationRoot(stateDir);
        const activationPath = path.join(featureRoot, "activation.json");
        const featureActivation = yield* fs.readFileString(activationPath);
        expect(JSON.parse(featureActivation)).toEqual({
          format: 1,
          active: { format: 2, lockSha256: second.pin, enabled },
          previous: { format: 2, lockSha256: enabled ? first.pin : second.pin, enabled: true },
        });
        const featureStore = yield* readFeatureStore(featureRoot);
        const files = featureStore.filter(({ type }) => type === "File").map(({ entry }) => entry);
        for (const { pin, inventorySha256 } of [first, second]) {
          const artifact = path.join("installed", inventorySha256);
          expect(files).toEqual(
            expect.arrayContaining([
              path.join("locks", pin + ".json"),
              path.join(artifact, "inventory.json"),
              path.join(artifact, "files", "node", "remoteEntry.js"),
              path.join(artifact, "files", "web", "remoteEntry.js"),
            ]),
          );
        }
        const featureStatus = yield* feature.status();
        expect(featureStatus).toMatchObject({
          canRollback: true,
          lockSha256: second.pin,
          plugins: [{ enabled, release: { releaseId: "companion-v2" } }],
          unavailable: [],
        });

        const prefix = WEB_INSTALLED_PREFIX + second.inventorySha256;
        const assertFeatureUnchanged = Effect.fn("test.assertFeatureUnchanged")(function* () {
          expect(yield* readFeatureStore(featureRoot)).toEqual(featureStore);
          expect(yield* feature.status()).toEqual(featureStatus);
          const installation = yield* readFeatureInstallation(stateDir);
          expect(installation).toBeDefined();
          expect(Array.from(installation?.webFiles.keys() ?? []).sort()).toEqual(
            enabled ? [prefix + "/web/mf-manifest.json", prefix + "/web/remoteEntry.js"] : [],
          );
          expect(Array.from(installation?.nodeFiles.keys() ?? []).sort()).toEqual(
            enabled ? [prefix + "/node/mf-manifest.json", prefix + "/node/remoteEntry.js"] : [],
          );
        });
        yield* assertFeatureUnchanged();

        const provider = yield* ProviderPluginInstaller.ProviderPluginInstaller.pipe(
          Effect.provide(ProviderPluginInstaller.layer(stateDir)),
        );
        expect(yield* provider.status()).toBeUndefined();
        expect((yield* provider.disable().pipe(Effect.flip)).message).toBe(
          "No provider installation to disable.",
        );
        yield* assertFeatureUnchanged();

        const providerRoot = yield* providerInstallationRoot(stateDir);
        yield* fs.makeDirectory(providerRoot, { recursive: true });
        yield* fs.writeFileString(
          path.join(providerRoot, "activation.json"),
          yield* encodeProviderActivation(providerPointer, undefined),
        );
        yield* assertFeatureUnchanged();
        expect(yield* provider.manage({ action: "status" })).toEqual({
          canRollback: false,
          overridden: false,
          plugins: [
            {
              pluginId: release.pluginId,
              releaseId: release.releaseId,
              enabled: true,
              origin: new URL(source).origin,
            },
          ],
        });
        yield* assertFeatureUnchanged();

        expect((yield* provider.rollback().pipe(Effect.flip)).message).toBe(
          "No previous provider installation to restore.",
        );
        yield* assertFeatureUnchanged();

        const abandoned = path.join(providerRoot, "installed", ".install-interrupted");
        yield* fs.makeDirectory(abandoned, { recursive: true });
        expect(yield* provider.manage({ action: "disable" })).toMatchObject({
          canRollback: true,
          plugins: [{ pluginId: release.pluginId, enabled: false }],
        });
        expect(yield* fs.exists(abandoned)).toBe(false);
        yield* assertFeatureUnchanged();

        const ownersPath = path.join(stateDir, "provider-plugin-owners.json");
        yield* fs.writeFileString(
          ownersPath,
          JSON.stringify([{ pluginId: "example/other", localId: "fixture", driverKind }]),
        );
        expect(yield* provider.manage({ action: "rollback" }).pipe(Effect.flip)).toMatchObject({
          message: "Cannot roll back provider installation.",
          cause: { stage: "ownership" },
        });
        yield* assertFeatureUnchanged();
        expect((yield* provider.status())?.plugins[0]?.enabled).toBe(false);

        yield* fs.remove(ownersPath);
        expect(yield* provider.rollback()).toMatchObject({
          canRollback: true,
          plugins: [{ enabled: true, release }],
          unavailable: [],
        });
        yield* assertFeatureUnchanged();
      }).pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Architecture, "arm64"),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(NodeApiVersion, 10),
        Effect.scoped,
      ),
    );
  },
);
