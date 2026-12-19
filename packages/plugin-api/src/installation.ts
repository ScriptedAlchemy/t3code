import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  canonicalizeJson,
  LocalFeatureInstallPointer,
  LocalProviderInstallPointer,
  ProviderInstallPointer,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  ArtifactPath,
  MAX_METADATA_BYTES,
  ProviderInstallationError,
  WEB_INSTALLED_PREFIX,
  assertArtifactPath,
  isProviderInstallationError,
  parseJson,
  readArtifactFiles,
  readPluginFile,
  requireDirectory,
  validateArtifactPaths,
  validateManifest,
} from "./artifactInstallation.ts";
import { readPinnedCompanionVariant, verifyCompanionArtifact } from "./featureInstallation.ts";
import {
  decodeFeaturePluginSelection,
  isBundledFeatureRelease,
  toFeatureUiRelease,
  validateFeatureReleaseCompatibility,
  type FeaturePluginRelease,
} from "./featureRelease.ts";
import { featureHostCompatibility } from "./featureSharing.ts";
import { validateUiReleaseCompatibility } from "./uiMetadata.ts";
import {
  ProviderPluginSelection,
  ProviderPluginRelease,
  resolveRemoteProviderRelease,
  validateRemoteProviderUrl,
} from "./release.ts";

export {
  MAX_METADATA_BYTES,
  ProviderInstallationError,
  WEB_INSTALLED_PREFIX,
  isProviderInstallationError,
  readPluginFile,
  requireDirectory,
} from "./artifactInstallation.ts";

export const WEB_SELECTION_PATH = "/federation/provider-plugins.json";

const MAX_ACTIVATION_BYTES = 2 * MAX_METADATA_BYTES + 1024;
export const MAX_INSTALLATION_BYTES = 64 * 1024 * 1024;
const MAX_SELECTED_PLUGINS = 128;
const Sha256 = LocalProviderInstallPointer.fields.lockSha256;
const identityFields = {
  pluginId: ProviderPluginRelease.fields.pluginId,
  releaseId: ProviderPluginRelease.fields.releaseId,
};
const Inventory = Schema.Struct({
  format: Schema.Literal(1),
  ...identityFields,
  platforms: Schema.NonEmptyArray(Schema.Literals(["linux", "darwin", "win32"])),
  architectures: Schema.NonEmptyArray(Schema.Literals(["arm64", "x64"])),
  targets: Schema.Struct({ node: ArtifactPath, web: ArtifactPath }),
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

const Activation = Schema.Struct({
  format: Schema.Literal(1),
  active: Schema.Unknown,
  previous: Schema.optionalKey(Schema.Unknown),
});

const decodeInventory = Schema.decodeUnknownSync(Inventory);
const decodeLock = Schema.decodeUnknownSync(Lock);
const decodeLocalProviderPointer = Schema.decodeUnknownSync(LocalProviderInstallPointer);
const decodeLocalFeaturePointer = Schema.decodeUnknownSync(LocalFeatureInstallPointer);
type FeatureDistributionPointer = Extract<LocalFeatureInstallPointer, { format: 1 }>;
type CompanionPointer = Extract<LocalFeatureInstallPointer, { format: 2 }>;
const decodeFeatureDistributionPointer = Schema.decodeUnknownSync(
  LocalFeatureInstallPointer.members[0],
);
const decodePointer = Schema.decodeUnknownSync(ProviderInstallPointer);
const decodeActivation = Schema.decodeUnknownSync(Activation);
const decodeSelection = Schema.decodeEffect(Schema.fromJsonString(ProviderPluginSelection));
const strict = { onExcessProperty: "error" } as const;
const encoder = new TextEncoder();

interface VerifiedRelease {
  readonly digest: string;
  readonly inventoryBytes: Uint8Array;
  readonly files: ReadonlyMap<string, Uint8Array>;
}

export type LocalRelease = Pick<ProviderPluginRelease, "pluginId" | "releaseId" | "artifacts">;
type PluginKind = "provider" | "feature";
export interface LocalSelection<Release extends LocalRelease> {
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
export type FeatureInstallation = Effect.Success<
  ReturnType<typeof verifyFeatureInstallation>
>["installation"];

const decodeMetadata = <A>(problem: string, parse: () => A) =>
  Effect.try({ try: parse, catch: (cause) => new ProviderInstallationError({ problem, cause }) });

const verifyArtifact = Effect.fn("PluginInstallation.verifyArtifact")(function* (
  kind: PluginKind,
  directory: string,
  release: LocalRelease,
  inventorySha256: string,
  remainingBytes = MAX_INSTALLATION_BYTES,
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

  const files = yield* readArtifactFiles(fileRoot, inventory.files, directories);
  yield* Effect.try({
    try: () => {
      for (const target of ["node", "web"] as const) {
        const entry = inventory.targets[target];
        const bytes = files.get(entry);
        if (!bytes) throw new Error("Artifact is missing its federation manifest.");
        validateManifest(bytes, entry, release.artifacts[target].expose, files, kind);
      }
    },
    catch: (cause) =>
      new ProviderInstallationError({
        problem: "Invalid or unconfined federation manifest.",
        cause,
      }),
  });
  return { digest: inventorySha256, inventoryBytes, files };
});

export const verifyProviderArtifact = (
  directory: string,
  release: ProviderPluginRelease,
  inventorySha256: string,
  remainingBytes?: number,
) => verifyArtifact("provider", directory, release, inventorySha256, remainingBytes);

export const verifyFeatureArtifact = (
  directory: string,
  release: FeaturePluginRelease & LocalRelease,
  inventorySha256: string,
) => verifyArtifact("feature", directory, release, inventorySha256);

function validateInventory(
  inventory: Inventory,
  release: LocalRelease,
  digest: string,
  remainingBytes: number,
) {
  if (
    inventory.pluginId !== release.pluginId ||
    inventory.releaseId !== release.releaseId ||
    inventory.targets.node !== release.artifacts.node.entry ||
    release.artifacts.web.entry !== `${WEB_INSTALLED_PREFIX}${digest}/${inventory.targets.web}`
  ) {
    throw new Error("Inventory identity or target differs from the descriptor.");
  }
  for (const target of ["node", "web"] as const) {
    assertArtifactPath(inventory.targets[target]);
    if (!inventory.targets[target].startsWith(`${target}/`)) {
      throw new Error("Manifests must be in their own target directories.");
    }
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
    const pointer = yield* readDistributionPointer(root, pin, decodeFeatureDistributionPointer);
    return yield* verifyLocalFeatureInstallation(root, pointer, "distribution");
  },
  Effect.mapError((cause) =>
    isProviderInstallationError(cause)
      ? cause
      : new ProviderInstallationError({ problem: "Cannot read feature distribution.", cause }),
  ),
);

type InstallationMode = "installed" | "distribution";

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

const verifyLocalFeatureInstallation = Effect.fn("FeatureInstallation.verifyLocal")(function* (
  root: string,
  pointer: FeatureDistributionPointer,
  mode: InstallationMode,
) {
  const selection = yield* decodeMetadata("Invalid feature selection.", () =>
    decodeFeaturePluginSelection(JSON.parse(pointer.environment.T3CODE_FEATURE_PLUGINS), strict),
  );
  const plugins = yield* decodeMetadata("Unsupported local feature release.", () =>
    selection.plugins.map(({ enabled, release }) => {
      if (!isBundledFeatureRelease(release)) throw new Error("Expected a hosted feature release.");
      return { enabled, release };
    }),
  );
  if (
    mode === "distribution" &&
    (selection.plugins.length !== 1 || !selection.plugins[0]?.enabled)
  ) {
    return yield* new ProviderInstallationError({
      problem: "Expected one enabled feature release.",
    });
  }
  const verified = yield* verifyLocalInstallation(
    "feature",
    root,
    pointer,
    { ...selection, plugins },
    mode,
    (release) => {
      validateFeatureReleaseCompatibility(release, featureHostCompatibility);
      validateUiReleaseCompatibility(toFeatureUiRelease(release), featureHostCompatibility);
    },
  );
  return {
    ...verified,
    installation: { ...verified.installation, resourceRoots: new Map<string, string>() },
  };
});

const verifyLocalInstallation = Effect.fn("PluginInstallation.verifyLocal")(
  function* <
    Release extends LocalRelease,
    Pointer extends LocalProviderInstallPointer | LocalFeatureInstallPointer,
  >(
    kind: PluginKind,
    root: string,
    pointer: Pointer,
    selection: LocalSelection<Release>,
    mode: InstallationMode,
    checkCompatibility?: (release: Release) => void,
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
    let remainingBytes = MAX_INSTALLATION_BYTES;
    for (const selected of selection.plugins) {
      const { release } = selected;
      const entry = locked.get(release.pluginId);
      const descriptorSha256 = yield* digest.digestHex(
        Digest.sha256,
        encoder.encode(canonicalizeJson(release)),
      );
      if (
        !entry ||
        entry.releaseId !== release.releaseId ||
        entry.descriptorSha256 !== descriptorSha256 ||
        !release.artifacts.web.entry.startsWith(
          `${WEB_INSTALLED_PREFIX}${entry.inventorySha256}/web/`,
        ) ||
        !release.artifacts.node.entry.startsWith("node/")
      ) {
        return yield* new ProviderInstallationError({
          problem: `The ${kind} descriptor differs from the pinned lock.`,
        });
      }
      yield* decodeMetadata(`Invalid ${kind} artifact path.`, () => {
        assertArtifactPath(release.artifacts.node.entry);
        assertArtifactPath(release.artifacts.web.entry.slice(WEB_INSTALLED_PREFIX.length));
      });
      if (!selected.enabled) {
        plugins.push(selected);
        continue;
      }
      const installed = path.join(root, "installed");
      const result = yield* decodeMetadata(
        "Feature release requires a different host API, Effect, or React version.",
        () => checkCompatibility?.(release),
      ).pipe(
        Effect.andThen(requireDirectory(installed)),
        Effect.andThen(
          verifyArtifact(
            kind,
            path.join(installed, entry.inventorySha256),
            release,
            entry.inventorySha256,
            remainingBytes,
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
    return { pointer, lockBytes, artifacts, installation, requestedSelection: selection };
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
    active: ProviderInstallPointer | LocalFeatureInstallPointer,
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

export const encodeFeatureActivation = (active: LocalFeatureInstallPointer, previous: unknown) =>
  encodeLocalActivation("feature", active, previous);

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
  pin?: ProviderInstallPointer | "none",
) {
  const pointer = pin === undefined ? yield* readProviderPin(stateDir) : pin;
  if (pointer === "none") return undefined;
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
    if (web === undefined) {
      return yield* new ProviderInstallationError({
        problem: "This feature host requires a companion with a browser artifact.",
      });
    }
    const selected = { ...release, artifacts: { node: release.artifacts.node, web } };
    const requested = { enabled: pointer.enabled, release: selected };
    const requestedSelection = { format: 1 as const, plugins: [requested] };
    const nodeFiles = new Map<string, Uint8Array>();
    const webFiles = new Map<string, Uint8Array>();
    const resourceRoots = new Map<string, string>();
    const unavailable: Array<{ pluginId: string; reason: string }> = [];
    let plugin = requested;
    if (pointer.enabled) {
      const installed = path.join(canonicalRoot, "installed");
      const artifact = yield* Effect.try({
        try: () => {
          validateFeatureReleaseCompatibility(release, featureHostCompatibility);
          if (release.reactVersion !== featureHostCompatibility.reactVersion) {
            throw new Error("Feature companion requires a different React version.");
          }
        },
        catch: (cause) =>
          new ProviderInstallationError({
            problem: cause instanceof Error ? cause.message : "Unsupported feature companion.",
            cause,
          }),
      }).pipe(
        Effect.andThen(requireDirectory(installed)),
        Effect.andThen(verifyCompanionArtifact(path.join(installed, inventorySha256), variant)),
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
        const { files, targets, resourceRoot } = artifact.success;
        if (resourceRoot !== undefined) resourceRoots.set(release.pluginId, resourceRoot);
        for (const [file, bytes] of files) {
          const pathname = WEB_INSTALLED_PREFIX + inventorySha256 + "/" + file;
          if (file.startsWith("web/")) webFiles.set(pathname, bytes);
          if (file.startsWith("node/")) nodeFiles.set(pathname, bytes);
        }
        plugin = {
          ...plugin,
          release: {
            ...selected,
            artifacts: { web, node: { ...release.artifacts.node, entry: targets.node } },
          },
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
    return { pointer, installation, requestedSelection };
  },
);

export const verifyFeatureInstallation = Effect.fn("FeatureInstallation.verify")(
  function* (root: string, input: unknown) {
    const pointer = yield* decodeMetadata("Invalid feature activation pointer.", () =>
      decodeLocalFeaturePointer(input, strict),
    );
    yield* requireDirectory(root);
    return yield* pointer.format === 2
      ? verifyCompanionInstallation(root, pointer)
      : verifyLocalFeatureInstallation(root, pointer, "installed");
  },
  Effect.mapError((cause) =>
    isProviderInstallationError(cause)
      ? cause
      : new ProviderInstallationError({ problem: "Invalid feature selection or lock.", cause }),
  ),
);

export const readFeaturePin = Effect.fn("FeatureInstallation.readPin")(function* (
  stateDir: string,
) {
  const activation = yield* readFeatureActivation(yield* featureInstallationRoot(stateDir));
  if (!activation) return "none" as const;
  return yield* decodeMetadata("Invalid feature activation pointer.", () =>
    decodeLocalFeaturePointer(activation.active, strict),
  );
});

export const readFeatureInstallation = Effect.fn("FeatureInstallation.read")(function* (
  stateDir: string,
  pin?: LocalFeatureInstallPointer | "none",
) {
  const pointer = pin === undefined ? yield* readFeaturePin(stateDir) : pin;
  if (pointer === "none") return undefined;
  const root = yield* featureInstallationRoot(stateDir);
  return (yield* verifyFeatureInstallation(root, pointer)).installation;
});
