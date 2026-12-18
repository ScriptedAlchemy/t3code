import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const WEB_INSTALLED_PREFIX = "/federation/installed/";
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

export function validateManifest(
  bytes: Uint8Array,
  manifest: string,
  expose: string,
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

export const readArtifactFiles = Effect.fn("PluginInstallation.readArtifactFiles")(function* (
  fileRoot: string,
  declared: ReadonlyArray<{
    readonly path: string;
    readonly sha256: string;
    readonly size: number;
  }>,
  directories: ReadonlySet<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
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
