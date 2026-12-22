import {
  FEATURE_COMPANION_MANIFEST,
  type FeatureCompanionVariant,
  FeatureSha256,
  readPinnedCompanionVariant,
  verifyCompanionArtifact,
} from "@t3tools/plugin-api/feature-installation";
import {
  MAX_METADATA_BYTES,
  ProviderInstallationError,
  isProviderInstallationError,
  readPluginFile,
} from "@t3tools/plugin-api/installation";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

/** Companions that `scripts/build-cli-archive.ts` packages beside the standalone executable. */
export const BUNDLED_FEATURE_COMPANIONS = "feature-companions";

const isFeatureSha256 = Schema.is(FeatureSha256);

// The two-argument verifier can ignore the mode. The mode-aware verifier checks it.
const verifyArtifact: (
  directory: string,
  variant: FeatureCompanionVariant,
  mode: "distribution",
) => ReturnType<typeof verifyCompanionArtifact> = verifyCompanionArtifact;

export function verifyCompanionDistribution(directory: string, variant: FeatureCompanionVariant) {
  return verifyArtifact(directory, variant, "distribution");
}

const bundledRoot = Effect.gen(function* () {
  if (!(yield* HostProcess.IsExecutable)) return undefined;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // The install scripts link `t3` to runtime/versions/<version>/t3, where the archive lives.
  const executable = yield* fs.realPath(yield* HostProcess.ExecutablePath);
  return path.join(path.dirname(executable), BUNDLED_FEATURE_COMPANIONS);
});

/**
 * Locates the companion packaged with this executable under the operator's pin. The pin
 * names the directory, and the installer still checks it against the manifest bytes.
 */
export const bundledCompanionSource = Effect.fn("BundledFeatureCompanions.source")(
  function* (pin: string) {
    if (!isFeatureSha256(pin)) {
      return yield* new ProviderInstallationError({ problem: "Expected a trusted SHA-256 pin." });
    }
    const root = yield* bundledRoot;
    if (root === undefined) {
      return yield* new ProviderInstallationError({
        problem: "Bundled companions require the standalone t3 executable.",
      });
    }
    const source = (yield* Path.Path).join(root, pin);
    if (!(yield* (yield* FileSystem.FileSystem).exists(source))) {
      return yield* new ProviderInstallationError({
        problem: "No companion with this manifest SHA-256 is packaged with this t3 executable.",
      });
    }
    return source;
  },
  Effect.mapError((cause) =>
    isProviderInstallationError(cause)
      ? cause
      : new ProviderInstallationError({ problem: "Cannot locate the t3 executable.", cause }),
  ),
);

export type BundledCompanion =
  | {
      readonly manifestSha256: string;
      readonly pluginId: string;
      readonly releaseId: string;
    }
  | { readonly manifestSha256: string; readonly unavailable: string };

/**
 * Lists packaged companions that verify for this host. The digests come from the archive,
 * so they only prove consistency. Enabling still takes the publisher's pin.
 */
export const listBundledCompanions = Effect.fn("BundledFeatureCompanions.list")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* bundledRoot;
    if (root === undefined || !(yield* fs.exists(root))) return [];
    const entries = (yield* fs.readDirectory(root)).toSorted();
    const companions: Array<BundledCompanion> = [];
    for (const manifestSha256 of entries) {
      const source = path.join(root, manifestSha256);
      const verified = yield* Effect.gen(function* () {
        if (!isFeatureSha256(manifestSha256)) {
          return yield* new ProviderInstallationError({
            problem: "Bundled companion directories must be named by manifest SHA-256.",
          });
        }
        const bytes = yield* readPluginFile(
          path.join(source, FEATURE_COMPANION_MANIFEST),
          MAX_METADATA_BYTES,
        );
        const variant = yield* readPinnedCompanionVariant(bytes, manifestSha256);
        yield* verifyCompanionDistribution(
          path.join(source, "plugin-artifacts", "installed", variant.inventorySha256),
          variant,
        );
        return {
          manifestSha256,
          pluginId: variant.release.pluginId,
          releaseId: variant.release.releaseId,
        };
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed({
            manifestSha256,
            unavailable: isProviderInstallationError(error)
              ? error.problem
              : "Cannot read the bundled companion.",
          }),
        ),
      );
      companions.push(verified);
    }
    return companions;
  },
  Effect.mapError(
    (cause) => new ProviderInstallationError({ problem: "Cannot list bundled companions.", cause }),
  ),
);
