import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { appRemoteEntry, appRemoteName, appShareKey } from "./federation.ts";
import {
  featureClientShareKeys,
  featureNodeShareKeys,
  featureShareConfig,
} from "./featureSharing.ts";
import { secretProviderNodeShareKeys } from "./secretProviderSharing.ts";
import { providerClientShareKeys, providerNodeShareKeys } from "./sharing.ts";

export { WEB_INSTALLED_PREFIX } from "./federation.ts";
export const MAX_METADATA_BYTES = 8 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });

export const ArtifactPath = Schema.String.check(
  Schema.isMaxLength(512),
  Schema.isPattern(/^[a-zA-Z0-9_@.+/-]+$/),
);
export class ProviderInstallationError extends Schema.TaggedError<ProviderInstallationError>()(
  "ProviderInstallationError",
  { problem: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message(): string {
    return this.problem;
  }
}

export const isProviderInstallationError = Schema.is(ProviderInstallationError);

export const parseJson = (bytes: Uint8Array): unknown => JSON.parse(decoder.decode(bytes));

export function assertArtifactPath(value: string) {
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

const readFileWithMode = Effect.fn("PluginInstallation.readFile")(function* (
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
      return { bytes: bytes.subarray(0, size), mode: info.mode };
    }),
  );
});

export const readPluginFile = (filename: string, limit: number) =>
  Effect.map(readFileWithMode(filename, limit), (file) => file.bytes);

export const requireDirectory = Effect.fn("ProviderInstallation.requireDirectory")(function* (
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

const isNestedRemote = Schema.is(
  Schema.Struct({
    federationContainerName: Schema.NonEmptyString,
    entry: Schema.NonEmptyString,
    moduleName: Schema.NonEmptyString,
    version: Schema.optionalKey(Schema.Never),
  }),
);

const isHostSingleton = Schema.is(
  Schema.Struct({
    singleton: Schema.Literal(true),
    fallback: Schema.optionalKey(Schema.Literal("")),
    assets: Schema.Struct({
      js: Schema.Struct({ sync: Schema.Tuple([]), async: Schema.Tuple([]) }),
    }),
  }),
);

function validateShares(shared: readonly unknown[], shares: readonly string[], nested: boolean) {
  for (const item of shared) {
    const share = object(item);
    if (!share || typeof share.name !== "string") throw new Error("Invalid federation share.");
    const key = share.name;
    // A root remote can also import a host API that has since been retired.
    // Reject it before changing activation, even when the manifest has no children.
    const api = key.startsWith("@t3tools/plugin-api/");
    if (!nested && !api) continue;
    const required = featureShareConfig(key).requiredVersion;
    if (!shares.includes(key) && !(shares.includes("effect/") && key.startsWith("effect/"))) {
      if (api || required) {
        const label = /^[a-zA-Z0-9@._/-]{1,128}$/.test(key)
          ? `'${key}'`
          : "required by this plugin";
        throw new ProviderInstallationError({
          problem: `This host does not provide federation share ${label}.`,
        });
      }
      continue;
    }
    if (!nested) continue;
    if (
      !isHostSingleton(share) ||
      (required && (share.version !== required || share.requiredVersion !== required))
    ) {
      throw new Error(`Nested federation share '${key}' must use the host singleton.`);
    }
  }
}

export const invalidFederationManifest = (cause: unknown) =>
  isProviderInstallationError(cause)
    ? cause
    : new ProviderInstallationError({
        problem: "Invalid or unconfined federation manifest.",
        cause,
      });

export function validateManifest(
  bytes: Uint8Array,
  manifest: string,
  expose: string,
  files: ReadonlyMap<string, Uint8Array>,
  kind: "feature" | "provider" | "vault",
) {
  const shares: readonly string[] = manifest.startsWith("web/")
    ? [...featureClientShareKeys, ...providerClientShareKeys]
    : kind === "provider"
      ? providerNodeShareKeys
      : kind === "vault"
        ? secretProviderNodeShareKeys
        : featureNodeShareKeys;
  const checked = new Map<string, ReturnType<typeof checkManifest>>();
  const containers = new Set<string>();
  function visit(path: string, contents: Uint8Array) {
    const known = checked.get(path);
    if (known) return known;
    const result = checkManifest(contents, path, files);
    const { name, remotes } = result;
    const nested = path !== manifest || remotes.length > 0;
    if (nested || kind !== "provider") validateShares(result.shared, shares, nested);
    if (typeof name === "string") {
      if (name === appRemoteName || containers.has(name)) {
        throw new Error("Federation container names must be unique.");
      }
      containers.add(name);
    }
    const base = path.slice(0, path.lastIndexOf("/") + 1);
    for (const remote of remotes) {
      if (!isNestedRemote(remote)) throw new Error("Invalid nested federation remote.");
      const { federationContainerName: container, entry, moduleName } = remote;
      if (container === appRemoteName && entry === appRemoteEntry) {
        // Federation writes this name when a build declares a remote but imports only its types.
        if (moduleName !== "UNKNOWN" && !shares.includes(appShareKey(moduleName))) {
          throw new Error(`This host does not provide T3 API export './${moduleName}'.`);
        }
        continue;
      }
      if (!entry.startsWith("./") || !entry.endsWith(".json")) {
        throw new Error("Nested federation manifests must be relative to their parent.");
      }
      const relative = entry.slice(2);
      assertArtifactPath(relative);
      const childPath = base + relative;
      const childBytes = files.get(childPath);
      if (!childBytes) throw new Error("Nested federation manifest is absent from inventory.");
      const child = visit(childPath, childBytes);
      if (child.name !== container || !child.exports.has(moduleName)) {
        throw new Error("Nested federation container or export does not match its manifest.");
      }
    }
    checked.set(path, result);
    return result;
  }
  if (!visit(manifest, bytes).exports.has(expose.slice(2))) {
    throw new Error("Federation manifest is missing the declared export.");
  }
}

function checkManifest(
  bytes: Uint8Array,
  manifest: string,
  files: ReadonlyMap<string, Uint8Array>,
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
    (value.remotes !== undefined && !Array.isArray(value.remotes))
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
  if (!Array.isArray(value.shared) || !Array.isArray(value.exposes)) {
    throw new Error("Federation manifest is missing the declared export.");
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
  const remotes: unknown[] = value.remotes ?? [];
  const name = metadata.globalName;
  if (
    remotes.length &&
    (typeof name !== "string" || !name.trim() || (value.name !== undefined && name !== value.name))
  ) {
    throw new Error("A nested remote requires a named parent container.");
  }
  return {
    name,
    remotes,
    shared: value.shared,
    exports: new Set(value.exposes.map((entry: unknown) => object(entry)?.name)),
  };
}

export type InstallationMode = "installed" | "distribution";

export const readArtifactFiles = Effect.fn("PluginInstallation.readArtifactFiles")(function* (
  fileRoot: string,
  declared: ReadonlyArray<{
    readonly path: string;
    readonly sha256: string;
    readonly size: number;
    readonly mode: number;
  }>,
  directories: ReadonlySet<string>,
  source: InstallationMode = "installed",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  // Extraction applies the user's umask, so a distribution proves only owner-execute and special bits.
  const permissions = source === "distribution" ? 0o7100 : 0o7777;
  const mask = (yield* HostProcess.isWindows) ? permissions & 0o222 : permissions;
  const expected = new Map(declared.map((file) => [file.path, file]));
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
      const { bytes, mode } = yield* readFileWithMode(path.join(parent, entry.name), file.size);
      if (
        bytes.length !== file.size ||
        (yield* digest.digestHex(Digest.sha256, bytes)) !== file.sha256
      ) {
        return yield* new ProviderInstallationError({
          problem: "Artifact file size or SHA-256 differs from inventory.",
        });
      }
      if ((mode & mask) !== (file.mode & mask)) {
        return yield* new ProviderInstallationError({
          problem: "Artifact file mode differs from inventory.",
        });
      }
      files.set(name, bytes);
    }
  }
  if (files.size !== expected.size) {
    return yield* new ProviderInstallationError({ problem: "Artifact is missing declared files." });
  }
  return files;
});

export function validateArtifactPaths(
  declared: ReadonlyArray<{ readonly path: string; readonly size: number }>,
  remainingBytes: number,
  resources: boolean,
) {
  const files = new Set<string>();
  const directories = new Map<string, string>();
  let size = 0;
  for (const file of declared) {
    assertArtifactPath(file.path);
    const folded = file.path.toLowerCase();
    if (
      files.has(folded) ||
      directories.has(folded) ||
      !(
        file.path.startsWith("node/") ||
        file.path.startsWith("web/") ||
        (resources && file.path.startsWith("resources/"))
      )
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
