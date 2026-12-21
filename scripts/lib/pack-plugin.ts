import { canonicalizeJson } from "@t3tools/contracts";
import type {
  BrowserFeatureRelease,
  FeaturePluginRelease,
} from "@t3tools/plugin-api/feature-release";
import {
  verifyFeatureArtifact,
  verifyProviderArtifact,
  WEB_INSTALLED_PREFIX,
  readPluginFile,
  MAX_METADATA_BYTES,
  MAX_INSTALLATION_BYTES,
} from "@t3tools/plugin-api/installation";
import type { ProviderPluginRelease } from "@t3tools/plugin-api/release";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";

type PackableRelease =
  | ProviderPluginRelease
  | BrowserFeatureRelease
  | Extract<FeaturePluginRelease, { format: 1 | 2 }>;

const nodeManifest = "node/mf-manifest.json";
const webManifest = "web/mf-manifest.json";
const encoder = new TextEncoder();

export class PackPluginError extends Schema.TaggedError<PackPluginError>()("PackPluginError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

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
  if (
    provider &&
    (descriptor.artifacts.node.entry.replace(/^\.\//, "") !== nodeManifest ||
      descriptor.artifacts.web.entry.replace(/^\.\//, "") !== webManifest)
  ) {
    return yield* new PackPluginError({
      message: "Use ./node/mf-manifest.json and ./web/mf-manifest.json in provider.json.",
    });
  }
  const paired = provider || "operations" in descriptor;
  const targets = paired ? { node: nodeManifest, web: webManifest } : { web: webManifest };
  const pending = Object.keys(targets);
  const sourceTargets = (yield* fs.readDirectoryEntries(source)).filter(
    ({ name, type }) =>
      !(provider && type === "File" && (name === "provider.json" || name === ".DS_Store")),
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
  const web = {
    ...descriptor.artifacts.web,
    entry: `${WEB_INSTALLED_PREFIX}${inventorySha256}/${webManifest}`,
  };
  const release = paired
    ? {
        ...descriptor,
        artifacts: { node: { ...descriptor.artifacts.node, entry: nodeManifest }, web },
      }
    : { ...descriptor, artifacts: { web } };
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
      [provider ? "T3CODE_PROVIDER_PLUGINS" : "T3CODE_FEATURE_PLUGINS"]: canonicalizeJson({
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
        if ("providers" in release) {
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
