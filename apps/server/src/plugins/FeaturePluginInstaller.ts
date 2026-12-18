import { canonicalizeJson } from "@t3tools/contracts";
import {
  ProviderInstallationError,
  encodeFeatureActivation,
  featureInstallationRoot,
  readFeatureActivation,
  readFeatureDistribution,
  verifyFeatureArtifact,
  verifyFeatureInstallation,
} from "@t3tools/plugin-api/installation";
import {
  toFeatureUiRelease,
  validateFeatureReleaseCompatibility,
} from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import { validateUiReleaseCompatibility } from "@t3tools/plugin-api/ui-release";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { makePluginArtifactStore } from "./pluginArtifactStore.ts";

type Verified = Effect.Success<ReturnType<typeof verifyFeatureInstallation>>;

const describe = (verified: Verified, canRollback: boolean) => ({
  canRollback,
  lockSha256: verified.pointer.lockSha256,
  plugins: verified.installation.selection.plugins,
  unavailable: verified.installation.unavailable,
});
type Status = ReturnType<typeof describe>;

export class FeaturePluginInstaller extends Context.Service<
  FeaturePluginInstaller,
  {
    readonly install: (
      source: string,
      pin: string,
    ) => Effect.Effect<Status, ProviderInstallationError>;
    readonly status: () => Effect.Effect<Status | undefined, ProviderInstallationError>;
  }
>()("t3/plugins/FeaturePluginInstaller") {}

const requireComplete = Effect.fn("FeaturePluginInstaller.requireComplete")(function* (
  verified: Pick<Verified, "installation">,
) {
  const unavailable = verified.installation.unavailable[0];
  if (unavailable) {
    return yield* new ProviderInstallationError({ problem: unavailable.reason });
  }
  yield* Effect.try({
    try: () => {
      for (const { enabled, release } of verified.installation.selection.plugins) {
        if (!enabled) continue;
        validateFeatureReleaseCompatibility(release, featureHostCompatibility);
        validateUiReleaseCompatibility(toFeatureUiRelease(release), featureHostCompatibility);
      }
    },
    catch: (cause) =>
      new ProviderInstallationError({
        problem: "Feature release requires a different host API, Effect, or React version.",
        cause,
      }),
  });
});

const make = Effect.fn("FeaturePluginInstaller.make")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const root = yield* featureInstallationRoot(stateDir);
  const context = Context.make(FileSystem.FileSystem, fs).pipe(
    Context.add(Path.Path, path),
    Context.add(Digest.Digest, digest),
    Context.add(HostProcess.Platform, platform),
    Context.add(HostProcess.Architecture, architecture),
  );
  const { activate, exclusive, stageDistribution } = yield* makePluginArtifactStore(
    "feature",
    root,
    encodeFeatureActivation,
  );
  const inspect = (pointer: unknown) => verifyFeatureInstallation(root, pointer);

  const install = Effect.fn("FeaturePluginInstaller.install")(function* (
    source: string,
    pin: string,
  ) {
    const distribution = yield* readFeatureDistribution(path.resolve(source), pin);
    yield* requireComplete(distribution);
    return yield* exclusive(
      "install",
      Effect.gen(function* () {
        const activation = yield* readFeatureActivation(root, { recoverMalformed: true });
        const pointer = distribution.pointer;
        const unchanged =
          activation !== undefined &&
          canonicalizeJson(activation.active) === canonicalizeJson(pointer);
        if (unchanged) {
          const current = yield* inspect(pointer).pipe(Effect.option);
          if (Option.isSome(current) && current.value.installation.unavailable.length === 0) {
            return describe(current.value, activation.previous !== undefined);
          }
        }
        yield* stageDistribution(distribution, verifyFeatureArtifact);
        const installed = yield* inspect(pointer);
        yield* requireComplete(installed);
        if (!unchanged) yield* activate(pointer, activation?.active);
        return describe(installed, (unchanged ? activation.previous : activation) !== undefined);
      }),
    );
  }, Effect.provide(context));

  const status = Effect.fn("FeaturePluginInstaller.status")(function* () {
    const activation = yield* readFeatureActivation(root);
    return (
      activation && describe(yield* inspect(activation.active), activation.previous !== undefined)
    );
  }, Effect.provide(context));

  return FeaturePluginInstaller.of({ install, status });
});

export const layer = (stateDir: string) => Layer.effect(FeaturePluginInstaller, make(stateDir));
