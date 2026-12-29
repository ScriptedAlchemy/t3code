import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { canonicalizeJson } from "@t3tools/contracts/canonicalDigest";
import {
  type DesktopPackagedPluginDefaults,
  FeatureInstallPointer,
  LocalFeatureInstallPointer,
  LocalProviderInstallPointer,
  ProviderInstallPointer,
  VaultInstallPointer,
} from "@t3tools/contracts/desktopBootstrap";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  ArtifactPath,
  type InstallationMode,
  MAX_METADATA_BYTES,
  ProviderInstallationError,
  WEB_INSTALLED_PREFIX,
  assertArtifactPath,
  invalidFederationManifest,
  isProviderInstallationError,
  parseJson,
  readArtifactFiles,
  readPluginFile,
  requireDirectory,
  validateArtifactPaths,
  validateManifest,
} from "./artifactInstallation.ts";
import {
  readPinnedCompanionVariant,
  validateCompanionHostCompatibility,
  verifyInstalledCompanionArtifact,
} from "./featureInstallation.ts";
import {
  decodeInstalledFeatureSelection,
  isBundledFeatureRelease,
  toFeatureUiRelease,
  validateFeatureReleaseCompatibility,
  validateFeatureHostCompatibility,
  type ActiveFeatureSelection,
  type BrowserFeatureRelease,
  type FeaturePluginRelease,
  InstalledFeatureSelection,
} from "./featureRelease.ts";
import type { FeatureCompanionFiles } from "./featureServer.ts";
import { featureHostCompatibility } from "./featureSharing.ts";
import { uiContributionId, validateUiReleaseCompatibility } from "./uiMetadata.ts";
import {
  BUILT_IN_PROVIDER_PLUGIN_ID,
  ProviderPluginSelection,
  ProviderPluginRelease,
  resolveRemoteProviderRelease,
  validateRemoteProviderUrl,
} from "./release.ts";
import {
  type SecretProviderPluginRelease,
  decodeSecretProviderPluginSelection,
} from "./secretProviderRelease.ts";
import { validateSecretProviderCompatibility } from "./secretProviderSharing.ts";

export {
  MAX_METADATA_BYTES,
  ProviderInstallationError,
  WEB_INSTALLED_PREFIX,
  isProviderInstallationError,
  readPluginFile,
  requireDirectory,
} from "./artifactInstallation.ts";

export const WEB_SELECTION_PATH = "/federation/provider-plugins.json";

export const MAX_ACTIVATION_BYTES = 2 * MAX_METADATA_BYTES + 1024;
export const MAX_INSTALLATION_BYTES = 64 * 1024 * 1024;
// Keep the former single-companion byte ceiling across all companions in a selection.
const MAX_COMPANION_SELECTION_BYTES = 512 * 1024 * 1024;
const MAX_SELECTED_PLUGINS = 128;
const Sha256 = LocalProviderInstallPointer.fields.lockSha256;
const isSha256 = Schema.is(Sha256);
const identityFields = {
  pluginId: ProviderPluginRelease.fields.pluginId,
  releaseId: ProviderPluginRelease.fields.releaseId,
};
const Inventory = Schema.Struct({
  format: Schema.Literal(1),
  ...identityFields,
  platforms: Schema.NonEmptyArray(Schema.Literals(["linux", "darwin", "win32"])),
  architectures: Schema.NonEmptyArray(Schema.Literals(["arm64", "x64"])),
  /** Only a vault has no web target. */
  targets: Schema.Struct({
    node: Schema.optionalKey(ArtifactPath),
    web: Schema.optionalKey(ArtifactPath),
  }),
  files: Schema.NonEmptyArray(
    Schema.Struct({
      path: ArtifactPath,
      sha256: Sha256,
      size: Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(0),
        Schema.isLessThanOrEqualTo(MAX_INSTALLATION_BYTES),
      ),
      mode: Schema.Literals([0o444, 0o555]),
    }),
  ).check(Schema.isMaxLength(16_384)),
});
type Inventory = typeof Inventory.Type;

const Lock = Schema.Struct({
  format: Schema.Literal(1),
  plugins: Schema.Array(
    Schema.Struct({ ...identityFields, descriptorSha256: Sha256, inventorySha256: Sha256 }),
  ).check(Schema.isMaxLength(128)),
});

/**
 * A paired feature names its companion in this file. The lock covers it like any other file, so
 * T3 versions that do not know it still accept the distribution.
 */
const FEATURE_COMPANION_DECLARATION = "node/t3-companion.json";
/** Operator pins by feature. Kept out of the activation record, which older versions must read. */
const FEATURE_COMPANION_PINS = "companions.json";
const DISABLED_FEATURE_DEFAULTS = "disabled-defaults.json";

const FeatureCompanionDeclaration = Schema.Struct({
  format: Schema.Literal(1),
  /** The companion's plugin ID. */
  pluginId: ProviderPluginRelease.fields.pluginId,
  /** Variables that together replace the saved companion. */
  environment: Schema.Array(Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9_]{0,127}$/))).check(
    Schema.isMaxLength(8),
  ),
});
const decodeCompanionDeclaration = Schema.decodeUnknownSync(FeatureCompanionDeclaration);

const FeatureCompanionPins = Schema.Struct({
  format: Schema.Literal(1),
  companions: Schema.Record(ProviderPluginRelease.fields.pluginId, Sha256),
});
const decodeCompanionPins = Schema.decodeUnknownSync(FeatureCompanionPins);
const encodeCompanionPins = Schema.encodeEffect(Schema.fromJsonString(FeatureCompanionPins));

const DisabledFeatureDefaults = Schema.Struct({
  format: Schema.Literal(1),
  plugins: Schema.Array(ProviderPluginRelease.fields.pluginId),
});
const decodeDisabledDefaults = Schema.decodeUnknownSync(DisabledFeatureDefaults);
const encodeDisabledDefaults = Schema.encodeEffect(Schema.fromJsonString(DisabledFeatureDefaults));
const encodeFeatureSelection = Schema.encodeEffect(
  Schema.fromJsonString(InstalledFeatureSelection),
);

const Activation = Schema.Struct({
  format: Schema.Literal(1),
  active: Schema.Unknown,
  previous: Schema.optionalKey(Schema.Unknown),
});

const decodeInventory = Schema.decodeUnknownSync(Inventory);
const decodeLock = Schema.decodeUnknownSync(Lock);
const decodeLocalProviderPointer = Schema.decodeUnknownSync(LocalProviderInstallPointer);
const decodeFeaturePointer = Schema.decodeUnknownSync(FeatureInstallPointer);
type FeatureDistributionPointer = Extract<LocalFeatureInstallPointer, { format: 1 }>;
type CompanionPointer = Extract<LocalFeatureInstallPointer, { format: 2 }>;
const decodeFeatureDistributionPointer = Schema.decodeUnknownSync(
  LocalFeatureInstallPointer.members[0],
);
const decodeVaultPointer = Schema.decodeUnknownSync(VaultInstallPointer);
const decodePointer = Schema.decodeUnknownSync(ProviderInstallPointer);
const decodeActivation = Schema.decodeUnknownSync(Activation);
const decodeSelection = Schema.decodeEffect(Schema.fromJsonString(ProviderPluginSelection));
const strict = { onExcessProperty: "error" } as const;
const encoder = new TextEncoder();

interface VerifiedRelease {
  readonly digest: string;
  readonly inventoryBytes: Uint8Array;
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly modes: ReadonlyMap<string, number>;
}

export type LocalRelease = Pick<ProviderPluginRelease, "pluginId" | "releaseId" | "artifacts">;
type LocalFeatureRelease = Extract<FeaturePluginRelease, { format: 1 | 2 }> | BrowserFeatureRelease;
type LocalArtifactRelease = LocalRelease | BrowserFeatureRelease | SecretProviderPluginRelease;
type PluginKind = "provider" | "feature" | "vault";
export interface LocalSelection<Release extends LocalArtifactRelease | FeaturePluginRelease> {
  readonly format: 1;
  readonly plugins: ReadonlyArray<{ readonly enabled: boolean; readonly release: Release }>;
}

interface LocalInstallation<Selection> {
  readonly selection: Selection;
  readonly webFiles: ReadonlyMap<string, Uint8Array>;
  readonly nodeFiles: ReadonlyMap<string, Uint8Array>;
  readonly unavailable: ReadonlyArray<{ readonly pluginId: string; readonly reason: string }>;
}

export type ProviderInstallation = LocalInstallation<ProviderPluginSelection>;
export interface FeatureCompanionUse {
  readonly companionPluginId: string;
  readonly environment: ReadonlyArray<string>;
  /** The same companion when it is also an enabled feature, with every file verified. */
  readonly enabled: FeatureCompanionFiles | undefined;
}
export type FeatureInstallation = LocalInstallation<ActiveFeatureSelection> & {
  readonly resourceRoots: ReadonlyMap<string, string>;
  /** Enabled features that declare a companion, by the feature's plugin ID. */
  readonly companionUses: ReadonlyMap<string, FeatureCompanionUse>;
};

const decodeMetadata = <A>(problem: string, parse: () => A) =>
  Effect.try({ try: parse, catch: (cause) => new ProviderInstallationError({ problem, cause }) });

const verifyArtifact = Effect.fn("PluginInstallation.verifyArtifact")(function* (
  kind: PluginKind,
  directory: string,
  release: LocalArtifactRelease,
  inventorySha256: string,
  remainingBytes = MAX_INSTALLATION_BYTES,
  mode: InstallationMode = "installed",
) {
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const fileRoot = path.join(directory, "files");
  yield* requireDirectory(directory);
  yield* requireDirectory(fileRoot);
  const inventoryBytes = yield* readPluginFile(
    path.join(directory, "inventory.json"),
    MAX_METADATA_BYTES,
  );
  if ((yield* digest.digestHex(Digest.sha256, inventoryBytes)) !== inventorySha256) {
    return yield* new ProviderInstallationError({
      problem: "Inventory SHA-256 differs from the lock.",
    });
  }
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const { inventory, directories } = yield* Effect.try({
    try: () => {
      const result = decodeInventory(parseJson(inventoryBytes), strict);
      if (
        !result.platforms.some((item) => item === platform) ||
        !result.architectures.some((item) => item === architecture)
      ) {
        throw new Error(`The ${kind} does not support this platform or architecture.`);
      }
      const directories = validateInventory(
        result,
        release,
        inventorySha256,
        remainingBytes - inventoryBytes.length,
      );
      return { inventory: result, directories };
    },
    catch: (cause) =>
      new ProviderInstallationError({
        problem: `Invalid ${kind} inventory or incompatible target.`,
        cause,
      }),
  });

  const files = yield* readArtifactFiles(fileRoot, inventory.files, directories, mode);
  yield* Effect.try({
    try: () => {
      const { artifacts } = release;
      const checkManifest = (entry: string, expose: string) => {
        const bytes = files.get(entry);
        if (!bytes) throw new Error("Artifact is missing its federation manifest.");
        validateManifest(bytes, entry, expose, files, kind);
        return bytes;
      };
      if ("node" in artifacts) checkManifest(artifacts.node.entry, artifacts.node.expose);
      if (!("web" in artifacts) || inventory.targets.web === undefined) return;
      const web = checkManifest(inventory.targets.web, artifacts.web.expose);
      if (!("node" in artifacts) && "effectVersion" in release) {
        validateBrowserEffectVersion(web, release.effectVersion);
      }
    },
    catch: invalidFederationManifest,
  });
  return {
    digest: inventorySha256,
    inventoryBytes,
    files,
    modes: new Map(inventory.files.map((file) => [file.path, file.mode])),
  };
});

export const verifyProviderArtifact = (
  directory: string,
  release: ProviderPluginRelease,
  inventorySha256: string,
  remainingBytes?: number,
) => verifyArtifact("provider", directory, release, inventorySha256, remainingBytes);

export const verifyFeatureArtifact = (
  directory: string,
  release: LocalFeatureRelease,
  inventorySha256: string,
) => verifyArtifact("feature", directory, release, inventorySha256);

export const verifyVaultArtifact = (
  directory: string,
  release: SecretProviderPluginRelease,
  inventorySha256: string,
) => verifyArtifact("vault", directory, release, inventorySha256);

const decodeWebShares = Schema.decodeUnknownSync(
  Schema.Struct({
    shared: Schema.Array(
      Schema.Struct({ name: Schema.String, requiredVersion: Schema.optionalKey(Schema.Unknown) }),
    ),
  }),
);

function validateBrowserEffectVersion(manifest: Uint8Array, effectVersion: string) {
  const { shared } = decodeWebShares(parseJson(manifest));
  for (const share of shared) {
    if (share.name !== "effect" && !share.name.startsWith("effect/")) continue;
    const exactVersion =
      typeof share.requiredVersion === "string"
        ? /^=?\s*v?(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)$/.exec(
            share.requiredVersion.trim(),
          )?.[1]
        : undefined;
    if (exactVersion !== undefined && exactVersion !== effectVersion) {
      throw new Error("The web federation manifest requires a different Effect version.");
    }
  }
}

function validateInventory(
  inventory: Inventory,
  release: LocalArtifactRelease,
  digest: string,
  remainingBytes: number,
) {
  const { artifacts } = release;
  const { node, web } = inventory.targets;
  if (
    inventory.pluginId !== release.pluginId ||
    inventory.releaseId !== release.releaseId ||
    node !== ("node" in artifacts ? artifacts.node.entry : undefined) ||
    ("web" in artifacts ? artifacts.web.entry : undefined) !==
      (web === undefined ? undefined : `${WEB_INSTALLED_PREFIX}${digest}/${web}`)
  ) {
    throw new Error("Inventory identity or target differs from the descriptor.");
  }
  for (const [target, entry] of Object.entries(inventory.targets)) {
    assertArtifactPath(entry);
    if (!entry.startsWith(`${target}/`)) {
      throw new Error("Manifests must be in their own target directories.");
    }
  }
  if (node === undefined && inventory.files.some(({ path }) => !path.startsWith("web/"))) {
    throw new Error("Browser-only artifacts must contain only web files.");
  }
  if (web === undefined && inventory.files.some(({ path }) => !path.startsWith("node/"))) {
    throw new Error("Server-only artifacts must contain only node files.");
  }
  return validateArtifactPaths(inventory.files, remainingBytes, false);
}

export const providerInstallationRoot = Effect.fn("ProviderInstallation.root")(function* (
  stateDir: string,
) {
  const path = yield* Path.Path;
  return path.join(stateDir, "plugin-artifacts");
});

export const featureInstallationRoot = Effect.fn("FeatureInstallation.root")(function* (
  stateDir: string,
) {
  const path = yield* Path.Path;
  return path.join(stateDir, "feature-artifacts");
});

export const vaultInstallationRoot = Effect.fn("VaultInstallation.root")(function* (
  stateDir: string,
) {
  const path = yield* Path.Path;
  return path.join(stateDir, "vault-artifacts");
});

const readActivation = Effect.fn("PluginInstallation.readActivation")(
  function* (kind: PluginKind, root: string, options?: { readonly recoverMalformed: boolean }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const info = yield* fs.lstat(root).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (info === undefined) return undefined;
    if (info.type !== "Directory") {
      return yield* new ProviderInstallationError({
        problem: `Invalid ${kind} installation directory.`,
      });
    }
    const bytes = yield* readPluginFile(
      path.join(root, "activation.json"),
      MAX_ACTIVATION_BYTES,
    ).pipe(
      Effect.catchIf(
        (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (!bytes) return undefined;
    const decoded = decodeMetadata(`Invalid ${kind} activation.`, () =>
      decodeActivation(parseJson(bytes), strict),
    );
    return yield* options?.recoverMalformed
      ? decoded.pipe(Effect.orElseSucceed(() => undefined))
      : decoded;
  },
  (effect, kind) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderInstallationError({ problem: `Cannot read ${kind} activation.`, cause }),
      ),
    ),
);

export const readProviderActivation = (
  root: string,
  options?: { readonly recoverMalformed: boolean },
) => readActivation("provider", root, options);

export const readFeatureActivation = (
  root: string,
  options?: { readonly recoverMalformed: boolean },
) => readActivation("feature", root, options);

export const readVaultActivation = (root: string) => readActivation("vault", root);

const readDistributionPointer = Effect.fn("PluginInstallation.readDistributionPointer")(function* <
  Pointer extends { readonly lockSha256: string },
>(
  root: string,
  pin: string | undefined,
  decode: (input: unknown, options: typeof strict) => Pointer,
) {
  const path = yield* Path.Path;
  yield* requireDirectory(root);
  const bytes = yield* readPluginFile(path.join(root, "selection.json"), MAX_METADATA_BYTES);
  const pointer = yield* decodeMetadata("Invalid distribution selection file.", () =>
    decode(parseJson(bytes), strict),
  );
  if (pin !== undefined && pin !== pointer.lockSha256) {
    return yield* new ProviderInstallationError({
      problem: "Operator pin differs from selection lock SHA-256.",
    });
  }
  return pointer;
});

/** Reads a lock that a verified installation already matched to its pin. */
export const readPluginLock = (bytes: Uint8Array) => decodeLock(parseJson(bytes), strict);

/**
 * Copies a published distribution into an empty directory. The pin covers the lock, and the lock
 * covers every other file, so nothing unverified reaches the directory except `selection.json`,
 * which `readProviderDistribution` and `readFeatureDistribution` check against the lock.
 */
export const downloadDistribution = Effect.fn("PluginInstallation.downloadDistribution")(function* <
  E,
  R,
>(
  directory: string,
  pin: string,
  readFile: (file: string, limit: number, exactSize?: number) => Effect.Effect<Uint8Array, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const write = Effect.fnUntraced(function* (file: string, bytes: Uint8Array, mode = 0o600) {
    const target = path.join(directory, file);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.writeFile(target, bytes, { mode });
  });
  const verify = Effect.fnUntraced(function* (bytes: Uint8Array, sha256: string) {
    if ((yield* digest.digestHex(Digest.sha256, bytes)) !== sha256) {
      return yield* new ProviderInstallationError({
        problem: "The downloaded files do not match the published SHA-256.",
      });
    }
  });
  const lockBytes = yield* readFile("lock.json", MAX_METADATA_BYTES);
  yield* verify(lockBytes, pin);
  const lock = yield* decodeMetadata("Invalid plugin lock.", () => readPluginLock(lockBytes));
  yield* write("lock.json", lockBytes);
  yield* write("selection.json", yield* readFile("selection.json", MAX_METADATA_BYTES));
  let remainingBytes = MAX_INSTALLATION_BYTES;
  for (const { inventorySha256 } of lock.plugins) {
    const base = `installed/${inventorySha256}`;
    const inventoryBytes = yield* readFile(`${base}/inventory.json`, MAX_METADATA_BYTES);
    yield* verify(inventoryBytes, inventorySha256);
    const { files } = yield* decodeMetadata("Invalid plugin inventory.", () => {
      const inventory = decodeInventory(parseJson(inventoryBytes), strict);
      validateArtifactPaths(inventory.files, remainingBytes, false);
      return inventory;
    });
    yield* write(`${base}/inventory.json`, inventoryBytes);
    // One at a time: simple static servers reset parallel connections.
    for (const file of files) {
      const name = `${base}/files/${file.path}`;
      const bytes = yield* readFile(name, file.size, file.size);
      yield* verify(bytes, file.sha256);
      yield* write(name, bytes, file.mode);
      remainingBytes -= file.size;
    }
  }
});

export const readProviderDistribution = Effect.fn("ProviderInstallation.readDistribution")(
  function* (root: string, pin?: string) {
    const pointer = yield* readDistributionPointer(root, pin, decodeLocalProviderPointer);
    return yield* verifyLocalProviderInstallation(root, pointer, "distribution");
  },
  Effect.mapError((cause) =>
    isProviderInstallationError(cause)
      ? cause
      : new ProviderInstallationError({ problem: "Cannot read provider distribution.", cause }),
  ),
);

export const readFeatureDistribution = Effect.fn("FeatureInstallation.readDistribution")(
  function* (root: string, pin: string) {
    if (!isSha256(pin)) {
      return yield* new ProviderInstallationError({ problem: "Expected a trusted SHA-256 pin." });
    }
    const pointer = yield* readDistributionPointer(root, pin, decodeFeatureDistributionPointer);
    const distribution = yield* verifyLocalFeatureInstallation(root, pointer, "distribution");
    yield* readCompanionDeclaration(distribution);
    return distribution;
  },
  Effect.mapError((cause) =>
    isProviderInstallationError(cause)
      ? cause
      : new ProviderInstallationError({ problem: "Cannot read feature distribution.", cause }),
  ),
);

export const readVaultDistribution = Effect.fn("VaultInstallation.readDistribution")(
  function* (root: string, pin: string) {
    if (!isSha256(pin)) {
      return yield* new ProviderInstallationError({ problem: "Expected a trusted SHA-256 pin." });
    }
    const pointer = yield* readDistributionPointer(root, pin, decodeVaultPointer);
    return yield* verifyLocalVaultInstallation(root, pointer, "distribution");
  },
  Effect.mapError((cause) =>
    isProviderInstallationError(cause)
      ? cause
      : new ProviderInstallationError({ problem: "Cannot read vault distribution.", cause }),
  ),
);

const verifyLocalVaultInstallation = Effect.fn("VaultInstallation.verifyLocal")(function* (
  root: string,
  pointer: VaultInstallPointer,
  mode: InstallationMode,
) {
  const requested = yield* decodeMetadata("Invalid vault selection.", () =>
    decodeSecretProviderPluginSelection(
      JSON.parse(pointer.environment.T3CODE_SECRET_PROVIDER_PLUGINS),
    ),
  );
  if (requested.plugins.some(({ release }) => release.pluginId === BUILT_IN_PROVIDER_PLUGIN_ID)) {
    return yield* new ProviderInstallationError({
      problem: "An installed vault plugin cannot replace a built-in one.",
    });
  }
  const verified = yield* verifyLocalInstallation(
    "vault",
    root,
    pointer,
    requested,
    mode,
    validateSecretProviderCompatibility,
  );
  const { selection } = verified.installation;
  const digests = new Map(verified.artifacts.map(({ release, digest }) => [release, digest]));
  const plugins = selection.plugins.map((plugin) => {
    const digest = digests.get(plugin.release);
    if (digest === undefined) return plugin;
    const { node } = plugin.release.artifacts;
    const entry = `${WEB_INSTALLED_PREFIX}${digest}/${node.entry}`;
    return { ...plugin, release: { ...plugin.release, artifacts: { node: { ...node, entry } } } };
  });
  return {
    ...verified,
    installation: { ...verified.installation, selection: { ...selection, plugins } },
  };
});

/** Verifies the saved vault selection offline. A damaged vault stays selected but disabled. */
export const verifyVaultInstallation = Effect.fn("VaultInstallation.verify")(function* (
  root: string,
  input: unknown,
) {
  const pointer = yield* decodeMetadata("Invalid vault activation pointer.", () =>
    decodeVaultPointer(input, strict),
  );
  return yield* verifyLocalVaultInstallation(root, pointer, "installed");
});

/** What a server starts with. Undefined when no vault was ever installed. */
export const readVaultInstallation = Effect.fn("VaultInstallation.read")(function* (
  stateDir: string,
) {
  const root = yield* vaultInstallationRoot(stateDir);
  const activation = yield* readVaultActivation(root);
  return activation && (yield* verifyVaultInstallation(root, activation.active)).installation;
});

const verifyLocalProviderInstallation = Effect.fn("ProviderInstallation.verifyLocal")(function* (
  root: string,
  pointer: LocalProviderInstallPointer,
  mode: InstallationMode,
) {
  const selection = yield* decodeSelection(
    pointer.environment.T3CODE_PROVIDER_PLUGINS,
    strict,
  ).pipe(
    Effect.mapError(
      (cause) => new ProviderInstallationError({ problem: "Invalid provider selection.", cause }),
    ),
  );
  return yield* verifyLocalInstallation("provider", root, pointer, selection, mode);
});

export const featureInventoryName = Effect.fn("FeatureInstallation.inventoryName")(function* (
  installed: string,
  digest: string,
  pin: string,
  isolate = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const privateName = digest + "." + pin;
  if (isolate) return privateName;
  return yield* fs.lstat(path.join(installed, privateName)).pipe(
    Effect.as(privateName),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(digest),
    ),
  );
});

const readCompanionDeclaration = (local: {
  readonly inventorySha256: string;
  readonly installation: Pick<FeatureInstallation, "nodeFiles">;
}) => {
  const bytes = local.installation.nodeFiles.get(
    `${WEB_INSTALLED_PREFIX}${local.inventorySha256}/${FEATURE_COMPANION_DECLARATION}`,
  );
  // Strict, so a distribution that names its own companion digest is refused.
  return bytes === undefined
    ? Effect.undefined
    : decodeMetadata("Invalid feature companion declaration.", () =>
        decodeCompanionDeclaration(parseJson(bytes), strict),
      );
};

const verifyLocalFeatureInstallation = Effect.fn("FeatureInstallation.verifyLocal")(function* (
  root: string,
  pointer: FeatureDistributionPointer,
  mode: InstallationMode,
  remainingBytes = MAX_INSTALLATION_BYTES,
) {
  const selection = yield* decodeMetadata("Invalid feature selection.", () =>
    decodeInstalledFeatureSelection(JSON.parse(pointer.environment.T3CODE_FEATURE_PLUGINS)),
  );
  if (
    selection.plugins.length !== 1 ||
    (mode === "distribution" && !selection.plugins[0]?.enabled)
  ) {
    return yield* new ProviderInstallationError({
      problem: "Expected one enabled feature release.",
    });
  }
  const { enabled, release } = selection.plugins[0]!;
  if ("operations" in release && !isBundledFeatureRelease(release)) {
    return yield* new ProviderInstallationError({ problem: "Unsupported local feature release." });
  }
  const verified = yield* verifyLocalInstallation(
    "feature",
    root,
    pointer,
    { format: 1, plugins: [{ enabled, release }] },
    mode,
    (release) => {
      if ("operations" in release)
        validateFeatureReleaseCompatibility(release, featureHostCompatibility);
      else validateFeatureHostCompatibility(release, featureHostCompatibility);
      validateUiReleaseCompatibility(toFeatureUiRelease(release), featureHostCompatibility);
    },
    remainingBytes,
  );
  return {
    ...verified,
    inventorySha256: release.artifacts.web.entry
      .slice(WEB_INSTALLED_PREFIX.length)
      .split("/", 1)[0]!,
    installation: { ...verified.installation, resourceRoots: new Map<string, string>() },
  };
});

const verifyLocalInstallation = Effect.fn("PluginInstallation.verifyLocal")(
  function* <
    Release extends LocalArtifactRelease,
    Pointer extends LocalProviderInstallPointer | LocalFeatureInstallPointer | VaultInstallPointer,
  >(
    kind: PluginKind,
    root: string,
    pointer: Pointer,
    selection: LocalSelection<Release>,
    mode: InstallationMode,
    checkCompatibility?: (release: Release) => void,
    remainingBytes = MAX_INSTALLATION_BYTES,
  ) {
    const path = yield* Path.Path;
    const digest = yield* Digest.Digest;
    if (selection.plugins.length > MAX_SELECTED_PLUGINS) {
      return yield* new ProviderInstallationError({
        problem: `Too many selected ${kind} releases.`,
      });
    }
    if (mode === "installed") yield* requireDirectory(path.join(root, "locks"));
    const lockPath =
      mode === "installed"
        ? path.join(root, "locks", `${pointer.lockSha256}.json`)
        : path.join(root, "lock.json");
    const lockBytes = yield* readPluginFile(lockPath, MAX_METADATA_BYTES);
    if ((yield* digest.digestHex(Digest.sha256, lockBytes)) !== pointer.lockSha256) {
      return yield* new ProviderInstallationError({
        problem: `The ${kind} lock SHA-256 differs from the pin.`,
      });
    }
    const lock = yield* decodeMetadata(`Invalid ${kind} lock.`, () =>
      decodeLock(parseJson(lockBytes), strict),
    );
    const locked = new Map(lock.plugins.map((entry) => [entry.pluginId, entry]));
    if (
      locked.size !== lock.plugins.length ||
      locked.size !== selection.plugins.length ||
      new Set(selection.plugins.map(({ release }) => release.pluginId)).size !==
        selection.plugins.length
    ) {
      return yield* new ProviderInstallationError({
        problem: `Duplicate ${kind} identity in selection or lock.`,
      });
    }
    const webFiles = new Map<string, Uint8Array>();
    const nodeFiles = new Map<string, Uint8Array>();
    const unavailable: Array<{ pluginId: string; reason: string }> = [];
    const artifacts: Array<VerifiedRelease & { readonly release: Release }> = [];
    const plugins: LocalSelection<Release>["plugins"][number][] = [];
    for (const selected of selection.plugins) {
      const { release } = selected;
      const { artifacts: targets } = release;
      const node = "node" in targets ? targets.node : undefined;
      const web = "web" in targets ? targets.web : undefined;
      const entry = locked.get(release.pluginId);
      const descriptorSha256 = yield* digest.digestHex(
        Digest.sha256,
        encoder.encode(canonicalizeJson(release)),
      );
      if (
        !entry ||
        entry.releaseId !== release.releaseId ||
        entry.descriptorSha256 !== descriptorSha256 ||
        (web !== undefined &&
          !web.entry.startsWith(`${WEB_INSTALLED_PREFIX}${entry.inventorySha256}/web/`)) ||
        (node !== undefined && !node.entry.startsWith("node/"))
      ) {
        return yield* new ProviderInstallationError({
          problem: `The ${kind} descriptor differs from the pinned lock.`,
        });
      }
      yield* decodeMetadata(`Invalid ${kind} artifact path.`, () => {
        if (node !== undefined) assertArtifactPath(node.entry);
        if (web !== undefined) assertArtifactPath(web.entry.slice(WEB_INSTALLED_PREFIX.length));
      });
      if (!selected.enabled) {
        plugins.push(selected);
        continue;
      }
      const installed = path.join(root, "installed");
      const result = yield* decodeMetadata(
        "This plugin was built for a different version of T3 Code.",
        () => checkCompatibility?.(release),
      ).pipe(
        Effect.andThen(requireDirectory(installed)),
        Effect.andThen(
          kind === "feature" && mode === "installed"
            ? featureInventoryName(installed, entry.inventorySha256, pointer.lockSha256)
            : Effect.succeed(entry.inventorySha256),
        ),
        Effect.flatMap((directory) =>
          verifyArtifact(
            kind,
            path.join(installed, directory),
            release,
            entry.inventorySha256,
            remainingBytes,
            mode,
          ),
        ),
        Effect.mapError((cause) =>
          isProviderInstallationError(cause)
            ? cause
            : new ProviderInstallationError({
                problem: `Cannot read ${kind} artifact files.`,
                cause,
              }),
        ),
        Effect.result,
      );
      if (result._tag === "Failure") {
        if (mode === "distribution") return yield* result.failure;
        unavailable.push({ pluginId: release.pluginId, reason: result.failure.message });
        plugins.push({ ...selected, enabled: false });
        continue;
      }
      const artifact = result.success;
      artifacts.push({ ...artifact, release });
      remainingBytes -= artifact.inventoryBytes.length;
      for (const [file, bytes] of artifact.files) {
        const pathname = `${WEB_INSTALLED_PREFIX}${artifact.digest}/${file}`;
        (file.startsWith("web/") ? webFiles : nodeFiles).set(pathname, bytes);
        remainingBytes -= bytes.length;
      }
      plugins.push(selected);
    }
    const installation: LocalInstallation<LocalSelection<Release>> = {
      selection: { ...selection, plugins },
      webFiles,
      nodeFiles,
      unavailable,
    };
    return {
      pointer,
      lockBytes,
      artifacts,
      installation,
      requestedSelection: selection,
      remainingBytes,
    };
  },
  (effect, kind) =>
    effect.pipe(
      Effect.mapError((cause) =>
        isProviderInstallationError(cause)
          ? cause
          : new ProviderInstallationError({ problem: `Invalid ${kind} selection or lock.`, cause }),
      ),
    ),
);

/** Verifies a stored pointer offline. Remote releases are the snapshots taken at registration. */
export const verifyProviderInstallation = Effect.fn("ProviderInstallation.verify")(
  function* (root: string, input: unknown) {
    const pointer = yield* decodeMetadata("Invalid provider activation pointer.", () =>
      decodePointer(input, strict),
    );
    const localPointer = pointer.format === 1 ? pointer : pointer.local;
    const local =
      localPointer === undefined
        ? undefined
        : yield* verifyLocalProviderInstallation(root, localPointer, "installed");
    const remotes = yield* decodeMetadata("Invalid remote provider release.", () =>
      (pointer.format === 2 ? pointer.remotes : []).map(({ source, enabled, release }) => {
        const href = validateRemoteProviderUrl(source);
        return { source: href, enabled, release: resolveRemoteProviderRelease(release, href) };
      }),
    );
    const withRemotes = (selection: ProviderPluginSelection | undefined) => ({
      format: 1 as const,
      plugins: [
        ...(selection?.plugins ?? []),
        ...remotes.map(({ enabled, release }) => ({ enabled, release })),
      ],
    });
    const requestedSelection = withRemotes(local?.requestedSelection);
    const pluginIds = new Set(requestedSelection.plugins.map(({ release }) => release.pluginId));
    if (
      pluginIds.size !== requestedSelection.plugins.length ||
      pluginIds.size > MAX_SELECTED_PLUGINS
    ) {
      return yield* new ProviderInstallationError({
        problem: "Duplicate or too many selected provider releases.",
      });
    }
    const installation: ProviderInstallation = {
      selection: withRemotes(local?.installation.selection),
      webFiles: local?.installation.webFiles ?? new Map(),
      nodeFiles: local?.installation.nodeFiles ?? new Map(),
      unavailable: local?.installation.unavailable ?? [],
    };
    return { pointer, local, remotes, installation, requestedSelection };
  },
  Effect.mapError((cause) =>
    isProviderInstallationError(cause)
      ? cause
      : new ProviderInstallationError({ problem: "Invalid provider selection or lock.", cause }),
  ),
);

const encodeActivation = Schema.encodeEffect(Schema.fromJsonString(Activation));

const encodeLocalActivation = Effect.fn("PluginInstallation.encodeActivation")(
  function* (
    kind: PluginKind,
    active: ProviderInstallPointer | FeatureInstallPointer | VaultInstallPointer,
    previous: unknown,
  ) {
    const contents = yield* encodeActivation({
      format: 1,
      active,
      ...(previous === undefined ? {} : { previous }),
    });
    if (encoder.encode(contents).length > MAX_ACTIVATION_BYTES) {
      return yield* new ProviderInstallationError({
        problem: `The ${kind} selection is too large.`,
      });
    }
    return contents;
  },
  (effect, kind) =>
    effect.pipe(
      Effect.mapError((cause) =>
        isProviderInstallationError(cause)
          ? cause
          : new ProviderInstallationError({ problem: `Cannot encode ${kind} activation.`, cause }),
      ),
    ),
);

export const encodeProviderActivation = (active: ProviderInstallPointer, previous: unknown) =>
  encodeLocalActivation("provider", active, previous);

export const encodeFeatureActivation = (active: FeatureInstallPointer, previous: unknown) =>
  encodeLocalActivation("feature", active, previous);

export const encodeVaultActivation = (active: VaultInstallPointer, previous: unknown) =>
  encodeLocalActivation("vault", active, previous);

export const PACKAGED_PLUGIN_DEFAULTS_DIR = "plugin-defaults";
export const packagedPluginPinFile = (kind: PluginKind) => `t3code-${kind}-defaults.sha256`;

const readPackagedSelection = Effect.fn("PluginInstallation.readPackagedSelection")(
  function* (kind: PluginKind, locations: DesktopPackagedPluginDefaults) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const digest = yield* Digest.Digest;
    // This pin is part of the application archive. The distribution in extraResources is verified against it.
    const pinFile = path.join(
      locations.appPath,
      "apps/desktop/dist-electron",
      packagedPluginPinFile(kind),
    );
    const pin = yield* fs.readFileString(pinFile).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (pin === undefined) return undefined;
    if (!isSha256(pin)) {
      return yield* new ProviderInstallationError({
        problem: `Invalid packaged ${kind} selection pin.`,
      });
    }
    const root = path.join(locations.resourcesPath, PACKAGED_PLUGIN_DEFAULTS_DIR, kind);
    yield* requireDirectory(root);
    const bytes = yield* readPluginFile(path.join(root, "selection.json"), MAX_ACTIVATION_BYTES);
    if ((yield* digest.digestHex(Digest.sha256, bytes)) !== pin) {
      return yield* new ProviderInstallationError({
        problem: `Packaged ${kind} selection differs from the application pin.`,
      });
    }
    const pointer = yield* decodeMetadata(`Invalid packaged ${kind} selection.`, () =>
      parseJson(bytes),
    );
    return { root, pointer };
  },
  (effect, kind) =>
    effect.pipe(
      Effect.mapError((cause) =>
        isProviderInstallationError(cause)
          ? cause
          : new ProviderInstallationError({
              problem: `Cannot read packaged ${kind} selection.`,
              cause,
            }),
      ),
    ),
);

export const readProviderPin = Effect.fn("ProviderInstallation.readPin")(function* (
  stateDir: string,
) {
  const activation = yield* readProviderActivation(yield* providerInstallationRoot(stateDir));
  if (!activation) return "none" as const;
  return yield* decodeMetadata("Invalid provider activation pointer.", () =>
    decodePointer(activation.active, strict),
  );
});

export const readProviderInstallation = Effect.fn("ProviderInstallation.read")(function* (
  stateDir: string,
  pin?: ProviderInstallPointer | "none" | "unreadable",
  packagedDefaults?: DesktopPackagedPluginDefaults,
) {
  const pointer = pin === undefined ? yield* readProviderPin(stateDir) : pin;
  if (pointer === "unreadable") {
    return yield* new ProviderInstallationError({ problem: "Cannot read provider activation." });
  }
  if (pointer === "none") {
    if (packagedDefaults === undefined) return undefined;
    return yield* Effect.gen(function* () {
      const packaged = yield* readPackagedSelection("provider", packagedDefaults);
      if (packaged === undefined) return undefined;
      const local = yield* decodeMetadata("Invalid packaged provider distribution.", () =>
        decodeLocalProviderPointer(packaged.pointer, strict),
      );
      return (yield* verifyLocalProviderInstallation(packaged.root, local, "installed"))
        .installation;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Cannot read packaged provider plugins.", { cause }).pipe(
          Effect.as(undefined),
        ),
      ),
    );
  }
  const root = yield* providerInstallationRoot(stateDir);
  yield* requireDirectory(root);
  return (yield* verifyProviderInstallation(root, pointer)).installation;
});

const verifyCompanionInstallation = Effect.fn("FeatureInstallation.verifyInstalledCompanion")(
  function* (root: string, pointer: CompanionPointer) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const canonicalRoot = yield* fs.realPath(root);
    const locks = path.join(canonicalRoot, "locks");
    yield* requireDirectory(locks);
    const lockBytes = yield* readPluginFile(
      path.join(locks, pointer.lockSha256 + ".json"),
      MAX_METADATA_BYTES,
    );
    const variant = yield* readPinnedCompanionVariant(lockBytes, pointer.lockSha256);
    const { release, inventorySha256 } = variant;
    const { web } = release.artifacts;
    const requested = { enabled: pointer.enabled, release };
    const requestedSelection = { format: 1 as const, plugins: [requested] };
    const nodeFiles = new Map<string, Uint8Array>();
    const webFiles = new Map<string, Uint8Array>();
    const resourceRoots = new Map<string, string>();
    const unavailable: Array<{ pluginId: string; reason: string }> = [];
    let plugin = requested;
    let companionFiles: FeatureCompanionFiles | undefined;
    let companionBytes = 0;
    if (pointer.enabled) {
      const installed = path.join(canonicalRoot, "installed");
      const artifact = yield* validateCompanionHostCompatibility(variant).pipe(
        Effect.andThen(requireDirectory(installed)),
        Effect.andThen(featureInventoryName(installed, inventorySha256, pointer.lockSha256)),
        Effect.map((name) => path.join(installed, name)),
        Effect.flatMap((directory) =>
          Effect.map(verifyInstalledCompanionArtifact(directory, variant), (verified) => ({
            ...verified,
            directory,
          })),
        ),
        Effect.result,
      );
      if (artifact._tag === "Failure") {
        unavailable.push({
          pluginId: release.pluginId,
          reason: isProviderInstallationError(artifact.failure)
            ? artifact.failure.message
            : "Cannot read installed feature companion files.",
        });
        plugin = { ...plugin, enabled: false };
      } else {
        const { files, targets, resourceRoot, directory } = artifact.success;
        companionFiles = {
          manifestPath: path.join(locks, pointer.lockSha256 + ".json"),
          directory,
          manifestSha256: pointer.lockSha256,
        };
        const prefix = WEB_INSTALLED_PREFIX + inventorySha256 + "/";
        if (resourceRoot !== undefined) resourceRoots.set(release.pluginId, resourceRoot);
        for (const [file, bytes] of files) {
          companionBytes += bytes.length;
          if (web !== undefined && file.startsWith("web/")) webFiles.set(prefix + file, bytes);
          if (file.startsWith("node/")) nodeFiles.set(prefix + file, bytes);
        }
        const entry = web === undefined ? prefix + targets.node : targets.node;
        const node = { ...release.artifacts.node, entry };
        plugin = {
          ...plugin,
          release: isBundledFeatureRelease(release)
            ? { ...release, artifacts: { node, web: release.artifacts.web } }
            : { ...release, artifacts: { ...release.artifacts, node } },
        };
      }
    }
    const installation = {
      selection: { ...requestedSelection, plugins: [plugin] },
      nodeFiles,
      webFiles,
      resourceRoots,
      unavailable,
    };
    return {
      pointer,
      installation,
      requestedSelection,
      companionBytes,
      inventorySha256,
      companionFiles,
    };
  },
);

/** The path of the saved pins. Refuses a link, because writing would replace its target. */
const featureCompanionPinsFile = Effect.fn("FeatureInstallation.companionPinsFile")(function* (
  root: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(root, FEATURE_COMPANION_PINS);
  const info = yield* fs.lstat(file).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
  );
  if (info !== undefined && info.type !== "File") {
    return yield* new ProviderInstallationError({
      problem: `${file} must be a regular file, not a link or directory. Remove it and try again.`,
    });
  }
  return { file, exists: info !== undefined };
});

/** Fails unless the pins are known. Treating unreadable ones as absent would hide approvals. */
export const readFeatureCompanionPins = Effect.fn("FeatureInstallation.readCompanionPins")(
  function* (root: string) {
    const { file, exists } = yield* featureCompanionPinsFile(root);
    if (!exists) return new Map<string, string>();
    return yield* readPluginFile(file, MAX_METADATA_BYTES).pipe(
      Effect.flatMap((bytes) =>
        decodeMetadata("Invalid saved companion digests.", () =>
          decodeCompanionPins(parseJson(bytes), strict),
        ),
      ),
      Effect.map(({ companions }) => new Map(Object.entries(companions))),
      Effect.mapError(
        (cause) =>
          new ProviderInstallationError({
            problem: `Cannot read the saved companion approvals in ${file}. Move or delete that file and try again. Every feature's companion must then be set up again.`,
            cause,
          }),
      ),
    );
  },
  Effect.mapError((cause) =>
    isProviderInstallationError(cause)
      ? cause
      : new ProviderInstallationError({
          problem: "Cannot read the saved companion approvals.",
          cause,
        }),
  ),
);

/** Call only while holding the feature activation lock. */
export const writeFeatureCompanionPins = Effect.fn("FeatureInstallation.writeCompanionPins")(
  function* (root: string, pins: ReadonlyMap<string, string>) {
    const { file: filePath } = yield* featureCompanionPinsFile(root);
    const contents = yield* encodeCompanionPins({
      format: 1,
      companions: Object.fromEntries(pins),
    });
    yield* writeFileStringAtomically({ filePath, contents, mode: 0o600 });
  },
);

/**
 * Finds the stored companion under an operator's pin. Only the manifest is checked here, so
 * startup does not hash large files. Use `verifyFeatureCompanion` to report their state.
 */
const locateFeatureCompanion = Effect.fn("FeatureInstallation.locateCompanion")(function* (
  root: string,
  companionPluginId: string,
  pin: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const canonicalRoot = yield* fs.realPath(root);
  const locks = path.join(canonicalRoot, "locks");
  const installed = path.join(canonicalRoot, "installed");
  yield* requireDirectory(locks);
  yield* requireDirectory(installed);
  const manifestPath = path.join(locks, pin + ".json");
  const variant = yield* readPinnedCompanionVariant(
    yield* readPluginFile(manifestPath, MAX_METADATA_BYTES),
    pin,
  );
  if (variant.release.pluginId !== companionPluginId) {
    return yield* new ProviderInstallationError({
      problem: `The feature requires the '${companionPluginId}' companion.`,
    });
  }
  const name = yield* featureInventoryName(installed, variant.inventorySha256, pin);
  const files: FeatureCompanionFiles = {
    manifestPath,
    directory: path.join(installed, name),
    manifestSha256: pin,
  };
  return { files, variant };
});

const unreadableCompanion = Effect.mapError((cause: unknown) =>
  isProviderInstallationError(cause)
    ? cause
    : new ProviderInstallationError({
        problem: "Cannot read installed feature companion files.",
        cause,
      }),
);

/** The companion a feature runs: the operator's saved pin, else the same companion enabled as a feature. */
export const resolveFeatureCompanion = Effect.fn("FeatureInstallation.resolveCompanion")(function* (
  root: string,
  use: FeatureCompanionUse,
  pin: string | undefined,
) {
  if (pin === undefined || pin === use.enabled?.manifestSha256) return use.enabled;
  return (yield* locateFeatureCompanion(root, use.companionPluginId, pin)).files;
}, unreadableCompanion);

/** Also verifies every stored file. */
export const verifyFeatureCompanion = Effect.fn("FeatureInstallation.verifyCompanion")(function* (
  root: string,
  use: FeatureCompanionUse,
  pin: string | undefined,
) {
  if (pin === undefined || pin === use.enabled?.manifestSha256) return use.enabled;
  const { files, variant } = yield* locateFeatureCompanion(root, use.companionPluginId, pin);
  yield* verifyInstalledCompanionArtifact(files.directory, variant);
  return files;
}, unreadableCompanion);

export const verifyFeatureInstallation = Effect.fn("FeatureInstallation.verify")(
  function* (
    root: string,
    input: unknown,
    staged?: { readonly root: string; readonly lockSha256: string },
  ) {
    const pointer = yield* decodeMetadata("Invalid feature activation pointer.", () =>
      decodeFeaturePointer(input, strict),
    );
    yield* requireDirectory(root);
    const entries =
      pointer.format === 2 && pointer.entries !== undefined ? pointer.entries : [pointer];
    const requested: InstalledFeatureSelection["plugins"][number][] = [];
    const plugins: InstalledFeatureSelection["plugins"][number][] = [];
    const unavailable: FeatureInstallation["unavailable"][number][] = [];
    const webFiles = new Map<string, Uint8Array>();
    const nodeFiles = new Map<string, Uint8Array>();
    const resourceRoots = new Map<string, string>();
    const declarations = new Map<string, typeof FeatureCompanionDeclaration.Type>();
    const enabledCompanions = new Map<string, FeatureCompanionFiles>();
    let remainingBytes = MAX_INSTALLATION_BYTES;
    let remainingCompanionBytes = MAX_COMPANION_SELECTION_BYTES;
    const damagedInventories = new Map<string, string>();
    const inventories: string[] = [];
    for (const entry of entries) {
      const source = staged?.lockSha256 === entry.lockSha256 ? staged.root : root;
      const local = yield* entry.format === 2
        ? verifyCompanionInstallation(source, entry)
        : verifyLocalFeatureInstallation(source, entry, "installed", remainingBytes);
      inventories.push(local.inventorySha256);
      if (local.installation.unavailable.length > 0) {
        damagedInventories.set(local.inventorySha256, entry.lockSha256);
      }
      if ("companionBytes" in local) {
        remainingCompanionBytes -= local.companionBytes;
        if (remainingCompanionBytes < 0) {
          return yield* new ProviderInstallationError({
            problem: "Verified companions exceed the size limit.",
          });
        }
      } else {
        remainingBytes = local.remainingBytes;
      }
      const [selected] = local.installation.selection.plugins;
      if (selected?.enabled) {
        const { pluginId } = selected.release;
        if ("companionBytes" in local) {
          if (local.companionFiles) enabledCompanions.set(pluginId, local.companionFiles);
        } else {
          const declaration = yield* readCompanionDeclaration(local);
          if (declaration) declarations.set(pluginId, declaration);
        }
      }
      for (const [id, path] of local.installation.resourceRoots) resourceRoots.set(id, path);
      requested.push(...local.requestedSelection.plugins);
      plugins.push(...local.installation.selection.plugins);
      unavailable.push(...local.installation.unavailable);
      for (const [path, bytes] of local.installation.webFiles) webFiles.set(path, bytes);
      for (const [path, bytes] of local.installation.nodeFiles) nodeFiles.set(path, bytes);
    }
    const requestedSelection = yield* decodeMetadata("Invalid combined feature selection.", () =>
      decodeInstalledFeatureSelection({ format: 1, plugins: requested }),
    );
    const provided = (
      kind: "composer.editor" | "replacement",
      id: string | undefined,
    ): id is string =>
      id !== undefined &&
      plugins.some(
        ({ enabled, release }) =>
          enabled &&
          release.contributions.some(
            (item) => item.kind === kind && uiContributionId(release.pluginId, item.localId) === id,
          ),
      );
    const selectedEditor = pointer.format === 2 ? pointer.selectedEditor : undefined;
    const selectedReplacement = pointer.format === 2 ? pointer.selectedReplacement : undefined;
    const installation: FeatureInstallation = {
      selection: {
        format: 1,
        plugins,
        ...(provided("composer.editor", selectedEditor) ? { selectedEditor } : {}),
        ...(provided("replacement", selectedReplacement) ? { selectedReplacement } : {}),
      },
      unavailable,
      webFiles,
      nodeFiles,
      resourceRoots,
      companionUses: new Map(
        [...declarations].map(([id, { pluginId, environment }]) => [
          id,
          { companionPluginId: pluginId, environment, enabled: enabledCompanions.get(pluginId) },
        ]),
      ),
    };
    return { pointer, entries, installation, requestedSelection, damagedInventories, inventories };
  },
  Effect.mapError((cause) =>
    isProviderInstallationError(cause)
      ? cause
      : new ProviderInstallationError({ problem: "Invalid feature selection or lock.", cause }),
  ),
);

/** Rewrites the entries of matching plugins. Unchanged entries keep their identity. */
export const withFeaturesEnabled = Effect.fn("FeatureInstallation.withFeaturesEnabled")(function* (
  current: Pick<
    Effect.Success<ReturnType<typeof verifyFeatureInstallation>>,
    "entries" | "requestedSelection"
  >,
  enabled: boolean,
  matches: (pluginId: string) => boolean,
) {
  return yield* Effect.forEach(current.entries, (entry, index) => {
    const plugin = current.requestedSelection.plugins[index]!;
    if (plugin.enabled === enabled || !matches(plugin.release.pluginId)) {
      return Effect.succeed(entry);
    }
    if (entry.format === 2) return Effect.succeed({ ...entry, enabled });
    return encodeFeatureSelection({ format: 1, plugins: [{ ...plugin, enabled }] }).pipe(
      Effect.map((selection) => ({
        ...entry,
        environment: { T3CODE_FEATURE_PLUGINS: selection },
      })),
    );
  });
});

const readDisabledFeatureDefaults = Effect.fn("FeatureInstallation.readDisabledDefaults")(
  function* (root: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join(root, DISABLED_FEATURE_DEFAULTS);
    if (!(yield* fs.exists(file))) return new Set<string>();
    const { plugins } = yield* readPluginFile(file, MAX_METADATA_BYTES).pipe(
      Effect.flatMap((bytes) =>
        decodeMetadata("Invalid disabled plugin defaults.", () =>
          decodeDisabledDefaults(parseJson(bytes), strict),
        ),
      ),
    );
    return new Set<string>(plugins);
  },
  Effect.mapError(
    (cause) =>
      new ProviderInstallationError({
        problem: "Cannot read the disabled plugin defaults.",
        cause,
      }),
  ),
);

/**
 * Keeps a packaged default off while no user activation replaces the packaged selection.
 * Call only while holding the feature activation lock.
 */
export const disableFeatureDefault = Effect.fn("FeatureInstallation.disableDefault")(function* (
  root: string,
  pluginId: string,
) {
  const path = yield* Path.Path;
  const disabled = yield* readDisabledFeatureDefaults(root);
  if (disabled.has(pluginId)) return;
  yield* writeFileStringAtomically({
    filePath: path.join(root, DISABLED_FEATURE_DEFAULTS),
    contents: yield* encodeDisabledDefaults({ format: 1, plugins: [...disabled, pluginId] }),
    mode: 0o600,
  });
});

const withEntries = (
  pointer: FeatureInstallPointer,
  entries: ReadonlyArray<LocalFeatureInstallPointer>,
): FeatureInstallPointer => {
  const [first, ...rest] = entries;
  return pointer.format === 2 && pointer.entries !== undefined
    ? { ...pointer, entries: [first!, ...rest] }
    : first!;
};

// Upstream has no pstack setting. A plugin cannot read host settings, so the host moves the retired
// opt-out to the plugin selection once. Delete this with the installer migration.
export const PSTACK_PLUGIN_ID = "t3/pstack";
/** `previous` is the exact selection that still has to change once it can be read. */
const PstackOptOut = Schema.fromJsonString(
  Schema.Struct({ applied: Schema.Boolean, previous: Schema.optionalKey(Schema.Unknown) }),
);
const decodePstackOptOut = Schema.decodeUnknownEffect(PstackOptOut);
const encodePstackOptOut = Schema.encodeEffect(PstackOptOut);
const decodeSettings = Schema.decodeUnknownEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);

export const readPstackSetting = Effect.fn("FeatureInstallation.readPstackSetting")(
  function* (stateDir: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const raw = yield* fs.readFileString(path.join(stateDir, "settings.json"));
    return (yield* decodeSettings(raw)).pstackEnabled;
  },
  Effect.orElseSucceed(() => undefined),
);

const pstackOptOutFile = (root: string) =>
  Effect.map(Path.Path, (path) => path.join(root, "pstack-opt-out.json"));

export const readPstackOptOut = Effect.fn("FeatureInstallation.readPstackOptOut")(
  function* (root: string) {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* pstackOptOutFile(root);
    const raw = yield* fs.readFileString(file).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    return raw === undefined ? undefined : yield* decodePstackOptOut(raw);
  },
  Effect.orElseSucceed((): typeof PstackOptOut.Type => ({ applied: false })),
);

/** Without a record, removes it. */
export const savePstackOptOut = Effect.fn("FeatureInstallation.savePstackOptOut")(function* (
  root: string,
  optOut?: typeof PstackOptOut.Type,
) {
  const fs = yield* FileSystem.FileSystem;
  const filePath = yield* pstackOptOutFile(root);
  if (!optOut) return yield* fs.remove(filePath, { force: true });
  const contents = yield* encodePstackOptOut(optOut);
  yield* writeFileStringAtomically({ filePath, contents, mode: 0o600 });
});

/** The user turned pstack off, but the saved selection does not say so yet. */
export const isPstackOptOutPending = Effect.fnUntraced(function* (stateDir: string) {
  const setting = yield* readPstackSetting(stateDir);
  if (setting !== undefined && setting !== false) return false;
  const optOut = yield* readPstackOptOut(yield* featureInstallationRoot(stateDir));
  if (optOut) return !optOut.applied;
  // Cleanup can remove both the key and its marker between the two reads.
  return setting === false && (yield* readPstackSetting(stateDir)) === false;
});

export const readFeaturePin = Effect.fn("FeatureInstallation.readPin")(function* (
  stateDir: string,
) {
  const activation = yield* readFeatureActivation(yield* featureInstallationRoot(stateDir));
  if (!activation) return "none" as const;
  return yield* decodeMetadata("Invalid feature activation pointer.", () =>
    decodeFeaturePointer(activation.active, strict),
  );
});

/**
 * The selection a desktop app keeps for its window and every backend it starts. It is read before
 * the first backend can migrate a pstack opt-out, so it already includes that change.
 */
export const readFeatureLaunchPin = Effect.fn("FeatureInstallation.readLaunchPin")(
  function* (stateDir: string, pinned?: FeatureInstallPointer) {
    // Migration can finish between reads. Read the opt-out before the selection it changes.
    const pending = yield* isPstackOptOutPending(stateDir);
    const pin = pinned ?? (yield* readFeaturePin(stateDir));
    if (pin === "none" || !pending) return pin;
    const verified = yield* verifyFeatureInstallation(
      yield* featureInstallationRoot(stateDir),
      pin,
    );
    return withEntries(
      pin,
      yield* withFeaturesEnabled(verified, false, (id) => id === PSTACK_PLUGIN_ID),
    );
  },
  Effect.mapError((cause) =>
    isProviderInstallationError(cause)
      ? cause
      : new ProviderInstallationError({ problem: "Cannot read feature activation.", cause }),
  ),
);

export const readFeatureInstallation = Effect.fn("FeatureInstallation.read")(function* (
  stateDir: string,
  pin?: FeatureInstallPointer | "none" | "unreadable",
  packagedDefaults?: DesktopPackagedPluginDefaults,
) {
  if (pin === "unreadable") {
    return yield* new ProviderInstallationError({ problem: "Cannot read feature activation." });
  }
  const pointer = pin === "none" ? pin : yield* readFeatureLaunchPin(stateDir, pin);
  if (pointer === "none") {
    if (packagedDefaults === undefined) return undefined;
    const packaged = yield* readPackagedSelection("feature", packagedDefaults);
    if (packaged === undefined) return undefined;
    const verified = yield* verifyFeatureInstallation(packaged.root, packaged.pointer);
    const disabled = yield* readDisabledFeatureDefaults(yield* featureInstallationRoot(stateDir));
    // A desktop window can read the defaults before the first backend has saved the opt-out.
    if (yield* isPstackOptOutPending(stateDir)) disabled.add(PSTACK_PLUGIN_ID);
    const entries = yield* withFeaturesEnabled(verified, false, (id) => disabled.has(id)).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderInstallationError({ problem: "Cannot disable a packaged plugin.", cause }),
      ),
    );
    if (entries.every((entry, index) => entry === verified.entries[index])) {
      return verified.installation;
    }
    return (yield* verifyFeatureInstallation(packaged.root, withEntries(verified.pointer, entries)))
      .installation;
  }
  const root = yield* featureInstallationRoot(stateDir);
  return (yield* verifyFeatureInstallation(root, pointer)).installation;
});
