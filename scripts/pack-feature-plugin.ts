#!/usr/bin/env node

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { canonicalizeJson } from "@t3tools/contracts";
import { decodeFeaturePluginSelection } from "@t3tools/plugin-api/feature-release";
import { verifyProviderArtifact, WEB_INSTALLED_PREFIX } from "@t3tools/plugin-api/installation";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command } from "effect/cli";
import * as Digest from "effect/crypto/Digest";

const targets = { node: "node/mf-manifest.json", web: "web/mf-manifest.json" };
const maxArtifactBytes = 64 * 1024 * 1024;
const maxMetadataBytes = 8 * 1024 * 1024;
const encoder = new TextEncoder();
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

class PackFeaturePluginError extends Schema.TaggedError<PackFeaturePluginError>()(
  "PackFeaturePluginError",
  { message: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {}

const readRegularFile = Effect.fn("PackFeaturePlugin.readRegularFile")(function* (
  filename: string,
  limit: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const found = yield* fs.lstat(filename);
  if (found.type !== "File" || found.size > BigInt(limit)) {
    return yield* new PackFeaturePluginError({
      message: `Expected a regular file within the size limit at ${filename}.`,
    });
  }
  const file = yield* fs.open(filename, { noFollow: !(yield* HostProcess.isWindows) });
  const info = yield* file.stat;
  if (
    info.type !== "File" ||
    info.size !== found.size ||
    (info.nlink._tag === "Some" && info.nlink.value !== 1n) ||
    info.dev !== found.dev ||
    (info.ino._tag === "Some" && found.ino._tag === "Some" && info.ino.value !== found.ino.value)
  ) {
    return yield* new PackFeaturePluginError({ message: `Invalid artifact file at ${filename}.` });
  }
  const size = Number(info.size);
  const bytes = new Uint8Array(size + 1);
  let length = 0;
  while (length < bytes.length) {
    const count = yield* file.read(bytes.subarray(length));
    if (count === 0) break;
    length += count;
  }
  if (length !== size) {
    return yield* new PackFeaturePluginError({
      message: `File changed while reading ${filename}.`,
    });
  }
  return bytes.subarray(0, size);
}, Effect.scoped);

export const packFeaturePlugin = Effect.fn("PackFeaturePlugin.pack")(function* (
  selectionPath: string,
  filesDirectory: string,
  outputDirectory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const sha256 = (bytes: Uint8Array) => digest.digestHex(Digest.sha256, bytes);
  const source = path.resolve(filesDirectory);
  const output = path.resolve(outputDirectory);
  const input = yield* readRegularFile(selectionPath, maxMetadataBytes);
  const selection = yield* Effect.try({
    try: () =>
      decodeFeaturePluginSelection(
        decodeJson(new TextDecoder("utf-8", { fatal: true }).decode(input)),
      ),
    catch: (cause) =>
      new PackFeaturePluginError({ message: "Invalid feature plugin selection.", cause }),
  });
  const [selected] = selection.plugins;
  if (selection.plugins.length !== 1 || !selected?.enabled) {
    return yield* new PackFeaturePluginError({
      message: "Select exactly one enabled feature release.",
    });
  }

  if ((yield* fs.lstat(source)).type !== "Directory") {
    return yield* new PackFeaturePluginError({ message: "Expected a federation build directory." });
  }
  const sourceTargets = yield* fs.readDirectoryEntries(source);
  if (
    sourceTargets.length !== 2 ||
    sourceTargets.some(
      ({ name, type }) => type !== "Directory" || (name !== "node" && name !== "web"),
    )
  ) {
    return yield* new PackFeaturePluginError({
      message: "Expected only node and web target directories.",
    });
  }
  const pending = ["node", "web"];
  const files = new Map<string, Uint8Array>();
  let remaining = maxArtifactBytes;
  while (pending.length > 0) {
    const directory = pending.pop()!;
    const parent = path.join(source, directory);
    if ((yield* fs.lstat(parent)).type !== "Directory") {
      return yield* new PackFeaturePluginError({
        message: `Expected a directory at ${directory}.`,
      });
    }
    for (const entry of yield* fs.readDirectoryEntries(parent)) {
      const filename = `${directory}/${entry.name}`;
      if (entry.type === "Directory") {
        pending.push(filename);
      } else {
        const bytes = yield* readRegularFile(path.join(parent, entry.name), remaining);
        files.set(filename, bytes);
        remaining -= bytes.length;
      }
    }
  }
  const { pluginId, releaseId } = selected.release;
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
  const release = {
    ...selected.release,
    artifacts: {
      node: { ...selected.release.artifacts.node, entry: targets.node },
      web: {
        ...selected.release.artifacts.web,
        entry: `${WEB_INSTALLED_PREFIX}${inventorySha256}/${targets.web}`,
      },
    },
  };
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
      T3CODE_FEATURE_PLUGINS: canonicalizeJson({
        format: 1,
        plugins: [{ enabled: true, release }],
      }),
    },
  });
  if (encoder.encode(pointer).length > maxMetadataBytes) {
    return yield* new PackFeaturePluginError({
      message: "Packed feature selection exceeds the size limit.",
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
        }
        yield* fs.writeFile(path.join(install, "inventory.json"), inventory, writeOptions);
        yield* verifyProviderArtifact(install, { ...release, providers: [] }, inventorySha256);
        yield* fs.writeFile(path.join(output, "lock.json"), lock, writeOptions);
        yield* fs.writeFileString(path.join(output, "selection.json"), pointer, writeOptions);
      }),
    (_, exit) =>
      Exit.isFailure(exit)
        ? fs.remove(output, { recursive: true }).pipe(Effect.ignore)
        : Effect.void,
  );
  return lockSha256;
});

const command = Command.make(
  "pack-feature-plugin",
  {
    selection: Argument.String("selection.json").pipe(
      Argument.withDescription("Feature plugin selection with one enabled release."),
    ),
    filesDirectory: Argument.String("files-directory").pipe(
      Argument.withDescription("Federation build directory containing node/ and web/."),
    ),
    outputDirectory: Argument.String("new-output-directory").pipe(
      Argument.withDescription("New distribution directory in an existing parent directory."),
    ),
  },
  ({ selection, filesDirectory, outputDirectory }) =>
    packFeaturePlugin(selection, filesDirectory, outputDirectory).pipe(Effect.flatMap(Console.log)),
).pipe(Command.withDescription("Package a built node and web federation pair for T3."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, NodeCrypto.layer]),
    NodeRuntime.runMain,
  );
}
