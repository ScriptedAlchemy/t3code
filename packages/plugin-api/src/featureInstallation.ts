import * as NodeZlib from "node:zlib";

import { LocalProviderInstallPointer } from "@t3tools/contracts/desktopBootstrap";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { detectLinuxLibc } from "@t3tools/shared/linuxLibc";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  FeaturePluginRelease,
  decodeFeaturePluginSelection,
  validateFeatureReleaseCompatibility,
} from "./featureRelease.ts";
import type { FeatureProjectWorkerResource } from "./featureProjectWorkers.ts";
import { featureHostCompatibility } from "./featureSharing.ts";
import { featureResourceDirectory, MAX_FEATURE_SCRIPT_BYTES } from "./featureResources.ts";
import {
  ArtifactPath,
  type InstallationMode,
  MAX_METADATA_BYTES,
  ProviderInstallationError,
  WEB_INSTALLED_PREFIX,
  assertArtifactPath,
  invalidFederationManifest,
  parseJson,
  readPluginFile,
  requireDirectory,
  validateManifest,
  readArtifactFiles,
  validateArtifactPaths,
} from "./artifactInstallation.ts";
import { ProviderPluginRelease } from "./release.ts";

export const FEATURE_COMPANION_MANIFEST = "federation-artifacts.json";
/** An npm package that holds a companion's manifest and the files of at least one target. */
export const isCompanionArchive = (url: Pick<URL, "pathname">) => url.pathname.endsWith(".tgz");
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_FEATURE_BYTES = 512 * 1024 * 1024;

export const FeatureSha256 = LocalProviderInstallPointer.fields.lockSha256;
const Platform = Schema.Literals(["linux", "darwin", "win32"]);
const Architecture = Schema.Literals(["arm64", "x64"]);
const variantFields = {
  architecture: Architecture,
  minNapi: Schema.Int.check(Schema.isGreaterThan(0)),
  release: FeaturePluginRelease,
  inventorySha256: FeatureSha256,
};
const CompanionVariant = Schema.Union([
  Schema.Struct({ platform: Schema.Literals(["darwin", "win32"]), ...variantFields }),
  Schema.Struct({
    platform: Schema.Literal("linux"),
    libc: Schema.Literals(["glibc", "musl"]),
    ...variantFields,
  }),
]);
export type FeatureCompanionVariant = typeof CompanionVariant.Type;

const CompanionManifest = Schema.Struct({
  format: Schema.Literal(1),
  pluginId: ProviderPluginRelease.fields.pluginId,
  releaseId: ProviderPluginRelease.fields.releaseId,
  variants: Schema.NonEmptyArray(CompanionVariant).check(Schema.isMaxLength(16)),
});

const FeatureInventory = Schema.Struct({
  format: Schema.Literal(1),
  pluginId: CompanionManifest.fields.pluginId,
  releaseId: CompanionManifest.fields.releaseId,
  platforms: Schema.NonEmptyArray(Platform),
  architectures: Schema.NonEmptyArray(Architecture),
  targets: Schema.Struct({
    node: ArtifactPath,
    web: Schema.optionalKey(ArtifactPath),
    resources: ArtifactPath,
  }),
  files: Schema.NonEmptyArray(
    Schema.Struct({
      path: ArtifactPath,
      sha256: FeatureSha256,
      size: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_FILE_BYTES })),
      mode: Schema.Literals([0o444, 0o555]),
    }),
  ).check(Schema.isMaxLength(16_384)),
});
type FeatureInventory = typeof FeatureInventory.Type;

const strict = { onExcessProperty: "error" } as const;
const decodeManifest = Schema.decodeUnknownSync(CompanionManifest);
const decodeInventory = Schema.decodeUnknownSync(FeatureInventory);

export const NodeApiVersion = Context.Reference<number>(
  "@t3tools/plugin-api/featureInstallation/NodeApiVersion",
  { defaultValue: () => Number(process.versions.napi) },
);

/** Undefined when unknown. HostProcess.LinuxLibc reports musl then, which could select the wrong native files. */
export const CompanionLibc = Context.Reference<"glibc" | "musl" | undefined>(
  "@t3tools/plugin-api/featureInstallation/CompanionLibc",
  { defaultValue: detectLinuxLibc },
);

const invalid = (problem: string) => (cause: unknown) =>
  new ProviderInstallationError({ problem, cause });

export const verifyCompanionPin = Effect.fn("FeatureInstallation.verifyPin")(function* (
  bytes: Uint8Array,
  pin: string,
) {
  const digest = yield* Digest.Digest;
  if ((yield* digest.digestHex(Digest.sha256, bytes)) !== pin) {
    return yield* new ProviderInstallationError({
      problem: "Companion manifest SHA-256 differs from the trusted pin.",
    });
  }
});

const decodePlatform = Schema.decodeUnknownEffect(Platform);
const decodeArchitecture = Schema.decodeUnknownEffect(Architecture);
export const companionHostTarget = Effect.gen(function* () {
  const { platform, architecture } = yield* Effect.all({
    platform: Effect.flatMap(HostProcess.Platform, decodePlatform),
    architecture: Effect.flatMap(HostProcess.Architecture, decodeArchitecture),
  }).pipe(Effect.mapError(invalid("Unsupported companion host platform or architecture.")));
  if (platform !== "linux") return { platform, architecture, libc: undefined };
  const libc = yield* CompanionLibc;
  if (libc === undefined) {
    return yield* new ProviderInstallationError({
      problem: "Cannot tell whether this Linux host uses glibc or musl.",
    });
  }
  return { platform, architecture, libc };
});

export const decodeCompanionManifest = Effect.fn("FeatureInstallation.decodeManifest")(function* (
  bytes: Uint8Array,
) {
  const manifest = yield* Effect.try({
    try: () => decodeManifest(parseJson(bytes), strict),
    catch: invalid("Invalid companion manifest."),
  });
  const targets = new Set<string>();
  for (const variant of manifest.variants) {
    const target = `${variant.platform}/${variant.architecture}/${"libc" in variant ? variant.libc : ""}`;
    if (
      targets.has(target) ||
      variant.release.pluginId !== manifest.pluginId ||
      variant.release.releaseId !== manifest.releaseId
    ) {
      return yield* new ProviderInstallationError({
        problem: "Companion variants must share one release and use distinct targets.",
      });
    }
    yield* Effect.try({
      try: () => {
        decodeFeaturePluginSelection({
          format: 1,
          plugins: [{ enabled: true, release: variant.release }],
        });
        for (const worker of variant.release.projectWorkers ?? []) {
          for (const resource of worker.resources ?? []) {
            if (
              resource.platforms.length !== 1 ||
              resource.platforms[0] !== variant.platform ||
              resource.architectures.length !== 1 ||
              resource.architectures[0] !== variant.architecture
            ) {
              throw new Error("Worker resource target differs from the companion variant.");
            }
          }
        }
      },
      catch: invalid("Invalid feature release in the companion manifest."),
    });
    targets.add(target);
  }
  return manifest;
});

export const selectCompanionVariant = Effect.fn("FeatureInstallation.selectVariant")(function* (
  bytes: Uint8Array,
) {
  const manifest = yield* decodeCompanionManifest(bytes);
  const { platform, architecture, libc } = yield* companionHostTarget;
  const napi = yield* NodeApiVersion;
  const variant = manifest.variants.find(
    (candidate) =>
      candidate.platform === platform &&
      candidate.architecture === architecture &&
      ("libc" in candidate ? candidate.libc : undefined) === libc &&
      candidate.minNapi <= napi,
  );
  if (!variant) {
    return yield* new ProviderInstallationError({
      problem: `No companion variant supports ${platform}/${architecture}${libc ? `/${libc}` : ""} with Node-API ${napi}.`,
    });
  }
  return variant;
});

function validateFeatureInventory(inventory: FeatureInventory, variant: FeatureCompanionVariant) {
  const { release, inventorySha256, platform, architecture } = variant;
  const { targets } = inventory;
  if (
    inventory.pluginId !== release.pluginId ||
    inventory.releaseId !== release.releaseId ||
    inventory.platforms.length !== 1 ||
    inventory.platforms[0] !== platform ||
    inventory.architectures.length !== 1 ||
    inventory.architectures[0] !== architecture ||
    (release.artifacts.web !== undefined &&
      (targets.web === undefined ||
        release.artifacts.web.entry !== `${WEB_INSTALLED_PREFIX}${inventorySha256}/${targets.web}`))
  ) {
    throw new Error("Feature inventory identity or target differs from the companion variant.");
  }
  for (const [target, entry] of Object.entries(targets)) {
    assertArtifactPath(entry);
    if (!entry.startsWith(`${target}/`)) {
      throw new Error("Feature targets must be in their own directories.");
    }
  }
  const directories = validateArtifactPaths(inventory.files, MAX_FEATURE_BYTES, true);
  const files = new Map(inventory.files.map((file) => [file.path, file]));
  const workers = "projectWorkers" in release ? (release.projectWorkers ?? []) : [];
  const resources = workers.flatMap((worker) => worker.resources ?? []);
  const helpers = release.resources ?? [];
  const releaseResourceTarget =
    "resources/" + featureResourceDirectory(release.pluginId, release.releaseId);
  if ((resources.length > 0 || helpers.length > 0) && targets.resources !== releaseResourceTarget) {
    throw new Error("Feature resources must be in their release directory.");
  }
  for (const helper of helpers) {
    const file = files.get(`${targets.resources}/${helper.path}`);
    if (
      !helper.platforms.includes(platform) ||
      !helper.architectures.includes(architecture) ||
      file?.sha256 !== helper.sha256 ||
      file.size > MAX_FEATURE_SCRIPT_BYTES
    ) {
      throw new Error("Task resource differs from its declaration or target.");
    }
  }
  for (const resource of resources) {
    const file = files.get(`${targets.resources}/${resource.path}`);
    if (
      resource.platforms.length !== 1 ||
      resource.platforms[0] !== platform ||
      resource.architectures.length !== 1 ||
      resource.architectures[0] !== architecture ||
      file?.sha256 !== resource.sha256 ||
      file.size !== resource.size ||
      (resource.kind === "native-worker" && file.mode !== 0o555)
    ) {
      throw new Error("Worker resource differs from its declaration.");
    }
  }
  return {
    directories,
    hasReleaseResources:
      targets.resources === releaseResourceTarget && directories.has(releaseResourceTarget),
  };
}

const verifyCompanionInventory = Effect.fn("FeatureInstallation.verifyCompanionInventory")(
  function* (inventoryBytes: Uint8Array, variant: FeatureCompanionVariant) {
    const digest = yield* Digest.Digest;
    if ((yield* digest.digestHex(Digest.sha256, inventoryBytes)) !== variant.inventorySha256) {
      return yield* new ProviderInstallationError({
        problem: "Inventory SHA-256 differs from the companion manifest.",
      });
    }
    return yield* Effect.try({
      try: () => {
        const inventory = decodeInventory(parseJson(inventoryBytes), strict);
        return { inventory, ...validateFeatureInventory(inventory, variant) };
      },
      catch: invalid("Invalid feature inventory or worker resources."),
    });
  },
);

export const readPinnedCompanionVariant = Effect.fn("FeatureInstallation.readPinnedVariant")(
  function* (lockBytes: Uint8Array, pin: string) {
    yield* verifyCompanionPin(lockBytes, pin);
    return yield* selectCompanionVariant(lockBytes);
  },
);

export const validateCompanionHostCompatibility = Effect.fn(
  "FeatureInstallation.validateHostCompatibility",
)((variant: FeatureCompanionVariant) =>
  Effect.try({
    try: () => {
      const { release, platform } = variant;
      validateFeatureReleaseCompatibility(release, featureHostCompatibility);
      if (
        release.artifacts.web !== undefined &&
        release.reactVersion !== featureHostCompatibility.reactVersion
      ) {
        throw new Error("Feature companion requires a different React version.");
      }
      if (
        platform === "win32" &&
        release.projectWorkers?.some((worker) =>
          worker.resources?.some(({ kind }) => kind === "native-worker"),
        )
      ) {
        throw new Error("Native feature workers are unsupported on Windows.");
      }
    },
    catch: (cause) =>
      new ProviderInstallationError({
        problem: cause instanceof Error ? cause.message : "Unsupported feature companion.",
        cause,
      }),
  }),
);

export const expandFeatureWorkerResource = Effect.fn("FeatureInstallation.expandWorkerResource")(
  function* (bytes: Uint8Array, expansion: NonNullable<FeatureProjectWorkerResource["gzip"]>) {
    const digest = yield* Digest.Digest;
    const corrupt = (cause?: unknown) =>
      new ProviderInstallationError({
        problem: "Expanded worker resource size or SHA-256 differs from its declaration.",
        cause,
      });
    // Native gunzip, not DecompressionStream: engines expand to about 150 MB inside the plugin
    // startup limit, and streaming them through JavaScript is several times slower under load.
    // maxOutputLength stops an archive that expands past its declared size.
    const expanded = yield* Effect.callback<Uint8Array, ProviderInstallationError>((resume) => {
      NodeZlib.gunzip(bytes, { maxOutputLength: expansion.size }, (cause, result) => {
        resume(cause ? Effect.fail(corrupt(cause)) : Effect.succeed(result));
      });
    });
    if (
      expanded.byteLength !== expansion.size ||
      (yield* digest.digestHex(Digest.sha256, expanded)) !== expansion.sha256
    ) {
      return yield* corrupt();
    }
    return expanded;
  },
);

const verifyCompanionManifests = (
  inventory: FeatureInventory,
  variant: FeatureCompanionVariant,
  files: ReadonlyMap<string, Uint8Array>,
) =>
  Effect.try({
    try: () => {
      const { node, web } = variant.release.artifacts;
      for (const [entry, artifact] of [
        [inventory.targets.node, node],
        [inventory.targets.web, web],
      ] as const) {
        if (artifact === undefined) continue;
        if (entry === undefined) throw new Error("Artifact is missing its federation manifest.");
        const bytes = files.get(entry);
        if (!bytes) throw new Error("Artifact is missing its federation manifest.");
        validateManifest(bytes, entry, artifact.expose, files, "feature");
      }
    },
    catch: invalidFederationManifest,
  });

const verifyCompanionExpansions = Effect.fn("FeatureInstallation.verifyCompanionExpansions")(
  function* (
    targets: FeatureInventory["targets"],
    variant: FeatureCompanionVariant,
    files: ReadonlyMap<string, Uint8Array>,
  ) {
    const verifiedExpansions = new Set<string>();
    for (const worker of variant.release.projectWorkers ?? []) {
      for (const resource of worker.resources ?? []) {
        if (!resource.gzip) continue;
        const file = targets.resources + "/" + resource.path;
        const key = file + ":" + resource.gzip.sha256 + ":" + resource.gzip.size;
        if (verifiedExpansions.has(key)) continue;
        yield* expandFeatureWorkerResource(files.get(file)!, resource.gzip);
        verifiedExpansions.add(key);
      }
    }
  },
);

const companionArtifact = (
  inventoryBytes: Uint8Array,
  inventory: FeatureInventory,
  files: ReadonlyMap<string, Uint8Array>,
) => ({
  inventoryBytes,
  files,
  targets: inventory.targets,
  modes: new Map(inventory.files.map((file) => [file.path, file.mode])),
});

const readCompanionArtifact = Effect.fn("FeatureInstallation.readCompanionArtifact")(function* (
  directory: string,
  variant: FeatureCompanionVariant,
  mode: InstallationMode,
) {
  const path = yield* Path.Path;
  const fileRoot = path.join(directory, "files");
  yield* requireDirectory(directory);
  yield* requireDirectory(fileRoot);
  const inventoryBytes = yield* readPluginFile(
    path.join(directory, "inventory.json"),
    MAX_METADATA_BYTES,
  );
  const { inventory, directories, hasReleaseResources } = yield* verifyCompanionInventory(
    inventoryBytes,
    variant,
  );
  const files = yield* readArtifactFiles(fileRoot, inventory.files, directories, mode);
  yield* verifyCompanionManifests(inventory, variant, files);
  const resourceRoot = hasReleaseResources ? path.join(fileRoot, "resources") : undefined;
  return { ...companionArtifact(inventoryBytes, inventory, files), resourceRoot };
});

/** The full check, for files that are being installed or packaged. */
export const verifyCompanionArtifact = Effect.fn("FeatureInstallation.verifyCompanionArtifact")(
  function* (
    directory: string,
    variant: FeatureCompanionVariant,
    mode: InstallationMode = "installed",
  ) {
    const artifact = yield* readCompanionArtifact(directory, variant, mode);
    yield* verifyCompanionExpansions(artifact.targets, variant, artifact.files);
    return artifact;
  },
);

/**
 * Rechecks every stored file of an installed companion without expanding its worker resources.
 * The full check passed on the same pinned bytes at install, and staging checks each expansion
 * again before a worker can use it.
 */
export const verifyInstalledCompanionArtifact = (
  directory: string,
  variant: FeatureCompanionVariant,
) => readCompanionArtifact(directory, variant, "installed");

export const acquireCompanionArtifact = Effect.fn("FeatureInstallation.acquireCompanionArtifact")(
  function* <E, R>(
    variant: FeatureCompanionVariant,
    readFile: (file: string, limit: number, exactSize?: number) => Effect.Effect<Uint8Array, E, R>,
  ) {
    const digest = yield* Digest.Digest;
    const inventoryBytes = yield* readFile("inventory.json", MAX_METADATA_BYTES);
    const { inventory } = yield* verifyCompanionInventory(inventoryBytes, variant);
    const files = new Map<string, Uint8Array>();
    for (const file of inventory.files) {
      const bytes = yield* readFile("files/" + file.path, file.size, file.size);
      if (
        bytes.length !== file.size ||
        (yield* digest.digestHex(Digest.sha256, bytes)) !== file.sha256
      ) {
        return yield* new ProviderInstallationError({
          problem: "Artifact file size or SHA-256 differs from inventory.",
        });
      }
      files.set(file.path, bytes);
    }
    yield* verifyCompanionManifests(inventory, variant, files);
    yield* verifyCompanionExpansions(inventory.targets, variant, files);
    return companionArtifact(inventoryBytes, inventory, files);
  },
);
