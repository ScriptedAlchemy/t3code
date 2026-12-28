import { canonicalizeJson } from "@t3tools/contracts/canonicalDigest";
import {
  FeatureInstallPointer,
  LocalProviderInstallPointer,
  type LocalFeatureInstallPointer,
} from "@t3tools/contracts/desktopBootstrap";
import {
  CompanionLibc,
  FEATURE_COMPANION_MANIFEST,
  readPinnedCompanionVariant,
  validateCompanionHostCompatibility,
  verifyCompanionArtifact,
} from "@t3tools/plugin-api/feature-installation";
import {
  MAX_ACTIVATION_BYTES,
  MAX_METADATA_BYTES,
  PACKAGED_PLUGIN_DEFAULTS_DIR,
  packagedPluginPinFile,
  ProviderInstallationError,
  readFeatureDistribution,
  readPluginFile,
  readProviderDistribution,
  requireDirectory,
  verifyFeatureInstallation,
} from "@t3tools/plugin-api/installation";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  stageArtifactDirectory,
  writeArtifactFiles,
} from "../../apps/server/src/plugins/artifactFiles.ts";

const Source = Schema.Struct({
  source: Schema.NonEmptyString,
  lockSha256: LocalProviderInstallPointer.fields.lockSha256,
});
const DefaultsInput = Schema.Struct({
  provider: Schema.optionalKey(Source),
  features: Schema.optionalKey(
    Schema.NonEmptyArray(
      Schema.Struct({
        ...Source.fields,
        kind: Schema.Literals(["distribution", "companion"]),
      }),
    ).check(Schema.isMaxLength(128)),
  ),
});
const decodeDefaults = Schema.decodeUnknownEffect(Schema.fromJsonString(DefaultsInput), {
  onExcessProperty: "error",
});
const decodeModes = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      files: Schema.Array(
        Schema.Struct({ path: Schema.String, mode: Schema.Literals([0o444, 0o555]) }),
      ),
    }),
  ),
);
const strict = { flag: "wx", mode: 0o444 } as const;

interface Distribution {
  readonly pointer: { readonly lockSha256: string };
  readonly lockBytes: Uint8Array;
  readonly artifacts: ReadonlyArray<{
    readonly digest: string;
    readonly inventoryBytes: Uint8Array;
    readonly files: ReadonlyMap<string, Uint8Array>;
  }>;
}

const writeDistribution = Effect.fn("DesktopPluginDefaults.writeDistribution")(function* (
  root: string,
  distribution: Distribution,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const artifact of distribution.artifacts) {
    const destination = path.join(root, "installed", artifact.digest);
    const { files } = yield* decodeModes(new TextDecoder().decode(artifact.inventoryBytes));
    const modes = new Map(files.map(({ path, mode }) => [path, mode]));
    yield* stageArtifactDirectory(
      destination,
      (stage) =>
        writeArtifactFiles(path.join(stage, "files"), artifact.files, modes).pipe(
          Effect.andThen(
            fs.writeFile(path.join(stage, "inventory.json"), artifact.inventoryBytes, strict),
          ),
        ),
      () => Effect.void,
    );
  }
  const lockDir = path.join(root, "locks");
  yield* fs.makeDirectory(lockDir, { recursive: true });
  const lockFile = path.join(lockDir, distribution.pointer.lockSha256 + ".json");
  if (!(yield* fs.exists(lockFile))) yield* fs.writeFile(lockFile, distribution.lockBytes, strict);
});

const stageCompanion = Effect.fn("DesktopPluginDefaults.stageCompanion")(function* (
  root: string,
  source: string,
  lockSha256: string,
) {
  const path = yield* Path.Path;
  yield* requireDirectory(source);
  const lockBytes = yield* readPluginFile(
    path.join(source, FEATURE_COMPANION_MANIFEST),
    MAX_METADATA_BYTES,
  );
  const variant = yield* readPinnedCompanionVariant(lockBytes, lockSha256);
  yield* validateCompanionHostCompatibility(variant);
  const store = path.join(source, "plugin-artifacts");
  const installed = path.join(store, "installed");
  yield* requireDirectory(store);
  yield* requireDirectory(installed);
  const digest = variant.inventorySha256;
  const artifact = yield* verifyCompanionArtifact(path.join(installed, digest), variant);
  const pointer = { format: 2, enabled: true, lockSha256 } satisfies LocalFeatureInstallPointer;
  yield* writeDistribution(root, { pointer, lockBytes, artifacts: [{ ...artifact, digest }] });
  return pointer;
});

const writeSelection = Effect.fn("DesktopPluginDefaults.writeSelection")(function* (
  appPath: string,
  root: string,
  kind: "provider" | "feature",
  pointer: FeatureInstallPointer | LocalProviderInstallPointer,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const bytes = new TextEncoder().encode(canonicalizeJson(pointer));
  if (bytes.length > MAX_ACTIVATION_BYTES) {
    return yield* new ProviderInstallationError({
      problem: `The packaged ${kind} selection is too large.`,
    });
  }
  const pin = yield* digest.digestHex(Digest.sha256, bytes);
  yield* fs.writeFile(path.join(root, "selection.json"), bytes, strict);
  yield* fs.writeFileString(
    path.join(appPath, "apps/desktop/dist-electron", packagedPluginPinFile(kind)),
    pin,
    strict,
  );
});

export const stageDesktopPluginDefaults = Effect.fn("DesktopPluginDefaults.stage")(
  function* (input: {
    readonly configured: string;
    readonly appPath: string;
    readonly resourcesPath: string;
    readonly platform: "darwin" | "linux" | "win32";
    readonly arch: "x64" | "arm64" | "universal";
  }) {
    const path = yield* Path.Path;
    const { provider, features } = yield* decodeDefaults(input.configured);
    if (!provider && !features) return false;
    const root = path.join(input.resourcesPath, PACKAGED_PLUGIN_DEFAULTS_DIR);
    const architectures = input.arch === "universal" ? (["x64", "arm64"] as const) : [input.arch];
    const onTarget = <A, E, R>(arch: "x64" | "arm64", effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(HostProcess.Platform, input.platform),
        Effect.provideService(HostProcess.Architecture, arch),
        Effect.provideService(CompanionLibc, "glibc"),
      );

    if (provider) {
      const destination = path.join(root, "provider");
      const pointer = yield* Effect.forEach(architectures, (arch) =>
        onTarget(
          arch,
          readProviderDistribution(path.resolve(provider.source), provider.lockSha256),
        ).pipe(
          Effect.tap((distribution) => writeDistribution(destination, distribution)),
          Effect.map((distribution) => distribution.pointer),
        ),
      );
      yield* writeSelection(input.appPath, destination, "provider", pointer[0]!);
    }

    if (features) {
      const destination = path.join(root, "feature");
      const entries = yield* Effect.forEach(features, (feature) =>
        Effect.forEach(architectures, (arch) =>
          onTarget(
            arch,
            Effect.gen(function* () {
              const source = path.resolve(feature.source);
              if (feature.kind === "companion") {
                return yield* stageCompanion(destination, source, feature.lockSha256);
              }
              const distribution = yield* readFeatureDistribution(source, feature.lockSha256);
              yield* writeDistribution(destination, distribution);
              return distribution.pointer;
            }),
          ),
        ).pipe(Effect.map(([pointer]) => pointer!)),
      );
      const pointer = { format: 2, entries } satisfies FeatureInstallPointer;
      for (const arch of architectures) {
        const verified = yield* onTarget(arch, verifyFeatureInstallation(destination, pointer));
        if (verified.installation.unavailable.length > 0) {
          return yield* new ProviderInstallationError({
            problem: "Cannot package the verified feature selection.",
            cause: verified.installation.unavailable,
          });
        }
      }
      yield* writeSelection(input.appPath, destination, "feature", pointer);
    }
    return true;
  },
);
