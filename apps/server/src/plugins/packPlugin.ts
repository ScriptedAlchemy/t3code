import { canonicalizeJson } from "@t3tools/contracts/canonicalDigest";
import {
  FEATURE_COMPANION_MANIFEST,
  decodeCompanionManifest,
  validateCompanionHostCompatibility,
} from "@t3tools/plugin-api/feature-installation";
import {
  FeaturePluginRelease,
  PackableFeatureSelection,
  decodeInstalledFeatureSelection,
  isBundledFeatureRelease,
  type BrowserFeatureRelease,
} from "@t3tools/plugin-api/feature-release";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import {
  readFeatureDistribution,
  readProviderDistribution,
  readVaultDistribution,
  verifyFeatureArtifact,
  verifyProviderArtifact,
  verifyVaultArtifact,
  WEB_INSTALLED_PREFIX,
  readPluginFile,
  MAX_METADATA_BYTES,
  MAX_INSTALLATION_BYTES,
} from "@t3tools/plugin-api/installation";
import {
  ProviderPluginRelease,
  validateProviderReleaseCompatibility,
} from "@t3tools/plugin-api/release";
import { SecretProviderPluginRelease } from "@t3tools/plugin-api/secret-provider-release";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";

import { assertArtifactPath } from "../../../../packages/plugin-api/src/artifactInstallation.ts";
import { prepareCompanionArtifact } from "./companionArtifact.ts";

type PackableRelease =
  | ProviderPluginRelease
  | SecretProviderPluginRelease
  | BrowserFeatureRelease
  | Extract<FeaturePluginRelease, { format: 1 | 2 }>;

/** A vault runs only on the server, so it is the one release with a node target alone. */
const isVaultRelease = (release: PackableRelease): release is SecretProviderPluginRelease =>
  "providers" in release && !("web" in release.artifacts);

const nodeManifest = "node/mf-manifest.json";
const webManifest = "web/mf-manifest.json";
const PROVIDER_RELEASE_FILE = "provider.json";
const FEATURE_RELEASE_FILE = "feature.json";
const VAULT_RELEASE_FILE = "vault.json";
const DEFAULT_MIN_NAPI = 8;
const encoder = new TextEncoder();
const parse = (text: string): unknown => JSON.parse(text);

export class PackPluginError extends Schema.TaggedError<PackPluginError>()("PackPluginError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

const removeOnFailure =
  (output: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.onError(() =>
        Effect.flatMap(FileSystem.FileSystem, (fs) =>
          fs.remove(output, { recursive: true }).pipe(Effect.ignore),
        ),
      ),
    );

export const packPlugin = Effect.fn("PackPlugin.pack")(function* (
  descriptor: PackableRelease,
  filesDirectory: string,
  outputDirectory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const sha256 = (bytes: Uint8Array) => digest.digestHex(Digest.sha256, bytes);
  const source = path.resolve(filesDirectory);
  const output = path.resolve(outputDirectory);
  if ((yield* fs.lstat(source)).type !== "Directory") {
    return yield* new PackPluginError({ message: "Expected a federation build directory." });
  }
  const provider = "providers" in descriptor;
  const vault = isVaultRelease(descriptor);
  if (
    provider &&
    (descriptor.artifacts.node.entry.replace(/^\.\//, "") !== nodeManifest ||
      ("web" in descriptor.artifacts &&
        descriptor.artifacts.web.entry.replace(/^\.\//, "") !== webManifest))
  ) {
    return yield* new PackPluginError({
      message: vault
        ? "Use ./node/mf-manifest.json in vault.json."
        : "Use ./node/mf-manifest.json and ./web/mf-manifest.json in provider.json.",
    });
  }
  const paired = provider || "operations" in descriptor;
  const targets = {
    ...(paired ? { node: nodeManifest } : {}),
    ...(vault ? {} : { web: webManifest }),
  };
  const pending = Object.keys(targets);
  const sourceTargets = (yield* fs.readDirectoryEntries(source)).filter(
    ({ name, type }) =>
      !(
        type === "File" &&
        (provider
          ? name === (vault ? VAULT_RELEASE_FILE : PROVIDER_RELEASE_FILE) || name === ".DS_Store"
          : name === FEATURE_RELEASE_FILE)
      ),
  );
  if (
    sourceTargets.length !== pending.length ||
    sourceTargets.some(({ name, type }) => type !== "Directory" || !pending.includes(name))
  ) {
    return yield* new PackPluginError({
      message: `Expected only ${pending.join(" and ")} target directories.`,
    });
  }
  const files = new Map<string, Uint8Array>();
  let remaining = MAX_INSTALLATION_BYTES;
  while (pending.length > 0) {
    const directory = pending.pop()!;
    const parent = path.join(source, directory);
    if ((yield* fs.lstat(parent)).type !== "Directory") {
      return yield* new PackPluginError({
        message: `Expected a directory at ${directory}.`,
      });
    }
    for (const entry of yield* fs.readDirectoryEntries(parent)) {
      if (provider && (entry.name.startsWith(".") || entry.name === "mf-stats.json")) continue;
      const filename = `${directory}/${entry.name}`;
      if (entry.type === "Directory") {
        pending.push(filename);
      } else {
        const bytes = yield* readPluginFile(path.join(parent, entry.name), remaining);
        files.set(filename, bytes);
        remaining -= bytes.length;
      }
    }
  }
  const { pluginId, releaseId } = descriptor;
  const identity = { pluginId, releaseId };
  const paths = [...files.keys()].sort();
  const inventoryFiles = yield* Effect.forEach(paths, (path) => {
    const bytes = files.get(path)!;
    return Effect.map(sha256(bytes), (sha256) => ({
      path,
      size: bytes.length,
      mode: 0o444,
      sha256,
    }));
  });
  const inventory = encoder.encode(
    canonicalizeJson({
      format: 1,
      ...identity,
      platforms: ["linux", "darwin", "win32"],
      architectures: ["arm64", "x64"],
      targets,
      files: inventoryFiles,
    }),
  );
  const inventorySha256 = yield* sha256(inventory);
  const webEntry = `${WEB_INSTALLED_PREFIX}${inventorySha256}/${webManifest}`;
  const release = isVaultRelease(descriptor)
    ? {
        ...descriptor,
        artifacts: { node: { ...descriptor.artifacts.node, entry: nodeManifest } },
      }
    : "providers" in descriptor || "operations" in descriptor
      ? {
          ...descriptor,
          artifacts: {
            node: { ...descriptor.artifacts.node, entry: nodeManifest },
            web: { ...descriptor.artifacts.web, entry: webEntry },
          },
        }
      : { ...descriptor, artifacts: { web: { ...descriptor.artifacts.web, entry: webEntry } } };
  const descriptorSha256 = yield* sha256(encoder.encode(canonicalizeJson(release)));
  const lock = encoder.encode(
    canonicalizeJson({
      format: 1,
      plugins: [{ ...identity, descriptorSha256, inventorySha256 }],
    }),
  );
  const lockSha256 = yield* sha256(lock);
  const pointer = canonicalizeJson({
    format: 1,
    lockSha256,
    environment: {
      [vault
        ? "T3CODE_SECRET_PROVIDER_PLUGINS"
        : provider
          ? "T3CODE_PROVIDER_PLUGINS"
          : "T3CODE_FEATURE_PLUGINS"]: canonicalizeJson({
        format: 1,
        plugins: [{ enabled: true, release }],
      }),
    },
  });
  if (encoder.encode(pointer).length > MAX_METADATA_BYTES) {
    return yield* new PackPluginError({
      message: "Packed plugin selection exceeds the size limit.",
    });
  }

  const install = path.join(output, "installed", inventorySha256);
  const writeOptions = { flag: "wx", mode: 0o444 } as const;
  yield* Effect.acquireUseRelease(
    fs.makeDirectory(output),
    () =>
      Effect.gen(function* () {
        for (const filename of paths) {
          const destination = path.join(install, "files", filename);
          yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
          yield* fs.writeFile(destination, files.get(filename)!, writeOptions);
          yield* fs.chmod(destination, writeOptions.mode);
        }
        yield* fs.writeFile(path.join(install, "inventory.json"), inventory, writeOptions);
        if (isVaultRelease(release)) {
          yield* verifyVaultArtifact(install, release, inventorySha256);
        } else if ("providers" in release) {
          yield* verifyProviderArtifact(install, release, inventorySha256);
        } else {
          yield* verifyFeatureArtifact(install, release, inventorySha256);
        }
        yield* fs.writeFile(path.join(output, "lock.json"), lock, writeOptions);
        yield* fs.writeFileString(path.join(output, "selection.json"), pointer, writeOptions);
      }),
    (_, exit) =>
      Exit.isFailure(exit)
        ? fs.remove(output, { recursive: true }).pipe(Effect.ignore)
        : Effect.void,
  );
  return { lockSha256, inventorySha256, release };
});

const strict = { onExcessProperty: "error" } as const;
const decodeProviderRelease = Schema.decodeUnknownSync(
  Schema.fromJsonString(ProviderPluginRelease),
  strict,
);
const decodeVaultRelease = Schema.decodeUnknownSync(
  Schema.fromJsonString(SecretProviderPluginRelease),
  strict,
);
const decodeSourceSelection = Schema.decodeUnknownSync(PackableFeatureSelection, strict);
const decodeCompanionBuild = Schema.decodeUnknownSync(
  Schema.Struct({
    variants: Schema.NonEmptyArray(
      Schema.Struct({
        platform: Schema.String,
        libc: Schema.optionalKey(Schema.String),
        architecture: Schema.String,
        minNapi: Schema.optionalKey(Schema.Int),
        files: Schema.String,
        release: FeaturePluginRelease,
      }),
    ),
  }),
  strict,
);

const readMetadata = Effect.fn("PackPlugin.readMetadata")(function* <A>(
  filename: string,
  problem: string,
  decode: (text: string) => A,
) {
  const bytes = yield* readPluginFile(filename, MAX_METADATA_BYTES);
  return yield* Effect.try({
    try: () => decode(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    catch: (cause) => new PackPluginError({ message: problem, cause }),
  });
});

export const packProviderPlugin = Effect.fn("PackPlugin.packProvider")(function* (
  filesDirectory: string,
  outputDirectory: string,
) {
  const path = yield* Path.Path;
  const release = yield* readMetadata(
    path.join(filesDirectory, PROVIDER_RELEASE_FILE),
    "Invalid provider.json.",
    decodeProviderRelease,
  );
  return yield* packPlugin(release, filesDirectory, outputDirectory);
});

const packFeatureSelection = Effect.fn("PackPlugin.packFeatureSelection")(function* (
  input: unknown,
  filesDirectory: string,
  outputDirectory: string,
) {
  const selection = yield* Effect.try({
    try: () => {
      const selection = decodeSourceSelection(input);
      return decodeInstalledFeatureSelection({
        ...selection,
        plugins: selection.plugins.map(({ enabled, release }) => ({
          enabled,
          release:
            "effectVersion" in release
              ? release
              : { ...release, effectVersion: featureHostCompatibility.effectVersion },
        })),
      });
    },
    catch: (cause) => new PackPluginError({ message: "Invalid feature plugin selection.", cause }),
  });
  const [selected] = selection.plugins;
  if (selection.plugins.length !== 1 || !selected?.enabled) {
    return yield* new PackPluginError({
      message: "Select exactly one enabled feature release.",
    });
  }
  const descriptor = selected.release;
  if ("operations" in descriptor && !isBundledFeatureRelease(descriptor)) {
    return yield* new PackPluginError({
      message: `A format ${descriptor.format} release is packed for each platform. List its variants in feature.json.`,
    });
  }
  return yield* packPlugin(descriptor, filesDirectory, outputDirectory);
});

/** Packs a feature described by a selection file outside its build directory. */
export const packFeaturePlugin = Effect.fn("PackPlugin.packFeature")(function* (
  selectionPath: string,
  filesDirectory: string,
  outputDirectory: string,
) {
  const input = yield* readMetadata(selectionPath, "Invalid feature plugin selection.", parse);
  const { lockSha256 } = yield* packFeatureSelection(input, filesDirectory, outputDirectory);
  return lockSha256;
});

const packCompanion = Effect.fn("PackPlugin.packCompanion")(function* (
  input: unknown,
  buildDirectory: string,
  output: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const build = yield* Effect.try({
    try: () => {
      const build = decodeCompanionBuild(input);
      for (const { files } of build.variants) assertArtifactPath(files);
      return build;
    },
    catch: (cause) => new PackPluginError({ message: "Invalid variants in feature.json.", cause }),
  });
  yield* fs.makeDirectory(output);
  return yield* Effect.gen(function* () {
    const variants = yield* Effect.forEach(
      build.variants,
      ({ files, minNapi = DEFAULT_MIN_NAPI, ...variant }) =>
        prepareCompanionArtifact({
          release: variant.release,
          files: path.join(buildDirectory, files),
          store: path.join(output, "plugin-artifacts"),
          platforms: [variant.platform],
          architectures: [variant.architecture],
          targets: {
            node: nodeManifest,
            ...(variant.release.artifacts.web && { web: webManifest }),
            resources:
              "resources/" +
              featureResourceDirectory(variant.release.pluginId, variant.release.releaseId),
          },
        }).pipe(
          Effect.map(({ release, inventorySha256 }) => ({
            ...variant,
            minNapi,
            release,
            inventorySha256,
          })),
        ),
    );
    const { pluginId, releaseId } = build.variants[0].release;
    const manifestPath = path.join(output, FEATURE_COMPANION_MANIFEST);
    yield* fs.writeFileString(
      manifestPath,
      canonicalizeJson({ format: 1, pluginId, releaseId, variants }),
      { flag: "wx", mode: 0o444 },
    );
    const manifest = yield* readPluginFile(manifestPath, MAX_METADATA_BYTES);
    const decoded = yield* decodeCompanionManifest(manifest);
    yield* Effect.forEach(decoded.variants, validateCompanionHostCompatibility);
    return { pluginId, releaseId, sha256: yield* digest.digestHex(Digest.sha256, manifest) };
  }).pipe(removeOnFailure(output));
});

/** Packs a build directory. Its one release file decides the package. */
export const packPluginBuild = Effect.fn("PackPlugin.packBuild")(function* (
  buildDirectory: string,
  outputDirectory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const build = path.resolve(buildDirectory);
  const output = path.resolve(outputDirectory);
  const [releaseFile, ...others] = yield* Effect.filter(
    [PROVIDER_RELEASE_FILE, FEATURE_RELEASE_FILE, VAULT_RELEASE_FILE],
    (name) => fs.exists(path.join(build, name)),
  );
  if (releaseFile === undefined || others.length > 0) {
    return yield* new PackPluginError({
      message: `Expected one of ${PROVIDER_RELEASE_FILE}, ${FEATURE_RELEASE_FILE} or ${VAULT_RELEASE_FILE} in ${build}.`,
    });
  }
  if (releaseFile === VAULT_RELEASE_FILE) {
    const descriptor = yield* readMetadata(
      path.join(build, VAULT_RELEASE_FILE),
      "Invalid vault.json.",
      decodeVaultRelease,
    );
    const { lockSha256 } = yield* packPlugin(descriptor, build, output);
    yield* readVaultDistribution(output, lockSha256).pipe(removeOnFailure(output));
    const { pluginId, releaseId } = descriptor;
    return { kind: "vault", pluginId, releaseId, output, sha256: lockSha256 } as const;
  }
  if (releaseFile === PROVIDER_RELEASE_FILE) {
    const { lockSha256, release } = yield* packProviderPlugin(build, output);
    yield* readProviderDistribution(output, lockSha256).pipe(
      Effect.flatMap(({ requestedSelection }) =>
        Effect.try({
          try: () => {
            for (const { release } of requestedSelection.plugins)
              validateProviderReleaseCompatibility(release, providerHostCompatibility);
          },
          catch: (cause) =>
            new PackPluginError({ message: "This T3 Code cannot load the provider.", cause }),
        }),
      ),
      removeOnFailure(output),
    );
    const { pluginId, releaseId } = release;
    return { kind: "provider", pluginId, releaseId, output, sha256: lockSha256 } as const;
  }
  const input = yield* readMetadata(
    path.join(build, FEATURE_RELEASE_FILE),
    "Invalid feature.json.",
    parse,
  );
  if (typeof input === "object" && input !== null && "variants" in input) {
    return { kind: "companion", output, ...(yield* packCompanion(input, build, output)) } as const;
  }
  const { lockSha256, release } = yield* packFeatureSelection(
    { format: 1, plugins: [{ enabled: true, release: input }] },
    build,
    output,
  );
  yield* readFeatureDistribution(output, lockSha256).pipe(removeOnFailure(output));
  const { pluginId, releaseId } = release;
  return { kind: "feature", pluginId, releaseId, output, sha256: lockSha256 } as const;
});
