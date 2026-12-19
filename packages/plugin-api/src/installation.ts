import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  canonicalizeJson,
  FeatureInstallPointer,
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
  decodeInstalledFeatureSelection,
  toFeatureUiRelease,
  validateFeatureHostCompatibility,
  type ActiveFeatureSelection,
  type BrowserFeatureRelease,
  type InstalledFeatureRelease,
  type InstalledFeatureSelection,
} from "./featureRelease.ts";
import { featureHostCompatibility } from "./featureSharing.ts";
import { uiContributionId, validateUiReleaseCompatibility } from "./uiMetadata.ts";
import {
  ProviderPluginSelection,
  ProviderPluginRelease,
  resolveRemoteProviderRelease,
  validateRemoteProviderUrl,
} from "./release.ts";

export const WEB_SELECTION_PATH = "/federation/provider-plugins.json";
export const WEB_INSTALLED_PREFIX = "/federation/installed/";

export const MAX_METADATA_BYTES = 8 * 1024 * 1024;
const MAX_ACTIVATION_BYTES = 2 * MAX_METADATA_BYTES + 1024;
export const MAX_INSTALLATION_BYTES = 64 * 1024 * 1024;
const MAX_SELECTED_PLUGINS = 128;
const Sha256 = LocalProviderInstallPointer.fields.lockSha256;
const ArtifactPath = Schema.String.check(
  Schema.isMaxLength(512),
  Schema.isPattern(/^[a-zA-Z0-9_@.+/-]+$/),
);
const identityFields = {
  pluginId: ProviderPluginRelease.fields.pluginId,
  releaseId: ProviderPluginRelease.fields.releaseId,
};
const Inventory = Schema.Struct({
  format: Schema.Literal(1),
  ...identityFields,
  platforms: Schema.NonEmptyArray(Schema.Literals(["linux", "darwin", "win32"])),
  architectures: Schema.NonEmptyArray(Schema.Literals(["arm64", "x64"])),
  targets: Schema.Struct({ node: Schema.optionalKey(ArtifactPath), web: ArtifactPath }),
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
const decodeFeaturePointer = Schema.decodeUnknownSync(FeatureInstallPointer);
const decodePointer = Schema.decodeUnknownSync(ProviderInstallPointer);
const decodeActivation = Schema.decodeUnknownSync(Activation);
const decodeSelection = Schema.decodeEffect(Schema.fromJsonString(ProviderPluginSelection));
const strict = { onExcessProperty: "error" } as const;
const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

export class ProviderInstallationError extends Schema.TaggedError<ProviderInstallationError>()(
  "ProviderInstallationError",
  { problem: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message(): string {
    return this.problem;
  }
}

export const isProviderInstallationError = Schema.is(ProviderInstallationError);

interface VerifiedRelease {
  readonly digest: string;
  readonly inventoryBytes: Uint8Array;
  readonly files: ReadonlyMap<string, Uint8Array>;
}

export type LocalRelease = Pick<ProviderPluginRelease, "pluginId" | "releaseId" | "artifacts">;
type LocalArtifactRelease = LocalRelease | BrowserFeatureRelease;
type PluginKind = "provider" | "feature";
export interface LocalSelection<Release extends LocalArtifactRelease> {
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
export type FeatureInstallation = LocalInstallation<ActiveFeatureSelection>;

const decodeMetadata = <A>(problem: string, parse: () => A) =>
  Effect.try({ try: parse, catch: (cause) => new ProviderInstallationError({ problem, cause }) });

const parseJson = (bytes: Uint8Array): unknown => JSON.parse(decoder.decode(bytes));

function assertArtifactPath(value: string) {
  if (
    !/^[a-zA-Z0-9_@.+/-]{1,512}$/.test(value) ||
    value
      .split("/")
      .some(
        (part) =>
          part.length === 0 ||
          part.endsWith(".") ||
          /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part),
      )
  ) {
    throw new Error("Artifact paths must be confined relative paths.");
  }
}

export const readPluginFile = Effect.fn("PluginInstallation.readFile")(function* (
  filename: string,
  limit: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const found = yield* fs.lstat(filename);
  if (found.type !== "File" || found.size > BigInt(limit)) {
    return yield* new ProviderInstallationError({ problem: "Invalid artifact file type or size." });
  }
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fs.open(filename, { noFollow: !(yield* HostProcess.isWindows) });
      const info = yield* file.stat;
      if (
        info.type !== "File" ||
        info.size !== found.size ||
        (info.nlink._tag === "Some" && info.nlink.value !== 1n) ||
        info.dev !== found.dev ||
        (info.ino._tag === "Some" &&
          found.ino._tag === "Some" &&
          info.ino.value !== found.ino.value)
      ) {
        return yield* new ProviderInstallationError({ problem: "Artifact changed while opening." });
      }
      const size = Number(info.size);
      const bytes = new Uint8Array(size + 1);
      let length = 0;
      while (length < bytes.length) {
        const read = yield* file.read(bytes.subarray(length));
        if (read === 0) break;
        length += read;
      }
      if (length !== size) {
        return yield* new ProviderInstallationError({ problem: "Artifact changed while reading." });
      }
      return bytes.subarray(0, size);
    }),
  );
});

const requireDirectory = Effect.fn("ProviderInstallation.requireDirectory")(function* (
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  if ((yield* fs.lstat(directory)).type !== "Directory") {
    return yield* new ProviderInstallationError({ problem: "Invalid artifact directory." });
  }
});

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function validateManifest(
  bytes: Uint8Array,
  manifest: string,
  expose: string,
  files: ReadonlyMap<string, Uint8Array>,
  effectVersion?: string,
) {
  const value = object(parseJson(bytes));
  const metadata = object(value?.metaData);
  if (
    !value ||
    !metadata ||
    (metadata.publicPath !== "auto" &&
      metadata.publicPath !== "" &&
      metadata.publicPath !== undefined) ||
    (metadata.ssrPublicPath !== undefined && metadata.ssrPublicPath !== "") ||
    (metadata.getPublicPath !== undefined && metadata.getPublicPath !== "") ||
    (value.remotes !== undefined && (!Array.isArray(value.remotes) || value.remotes.length > 0))
  ) {
    throw new Error("Federation manifests must resolve within the verified artifact tree.");
  }
  const base = manifest.slice(0, manifest.lastIndexOf("/") + 1);
  const checkFile = (asset: unknown) => {
    if (typeof asset !== "string") throw new Error("Invalid federation asset.");
    assertArtifactPath(asset);
    if (!files.has(base + asset)) throw new Error("Federation asset is absent from inventory.");
  };
  const checkEntry = (input: unknown) => {
    const entry = object(input);
    if (!entry || typeof entry.name !== "string" || typeof entry.path !== "string") {
      throw new Error("Federation manifests must declare their entry.");
    }
    const directory = entry.path === "." ? "" : entry.path.replace(/^\.\//, "").replace(/\/$/, "");
    checkFile(directory ? `${directory}/${entry.name}` : entry.name);
  };
  checkEntry(metadata.remoteEntry);
  if (metadata.ssrRemoteEntry !== undefined) checkEntry(metadata.ssrRemoteEntry);
  if (
    !Array.isArray(value.shared) ||
    !Array.isArray(value.exposes) ||
    !value.exposes.some((entry: unknown) => object(entry)?.name === expose.slice(2))
  ) {
    throw new Error("Federation manifest is missing the declared export.");
  }
  if (effectVersion !== undefined) {
    for (const shared of value.shared) {
      const share = object(shared);
      if (share?.name !== "effect" && share?.name !== "effect/Schema") continue;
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
  const pending: unknown[] = [value.exposes, value.shared];
  while (pending.length) {
    const current = pending.pop();
    if (Array.isArray(current)) {
      for (const item of current) pending.push(item);
      continue;
    }
    const fields = object(current);
    if (!fields) continue;
    for (const [key, nested] of Object.entries(fields)) {
      if (key === "sync" || key === "async") {
        if (!Array.isArray(nested)) throw new Error("Invalid federation asset list.");
        for (const asset of nested) checkFile(asset);
      } else {
        pending.push(nested);
      }
    }
  }
}

const verifyArtifact = Effect.fn("PluginInstallation.verifyArtifact")(function* (
  kind: PluginKind,
  directory: string,
  release: LocalArtifactRelease,
  inventorySha256: string,
  remainingBytes = MAX_INSTALLATION_BYTES,
) {
  const fs = yield* FileSystem.FileSystem;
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

  const expected = new Map(inventory.files.map((file) => [file.path, file]));
  const files = new Map<string, Uint8Array>();
  const pending = [""];
  while (pending.length) {
    const relative = pending.pop()!;
    const parent = path.join(fileRoot, relative);
    if (relative) yield* requireDirectory(parent);
    for (const entry of yield* fs.readDirectoryEntries(parent)) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.type === "Directory" && directories.has(name)) {
        pending.push(name);
        continue;
      }
      const file = expected.get(name);
      if (entry.type !== "File" || !file) {
        return yield* new ProviderInstallationError({
          problem: "Artifact contains an undeclared entry.",
        });
      }
      const bytes = yield* readPluginFile(path.join(parent, entry.name), file.size);
      if (
        bytes.length !== file.size ||
        (yield* digest.digestHex(Digest.sha256, bytes)) !== file.sha256
      ) {
        return yield* new ProviderInstallationError({
          problem: "Artifact file size or SHA-256 differs from inventory.",
        });
      }
      files.set(name, bytes);
    }
  }
  if (files.size !== expected.size) {
    return yield* new ProviderInstallationError({ problem: "Artifact is missing declared files." });
  }
  yield* Effect.try({
    try: () => {
      const { artifacts } = release;
      const checkManifest = (entry: string, expose: string, effectVersion?: string) => {
        const bytes = files.get(entry);
        if (!bytes) throw new Error("Artifact is missing its federation manifest.");
        validateManifest(bytes, entry, expose, files, effectVersion);
      };
      if ("node" in artifacts) {
        checkManifest(artifacts.node.entry, artifacts.node.expose);
      }
      checkManifest(
        inventory.targets.web,
        artifacts.web.expose,
        !("node" in artifacts) && "effectVersion" in release ? release.effectVersion : undefined,
      );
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
  release: InstalledFeatureRelease,
  inventorySha256: string,
) => verifyArtifact("feature", directory, release, inventorySha256);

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
    artifacts.web.entry !== `${WEB_INSTALLED_PREFIX}${digest}/${web}`
  ) {
    throw new Error("Inventory identity or target differs from the descriptor.");
  }
  for (const [target, entry] of Object.entries(inventory.targets)) {
    assertArtifactPath(entry);
    if (!entry.startsWith(`${target}/`)) {
      throw new Error("Manifests must be in their own target directories.");
    }
  }
  const files = new Set<string>();
  const directories = new Map<string, string>();
  let size = 0;
  for (const file of inventory.files) {
    assertArtifactPath(file.path);
    const folded = file.path.toLowerCase();
    if (
      files.has(folded) ||
      directories.has(folded) ||
      !(file.path.startsWith("web/") || (node !== undefined && file.path.startsWith("node/")))
    ) {
      throw new Error("Artifact paths must be unique and belong to a plugin target.");
    }
    files.add(folded);
    for (let end = folded.lastIndexOf("/"); end > 0; end = folded.lastIndexOf("/", end - 1)) {
      const key = folded.slice(0, end);
      const directory = file.path.slice(0, end);
      const previous = directories.get(key);
      if (previous === directory) break;
      if (previous !== undefined || files.has(key)) {
        throw new Error("Artifact paths conflict on case-insensitive filesystems.");
      }
      directories.set(key, directory);
    }
    size += file.size;
  }
  if (size > remainingBytes) throw new Error("Verified artifacts exceed the size limit.");
  return new Set(directories.values());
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
    const pointer = yield* readDistributionPointer(root, pin, decodeLocalFeaturePointer);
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
  pointer: LocalFeatureInstallPointer,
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
  return yield* verifyLocalInstallation(
    "feature",
    root,
    pointer,
    selection,
    mode,
    (release) => {
      validateFeatureHostCompatibility(release, featureHostCompatibility);
      validateUiReleaseCompatibility(toFeatureUiRelease(release), featureHostCompatibility);
    },
    remainingBytes,
  );
});

const verifyLocalInstallation = Effect.fn("PluginInstallation.verifyLocal")(
  function* <
    Release extends LocalArtifactRelease,
    Pointer extends LocalProviderInstallPointer | LocalFeatureInstallPointer,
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
        (node !== undefined && !node.entry.startsWith("node/"))
      ) {
        return yield* new ProviderInstallationError({
          problem: `The ${kind} descriptor differs from the pinned lock.`,
        });
      }
      yield* decodeMetadata(`Invalid ${kind} artifact path.`, () => {
        if (node !== undefined) assertArtifactPath(node.entry);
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
    active: ProviderInstallPointer | FeatureInstallPointer,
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

export const verifyFeatureInstallation = Effect.fn("FeatureInstallation.verify")(
  function* (root: string, input: unknown) {
    const pointer = yield* decodeMetadata("Invalid feature activation pointer.", () =>
      decodeFeaturePointer(input, strict),
    );
    yield* requireDirectory(root);
    const entries = pointer.format === 1 ? [pointer] : pointer.entries;
    const requested: InstalledFeatureSelection["plugins"][number][] = [];
    const plugins: InstalledFeatureSelection["plugins"][number][] = [];
    const unavailable: FeatureInstallation["unavailable"][number][] = [];
    const webFiles = new Map<string, Uint8Array>();
    const nodeFiles = new Map<string, Uint8Array>();
    let remainingBytes = MAX_INSTALLATION_BYTES;
    for (const entry of entries) {
      const local = yield* verifyLocalFeatureInstallation(root, entry, "installed", remainingBytes);
      remainingBytes = local.remainingBytes;
      requested.push(...local.requestedSelection.plugins);
      plugins.push(...local.installation.selection.plugins);
      unavailable.push(...local.installation.unavailable);
      for (const [path, bytes] of local.installation.webFiles) webFiles.set(path, bytes);
      for (const [path, bytes] of local.installation.nodeFiles) nodeFiles.set(path, bytes);
    }
    const requestedSelection = yield* decodeMetadata("Invalid combined feature selection.", () =>
      decodeInstalledFeatureSelection({ format: 1, plugins: requested }),
    );
    const editor = pointer.format === 2 ? pointer.selectedEditor : undefined;
    const hasEditor =
      editor !== undefined &&
      plugins.some(
        ({ enabled, release }) =>
          enabled &&
          release.contributions.some(
            (item) =>
              item.kind === "composer.editor" &&
              uiContributionId(release.pluginId, item.localId) === editor,
          ),
      );
    const installation: FeatureInstallation = {
      selection: { format: 1, plugins, ...(hasEditor ? { selectedEditor: editor } : {}) },
      unavailable,
      webFiles,
      nodeFiles,
    };
    return { pointer, entries, installation, requestedSelection };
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
    decodeFeaturePointer(activation.active, strict),
  );
});

export const readFeatureInstallation = Effect.fn("FeatureInstallation.read")(function* (
  stateDir: string,
  pin?: FeatureInstallPointer | "none",
) {
  const pointer = pin === undefined ? yield* readFeaturePin(stateDir) : pin;
  if (pointer === "none") return undefined;
  const root = yield* featureInstallationRoot(stateDir);
  return (yield* verifyFeatureInstallation(root, pointer)).installation;
});
