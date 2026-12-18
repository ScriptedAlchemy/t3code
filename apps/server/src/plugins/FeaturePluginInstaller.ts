import {
  FEATURE_COMPANION_MANIFEST,
  NodeApiVersion,
  selectCompanionVariant,
  verifyCompanionArtifact,
  verifyCompanionPin,
} from "@t3tools/plugin-api/feature-installation";
import { canonicalizeJson } from "@t3tools/contracts";
import {
  ProviderInstallationError,
  MAX_METADATA_BYTES,
  readPluginFile,
  requireDirectory,
  encodeFeatureActivation,
  featureInstallationRoot,
  readFeatureActivation,
  readFeatureDistribution,
  verifyFeatureArtifact,
  verifyFeatureInstallation,
} from "@t3tools/plugin-api/installation";
import { FeaturePluginSelection } from "@t3tools/plugin-api/feature-release";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { makePluginArtifactStore } from "./pluginArtifactStore.ts";

const encodeSelection = Schema.encodeEffect(Schema.fromJsonString(FeaturePluginSelection));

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
    readonly stage: (
      source: string,
      pin: string,
    ) => Effect.Effect<string, ProviderInstallationError>;
    readonly install: (
      source: string,
      pin: string,
    ) => Effect.Effect<Status, ProviderInstallationError>;
    readonly status: () => Effect.Effect<Status | undefined, ProviderInstallationError>;
    readonly disable: () => Effect.Effect<Status, ProviderInstallationError>;
    readonly rollback: () => Effect.Effect<Status, ProviderInstallationError>;
  }
>()("t3/plugins/FeaturePluginInstaller") {}

const requireComplete = Effect.fn("FeaturePluginInstaller.requireComplete")(function* (
  verified: Pick<Verified, "installation">,
) {
  const unavailable = verified.installation.unavailable[0];
  if (unavailable) {
    return yield* new ProviderInstallationError({ problem: unavailable.reason });
  }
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
    Context.add(HostProcess.LinuxLibc, yield* HostProcess.LinuxLibc),
    Context.add(NodeApiVersion, yield* NodeApiVersion),
  );
  const { activate, exclusive, stageDistribution } = yield* makePluginArtifactStore(
    "feature",
    root,
    encodeFeatureActivation,
  );
  const inspect = (pointer: unknown) => verifyFeatureInstallation(root, pointer);

  const stage = Effect.fn("FeaturePluginInstaller.stage")(function* (source: string, pin: string) {
    const directory = path.resolve(source);
    return yield* exclusive(
      "stage",
      Effect.gen(function* () {
        yield* requireDirectory(directory);
        const lockBytes = yield* readPluginFile(
          path.join(directory, FEATURE_COMPANION_MANIFEST),
          MAX_METADATA_BYTES,
        );
        yield* verifyCompanionPin(lockBytes, pin);
        const variant = yield* selectCompanionVariant(lockBytes);
        const store = path.join(directory, "plugin-artifacts");
        yield* requireDirectory(store);
        const installed = path.join(store, "installed");
        yield* requireDirectory(installed);
        const digest = variant.inventorySha256;
        const artifact = yield* verifyCompanionArtifact(path.join(installed, digest), variant);
        yield* stageDistribution(
          {
            pointer: { lockSha256: pin },
            lockBytes,
            artifacts: [{ ...artifact, release: variant, digest }],
          },
          verifyCompanionArtifact,
        );
        return `Staged ${variant.release.pluginId} ${variant.release.releaseId} (${digest}). Feature activation unchanged.`;
      }),
    );
  }, Effect.provide(context));

  const install = Effect.fn("FeaturePluginInstaller.install")(function* (
    source: string,
    pin: string,
  ) {
    const distribution = yield* readFeatureDistribution(path.resolve(source), pin);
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

  const disable = Effect.fn("FeaturePluginInstaller.disable")(function* () {
    return yield* exclusive(
      "disable",
      Effect.gen(function* () {
        const activation = yield* readFeatureActivation(root);
        if (!activation) {
          return yield* new ProviderInstallationError({
            problem: "No feature installation to disable.",
          });
        }
        const current = yield* inspect(activation.active);
        const selection = current.requestedSelection;
        if (!selection.plugins.some(({ enabled }) => enabled)) {
          return describe(current, activation.previous !== undefined);
        }
        const pointer = {
          ...current.pointer,
          environment: {
            T3CODE_FEATURE_PLUGINS: yield* encodeSelection({
              ...selection,
              plugins: selection.plugins.map((plugin) => ({ ...plugin, enabled: false })),
            }),
          },
        };
        const disabled = yield* inspect(pointer);
        yield* activate(disabled.pointer, current.pointer);
        return describe(disabled, true);
      }),
    );
  }, Effect.provide(context));

  const rollback = Effect.fn("FeaturePluginInstaller.rollback")(function* () {
    return yield* exclusive(
      "roll back",
      Effect.gen(function* () {
        const activation = yield* readFeatureActivation(root);
        if (activation?.previous === undefined) {
          return yield* new ProviderInstallationError({
            problem: "No previous feature installation to restore.",
          });
        }
        const previous = yield* inspect(activation.previous);
        yield* requireComplete(previous);
        yield* activate(previous.pointer, activation.active);
        return describe(previous, true);
      }),
    );
  }, Effect.provide(context));

  return FeaturePluginInstaller.of({ stage, install, status, disable, rollback });
});

export const layer = (stateDir: string) => Layer.effect(FeaturePluginInstaller, make(stateDir));
