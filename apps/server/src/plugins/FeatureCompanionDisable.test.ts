import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "effect-rstest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { NodeApiVersion } from "@t3tools/plugin-api/feature-installation";
import {
  encodeProviderActivation,
  PACKAGED_PLUGIN_DEFAULTS_DIR,
  packagedPluginPinFile,
  providerInstallationRoot,
  readFeatureInstallation,
  readProviderInstallation,
} from "@t3tools/plugin-api/installation";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { installer, writeCompanion } from "./featureCompanionFixture.ts";
import * as FeatureRuntime from "./FeatureRuntime.ts";

const onHost = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provideService(HostProcess.Architecture, "arm64"),
    Effect.provideService(NodeApiVersion, 10),
  );

/** What the desktop host serves from the active feature selection. */
const exposed = (stateDir: string) =>
  onHost(readFeatureInstallation(stateDir)).pipe(
    Effect.map((installation) => ({
      web: [...(installation?.webFiles.keys() ?? [])].toSorted(),
      node: [...(installation?.nodeFiles.keys() ?? [])].toSorted(),
    })),
  );

const featureState = Effect.fn("test.featureState")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bytes = yield* fs.readFileString(
    path.join(stateDir, "feature-artifacts", "activation.json"),
  );
  return { bytes, activation: JSON.parse(bytes) as { active: unknown; previous?: unknown } };
});

const pointer = (lockSha256: string, enabled: boolean) => ({ format: 2, lockSha256, enabled });

const identities = (status: {
  readonly plugins: ReadonlyArray<{
    readonly enabled: boolean;
    readonly release: { readonly pluginId: string; readonly releaseId: string };
  }>;
}) =>
  status.plugins.map(({ enabled, release }) => ({
    enabled,
    pluginId: release.pluginId,
    releaseId: release.releaseId,
  }));

/** A separate provider selection the host can verify offline: one remote release snapshot. */
const writeProviderSelection = Effect.fn("test.writeProviderSelection")(function* (
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const source = "https://plugins.example.test/provider/v1/mf-manifest.json";
  const release = (releaseId: string) => ({
    format: 1,
    pluginId: "example/provider",
    releaseId,
    ...providerHostCompatibility,
    providers: [
      {
        localId: "fixture",
        driverKind: ProviderDriverKind.make("fixtureProvider"),
        driverOrder: 50,
      },
    ],
    artifacts: {
      node: { entry: source, expose: "./provider" },
      web: { entry: "/federation/provider/v1/mf-manifest.json", expose: "./provider" },
    },
  });
  const remote = (releaseId: string, enabled: boolean) => ({
    format: 2 as const,
    remotes: [{ source, enabled, release: release(releaseId) }],
  });
  const root = yield* providerInstallationRoot(stateDir);
  yield* fs.makeDirectory(root, { recursive: true });
  const activationPath = path.join(root, "activation.json");
  yield* fs.writeFileString(
    activationPath,
    yield* encodeProviderActivation(remote("fixture-v2", true), remote("fixture-v1", false)),
  );
  const snapshot = Effect.gen(function* () {
    const installation = yield* readProviderInstallation(stateDir);
    return {
      bytes: yield* fs.readFileString(activationPath),
      plugins: installation?.selection.plugins.map(({ enabled, release }) => ({
        enabled,
        pluginId: release.pluginId,
        releaseId: release.releaseId,
      })),
    };
  });
  const before = yield* snapshot;
  expect(before.plugins).toEqual([
    { enabled: true, pluginId: "example/provider", releaseId: "fixture-v2" },
  ]);
  return { before, snapshot };
});

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))(
  "feature companion disable",
  (it) => {
    describe("disable", () => {
      it.effect("withdraws every installed file from runtime exposure and keeps the cache", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const source = yield* fs.makeTempDirectoryScoped();
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const { pin, inventorySha256 } = yield* writeCompanion(source, { hosted: true });
          const service = yield* installer(stateDir);
          const installed = yield* service.enable(source, pin);
          expect(installed.canRollback).toBe(false);
          expect(installed.plugins.map(({ enabled }) => enabled)).toEqual([true]);
          const live = yield* exposed(stateDir);
          const prefix = `/federation/installed/${inventorySha256}/`;
          expect(live.web.length).toBeGreaterThan(0);
          expect(live.node.length).toBeGreaterThan(0);
          expect([...live.web, ...live.node].every((file) => file.startsWith(prefix))).toBe(true);

          const disabled = yield* service.disable();
          expect(disabled).toMatchObject({
            canRollback: true,
            lockSha256: installed.lockSha256,
            unavailable: [],
          });
          expect(identities(disabled)).toEqual(
            identities(installed).map((plugin) => ({ ...plugin, enabled: false })),
          );
          expect(yield* service.status()).toEqual(disabled);
          expect(yield* exposed(stateDir)).toEqual({ web: [], node: [] });
          expect((yield* featureState(stateDir)).activation).toEqual({
            format: 1,
            active: pointer(pin, false),
            previous: pointer(pin, true),
          });
          // Disabling hides the release; it does not discard the verified cache.
          const root = path.join(stateDir, "feature-artifacts");
          expect(yield* fs.exists(path.join(root, "installed", inventorySha256))).toBe(true);
          expect(yield* fs.exists(path.join(root, "locks", `${pin}.json`))).toBe(true);
        }).pipe(Effect.scoped),
      );

      it.effect("moves a saved pstack opt-out to the plugin selection once", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const source = yield* fs.makeTempDirectoryScoped();
          const otherSource = yield* fs.makeTempDirectoryScoped();
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const settingsPath = path.join(stateDir, "settings.json");
          const updateSource = yield* fs.makeTempDirectoryScoped();
          const pstack = yield* writeCompanion(source, { hosted: true, pluginId: "t3/pstack" });
          const update = yield* writeCompanion(updateSource, {
            hosted: true,
            pluginId: "t3/pstack",
            releaseId: "companion-v2",
          });
          const other = yield* writeCompanion(otherSource, { hosted: true });
          const service = yield* installer(stateDir);
          yield* service.enable(source, pstack.pin);
          yield* service.enable(otherSource, other.pin);
          // The CLI can update pstack before the new server first starts.
          yield* service.enable(updateSource, update.pin);
          yield* fs.writeFileString(
            settingsPath,
            JSON.stringify({ pstackEnabled: false, defaultAutoPull: true }),
          );

          const migrated = yield* service.migratePstackOptOut(settingsPath);
          const installation = yield* onHost(readFeatureInstallation(stateDir, migrated));
          expect(
            installation?.selection.plugins.map(({ enabled, release }) => [
              release.pluginId,
              enabled,
            ]),
          ).toEqual([
            ["t3/pstack", false],
            [other.pluginId, true],
          ]);
          expect(JSON.parse(yield* fs.readFileString(settingsPath))).toEqual({
            defaultAutoPull: true,
          });

          for (const releaseId of [pstack.releaseId, update.releaseId]) {
            expect(identities(yield* service.rollback())).toEqual([
              { enabled: false, pluginId: "t3/pstack", releaseId },
              { enabled: true, pluginId: other.pluginId, releaseId: other.releaseId },
            ]);
          }

          yield* service.enableInstalled(pstack.pluginId);
          expect(yield* service.migratePstackOptOut(settingsPath)).toBeUndefined();
          expect((yield* service.status())?.plugins.every(({ enabled }) => enabled)).toBe(true);
        }).pipe(Effect.scoped),
      );

      it.effect(
        "starts without plugins and keeps a pstack opt-out when the selection is unreadable",
        () =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const home = yield* fs.makeTempDirectoryScoped();
            const source = yield* fs.makeTempDirectoryScoped();
            const updateSource = yield* fs.makeTempDirectoryScoped();
            const otherSource = yield* fs.makeTempDirectoryScoped();
            const pstack = yield* writeCompanion(source, { hosted: true, pluginId: "t3/pstack" });
            const update = yield* writeCompanion(updateSource, {
              hosted: true,
              pluginId: "t3/pstack",
              releaseId: "companion-v2",
            });
            const other = yield* writeCompanion(otherSource, { hosted: true });
            const config = yield* ServerConfig.ServerConfig.pipe(
              Effect.provide(ServerConfig.layerTest(home, path.join(home, "state"))),
            );
            const service = yield* installer(config.stateDir);
            yield* service.enable(otherSource, other.pin);
            yield* service.enable(source, pstack.pin);
            yield* service.enable(updateSource, update.pin);
            const settings = JSON.stringify({ pstackEnabled: false });
            yield* fs.writeFileString(config.settingsPath, settings);
            const start = FeatureRuntime.InstalledFeatures.pipe(
              Effect.provide(FeatureRuntime.layerInstalled),
              Effect.provideService(ServerConfig.ServerConfig, config),
              Effect.provideService(HostProcess.Environment, {}),
              onHost,
              Effect.map((installation) => installation && identities(installation.selection)),
            );
            const locks = path.join(config.stateDir, "feature-artifacts", "locks");
            yield* fs.rename(locks, `${locks}-hidden`);
            expect(yield* start).toBeUndefined();
            expect(yield* fs.readFileString(config.settingsPath)).toBe(settings);

            // The next settings save drops the retired key, before the files can be read again.
            yield* fs.writeFileString(config.settingsPath, "{}");
            expect(yield* start).toBeUndefined();
            yield* fs.rename(`${locks}-hidden`, locks);

            const selected = (releaseId: string, enabled: boolean) => [
              { enabled: true, pluginId: other.pluginId, releaseId: other.releaseId },
              { enabled, pluginId: "t3/pstack", releaseId },
            ];
            expect(yield* start).toEqual(selected(update.releaseId, false));
            for (const releaseId of [pstack.releaseId, update.releaseId]) {
              yield* service.rollback();
              expect(yield* start).toEqual(selected(releaseId, false));
            }

            yield* service.enableInstalled("t3/pstack");
            expect(yield* start).toEqual(selected(update.releaseId, true));
            expect(yield* start).toEqual(selected(update.releaseId, true));
          }).pipe(Effect.scoped),
      );

      it.effect.each([
        { state: "packaged defaults", defaultsAtUpgrade: true, otherInstalled: false },
        {
          state: "no plugin until a later update",
          defaultsAtUpgrade: false,
          otherInstalled: false,
        },
        { state: "only another plugin", defaultsAtUpgrade: true, otherInstalled: true },
      ])("keeps a pstack opt-out saved with $state", ({ defaultsAtUpgrade, otherInstalled }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const digest = yield* Digest.Digest;
          const home = yield* fs.makeTempDirectoryScoped();
          const [source, otherSource, build, appPath, resourcesPath] = yield* Effect.all(
            Array.from({ length: 5 }, () => fs.makeTempDirectoryScoped()),
          );
          const pstack = yield* writeCompanion(source!, { hosted: true, pluginId: "t3/pstack" });
          const other = yield* writeCompanion(otherSource!, { hosted: true });

          const packager = yield* installer(build!);
          yield* packager.enable(source!, pstack.pin);
          yield* packager.enable(otherSource!, other.pin);
          const selection = new TextEncoder().encode(
            JSON.stringify((yield* featureState(build!)).activation.active),
          );
          const packaged = path.join(resourcesPath!, PACKAGED_PLUGIN_DEFAULTS_DIR, "feature");
          yield* fs.makeDirectory(path.dirname(packaged), { recursive: true });
          yield* fs.rename(path.join(build!, "feature-artifacts"), packaged);
          yield* fs.writeFile(path.join(packaged, "selection.json"), selection);
          const pinDirectory = path.join(appPath!, "apps/desktop/dist-electron");
          yield* fs.makeDirectory(pinDirectory, { recursive: true });
          yield* fs.writeFileString(
            path.join(pinDirectory, packagedPluginPinFile("feature")),
            yield* digest.digestHex(Digest.sha256, selection),
          );

          const config = yield* ServerConfig.ServerConfig.pipe(
            Effect.provide(ServerConfig.layerTest(home, path.join(home, "state"))),
          );
          const start = (withDefaults = true) =>
            FeatureRuntime.InstalledFeatures.pipe(
              Effect.provide(FeatureRuntime.layerInstalled),
              Effect.provideService(ServerConfig.ServerConfig, {
                ...config,
                ...(withDefaults && {
                  packagedPluginDefaults: { appPath: appPath!, resourcesPath: resourcesPath! },
                }),
              }),
              Effect.provideService(HostProcess.Environment, {}),
              onHost,
              Effect.map((installation) =>
                Object.fromEntries(
                  installation?.selection.plugins.map(({ enabled, release }) => [
                    release.pluginId,
                    enabled,
                  ]) ?? [],
                ),
              ),
            );
          const service = yield* installer(config.stateDir);
          if (otherInstalled) yield* service.enable(otherSource!, other.pin);
          yield* fs.writeFileString(
            config.settingsPath,
            JSON.stringify({ pstackEnabled: false, defaultAutoPull: true }),
          );

          const upgraded = yield* start(defaultsAtUpgrade);
          expect(upgraded["t3/pstack"] ?? false).toBe(false);
          expect(JSON.parse(yield* fs.readFileString(config.settingsPath))).toEqual({
            defaultAutoPull: true,
          });
          // Uninstalling the last plugin brings the packaged defaults back.
          if (otherInstalled) yield* service.uninstall(other.pluginId);
          expect(yield* start()).toEqual({ "t3/pstack": false, [other.pluginId]: true });

          yield* service.enable(source!, pstack.pin);
          expect(yield* start()).toEqual({ "t3/pstack": true });
          expect(yield* start()).toEqual({ "t3/pstack": true });
        }).pipe(Effect.scoped),
      );

      it.effect("is idempotent and never overwrites the restoration pointer", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const first = yield* fs.makeTempDirectoryScoped();
          const second = yield* fs.makeTempDirectoryScoped();
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const v1 = yield* writeCompanion(first, { hosted: true });
          const v2 = yield* writeCompanion(second, { hosted: true, releaseId: "companion-v2" });
          const service = yield* installer(stateDir);
          yield* service.enable(first, v1.pin);
          const upgraded = yield* service.enable(second, v2.pin);
          expect((yield* featureState(stateDir)).activation.previous).toEqual(
            pointer(v1.pin, true),
          );
          const live = yield* exposed(stateDir);

          const disabled = yield* service.disable();
          const afterFirst = yield* featureState(stateDir);
          expect(afterFirst.activation).toEqual({
            format: 1,
            active: pointer(v2.pin, false),
            previous: pointer(v2.pin, true),
          });
          expect(yield* service.disable()).toEqual(disabled);
          expect((yield* featureState(stateDir)).bytes).toBe(afterFirst.bytes);
          expect(yield* exposed(stateDir)).toEqual({ web: [], node: [] });

          // The pointer disable recorded restores the exact enabled release.
          const restored = yield* service.rollback();
          expect(restored).toEqual({ ...upgraded, canRollback: true });
          expect((yield* featureState(stateDir)).activation.active).toEqual(pointer(v2.pin, true));
          expect(yield* exposed(stateDir)).toEqual(live);
        }).pipe(Effect.scoped),
      );

      it.effect("refuses to disable before any feature installation exists", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const service = yield* installer(stateDir);
          const failure = yield* service.disable().pipe(Effect.flip);
          expect(failure.message).toBe("No feature installation to disable.");
          expect(yield* service.status()).toBeUndefined();
          expect(
            yield* fs.exists(path.join(stateDir, "feature-artifacts", "activation.json")),
          ).toBe(false);
        }).pipe(Effect.scoped),
      );
    });

    describe("enable", () => {
      it.effect("re-exposes the disabled release with the status it first reported", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const source = yield* fs.makeTempDirectoryScoped();
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const { pin } = yield* writeCompanion(source, { hosted: true });
          const service = yield* installer(stateDir);
          const installed = yield* service.enable(source, pin);
          const live = yield* exposed(stateDir);
          yield* service.disable();

          const enabled = yield* service.enable(source, pin);
          expect(enabled).toEqual({ ...installed, canRollback: true });
          expect(yield* service.status()).toEqual(enabled);
          expect(yield* exposed(stateDir)).toEqual(live);
          const state = yield* featureState(stateDir);
          expect(state.activation.active).toEqual(pointer(pin, true));
          expect(state.activation.previous).toEqual(pointer(pin, false));

          // Enabling an enabled selection changes nothing, restoration metadata included.
          expect(yield* service.enable(source, pin)).toEqual(enabled);
          expect((yield* featureState(stateDir)).bytes).toBe(state.bytes);
        }).pipe(Effect.scoped),
      );

      it.effect("keeps a disabled selection hidden when enable is refused", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const source = yield* fs.makeTempDirectoryScoped();
          const stateDir = yield* fs.makeTempDirectoryScoped();
          const { pin } = yield* writeCompanion(source, { hosted: true });
          const service = yield* installer(stateDir);
          yield* service.enable(source, pin);
          const disabled = yield* service.disable();
          const before = yield* featureState(stateDir);

          const failure = yield* service.enable(source, "0".repeat(64)).pipe(Effect.flip);
          expect(failure._tag).toBe("ProviderInstallationError");
          expect((yield* featureState(stateDir)).bytes).toBe(before.bytes);
          expect(yield* service.status()).toEqual(disabled);
          expect(yield* exposed(stateDir)).toEqual({ web: [], node: [] });
        }).pipe(Effect.scoped),
      );
    });

    it.effect("leaves a separate verified provider selection untouched across mutations", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const source = yield* fs.makeTempDirectoryScoped();
        const stateDir = yield* fs.makeTempDirectoryScoped();
        const provider = yield* writeProviderSelection(stateDir);
        const { pin } = yield* writeCompanion(source, { hosted: true });
        const service = yield* installer(stateDir);
        const steps = [
          service.enable(source, pin),
          service.disable(),
          service.disable(),
          service.enable(source, pin),
          service.rollback(),
          service.enable(source, "0".repeat(64)).pipe(Effect.flip),
        ];
        for (const step of steps) {
          yield* step;
          expect(yield* provider.snapshot).toEqual(provider.before);
        }
      }).pipe(Effect.scoped),
    );
  },
);
