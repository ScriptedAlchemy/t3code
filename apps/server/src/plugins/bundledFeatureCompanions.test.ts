import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { Command } from "effect/cli";

import { pluginsCommand } from "../cli/plugins.ts";
import * as ServerConfig from "../config.ts";
import {
  BUNDLED_FEATURE_COMPANIONS,
  bundledCompanionSource,
  listBundledCompanions,
} from "./bundledFeatureCompanions.ts";
import { installer, onCompanionHost, writeCompanion } from "./featureCompanionFixture.ts";
import * as FeatureRuntime from "./FeatureRuntime.ts";

// Control fixture: a darwin/arm64 companion laid out the way build-cli-archive packages it.
const setup = Effect.fn("test.setupBundledCompanion")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-bundled-" }));
  const runtime = path.join(home, "runtime", "versions", "1.0.0");
  const executable = path.join(runtime, "t3");
  yield* fs.makeDirectory(runtime, { recursive: true });
  yield* fs.writeFileString(executable, "t3");
  const link = path.join(home, "bin", "t3");
  yield* fs.makeDirectory(path.dirname(link));
  yield* fs.symlink(executable, link);
  const scratch = path.join(home, "scratch");
  const companion = yield* writeCompanion(scratch);
  // Extraction can restore owner-write to files declared read-only in the inventory.
  yield* fs.chmod(path.join(companion.artifact, "files", companion.resources, "engine.mjs"), 0o644);
  const bundled = path.join(runtime, BUNDLED_FEATURE_COMPANIONS, companion.pin);
  yield* fs.makeDirectory(path.dirname(bundled), { recursive: true });
  yield* fs.rename(scratch, bundled);
  return { fs, path, home, runtime, link, bundled, companion };
});

const asExecutable =
  (link: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(HostProcess.IsExecutable, true),
      Effect.provideService(HostProcess.ExecutablePath, link),
    );

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))(
  "bundled feature companions",
  (it) => {
    it.effect("finds packaged companions only beside the real standalone executable", () =>
      Effect.gen(function* () {
        const { link, bundled, companion } = yield* setup();
        const executable = asExecutable(link);

        expect(yield* onCompanionHost(executable(listBundledCompanions()))).toEqual([
          {
            manifestSha256: companion.pin,
            pluginId: companion.pluginId,
            releaseId: companion.releaseId,
          },
        ]);
        expect(yield* executable(bundledCompanionSource(companion.pin))).toBe(bundled);

        // A development server or `node bin.ts` never looks beside its interpreter.
        expect(yield* onCompanionHost(listBundledCompanions())).toEqual([]);
        const notExecutable = yield* bundledCompanionSource(companion.pin).pipe(Effect.flip);
        expect(notExecutable.message).toBe(
          "Bundled companions require the standalone t3 executable.",
        );
        const notPin = yield* executable(bundledCompanionSource("../other")).pipe(Effect.flip);
        expect(notPin.message).toBe("Expected a trusted SHA-256 pin.");
      }).pipe(Effect.scoped),
    );

    it.effect("installs a bundled companion offline only under the operator's pin", () =>
      Effect.gen(function* () {
        const { fs, path, home, runtime, link, companion } = yield* setup();
        const executable = asExecutable(link);
        const config = yield* ServerConfig.ServerConfig.pipe(
          Effect.provide(ServerConfig.layerTest(home, path.join(home, "state"))),
        );
        const readInstalled = (environment: NodeJS.ProcessEnv) =>
          FeatureRuntime.InstalledFeatures.pipe(
            Effect.provide(FeatureRuntime.layerInstalled),
            Effect.provideService(ServerConfig.ServerConfig, config),
            Effect.provideService(HostProcess.Environment, environment),
            onCompanionHost,
          );
        const service = yield* installer(config.stateDir);

        // Adjacent files alone never select a feature.
        expect(yield* service.status()).toBeUndefined();
        expect(yield* readInstalled({})).toBeUndefined();

        const wrongPin = "0".repeat(64);
        const refused = yield* executable(bundledCompanionSource(wrongPin)).pipe(Effect.flip);
        expect(refused.message).toBe(
          "No companion with this manifest SHA-256 is packaged with this t3 executable.",
        );
        expect(yield* service.status()).toBeUndefined();

        const source = yield* executable(bundledCompanionSource(companion.pin));
        const enabled = yield* service.enable(source, companion.pin);
        expect(enabled.plugins.map(({ enabled, release }) => [release.pluginId, enabled])).toEqual([
          [companion.pluginId, true],
        ]);

        // Restart after the archive is gone: the verified copy lives in the state directory.
        yield* fs.remove(runtime, { recursive: true });
        const installed = yield* readInstalled({});
        const resourceRoot = installed?.resourceRoots.get(companion.pluginId);
        expect(resourceRoot).toBe(
          path.join(
            config.stateDir,
            "feature-artifacts",
            "installed",
            companion.inventorySha256,
            "files",
            "resources",
          ),
        );
        const engine = path.join(
          resourceRoot!,
          path.relative("resources", companion.resources),
          "engine.mjs",
        );
        expect(yield* fs.readFileString(engine)).toBe("export {};");

        // An explicit selection replaces installed features, and disabling keeps them off.
        expect(yield* readInstalled({ T3CODE_FEATURE_PLUGINS: '{"format":1,"plugins":[]}' })).toBe(
          undefined,
        );
        yield* service.disable(companion.pluginId);
        const disabled = yield* readInstalled({});
        expect(disabled?.selection.plugins.map(({ enabled }) => enabled)).toEqual([false]);
        expect(disabled?.resourceRoots.has(companion.pluginId)).toBe(false);
      }).pipe(Effect.scoped),
    );

    it.effect("keeps explicit companion sources working beside --bundled", () =>
      Effect.gen(function* () {
        const { path, home, link, bundled, companion } = yield* setup();
        const cli = (base: string, ...args: ReadonlyArray<string>) =>
          Command.runWith(pluginsCommand, { version: "0.0.0" })([
            "feature",
            ...args,
            "--manifest-sha256",
            companion.pin,
            "--base-dir",
            base,
          ]).pipe(asExecutable(link), onCompanionHost);
        const status = (base: string) =>
          installer(path.join(base, "userdata")).pipe(
            Effect.flatMap((service) => service.status()),
          );

        const explicit = path.join(home, "explicit");
        yield* cli(explicit, "enable", bundled);
        expect((yield* status(explicit))?.plugins.map(({ enabled }) => enabled)).toEqual([true]);

        const viaBundled = path.join(home, "via-bundled");
        yield* cli(viaBundled, "stage", "--bundled");
        expect(yield* status(viaBundled)).toBeUndefined();
        yield* cli(viaBundled, "enable", "--bundled");
        expect((yield* status(viaBundled))?.plugins.map(({ enabled }) => enabled)).toEqual([true]);

        const both = yield* cli(path.join(home, "both"), "enable", bundled, "--bundled").pipe(
          Effect.flip,
        );
        expect(both.message).toContain("Pass a companion directory or HTTPS URL, or --bundled.");
      }).pipe(Effect.scoped),
    );

    it.effect("refuses a damaged bundled copy before installing it", () =>
      Effect.gen(function* () {
        const { fs, path, home, link, bundled, companion } = yield* setup();
        const executable = asExecutable(link);
        const engine = path.join(
          bundled,
          "plugin-artifacts",
          "installed",
          companion.inventorySha256,
          "files",
          companion.resources,
          "engine.mjs",
        );
        yield* fs.writeFileString(engine, "export {}");

        const [listed] = yield* onCompanionHost(executable(listBundledCompanions()));
        expect(listed).toMatchObject({ manifestSha256: companion.pin });
        expect(listed && "unavailable" in listed).toBe(true);

        const service = yield* installer(path.join(home, "state"));
        const source = yield* executable(bundledCompanionSource(companion.pin));
        const failure = yield* service.enable(source, companion.pin).pipe(Effect.flip);
        expect(failure._tag).toBe("ProviderInstallationError");
        expect(yield* service.status()).toBeUndefined();
      }).pipe(Effect.scoped),
    );
  },
);
