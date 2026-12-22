#!/usr/bin/env node

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { canonicalizeJson } from "@t3tools/contracts";
import {
  decodeInstalledFeatureSelection,
  isBundledFeatureRelease,
  PackableFeatureSelection,
} from "@t3tools/plugin-api/feature-release";
import {
  verifyFeatureArtifact,
  WEB_INSTALLED_PREFIX,
  readPluginFile,
  MAX_METADATA_BYTES,
  MAX_INSTALLATION_BYTES,
} from "@t3tools/plugin-api/installation";
import effectPackageJson from "effect/package.json" with { type: "json" };
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command } from "effect/cli";
import * as Digest from "effect/crypto/Digest";

const nodeManifest = "node/mf-manifest.json";
const webManifest = "web/mf-manifest.json";
const encoder = new TextEncoder();
const decodeSourceSelection = Schema.decodeUnknownSync(
  Schema.fromJsonString(PackableFeatureSelection),
  {
    onExcessProperty: "error",
  },
);

class PackFeaturePluginError extends Schema.TaggedError<PackFeaturePluginError>()(
  "PackFeaturePluginError",
  { message: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {}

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
  const input = yield* readPluginFile(selectionPath, MAX_METADATA_BYTES);
  const selection = yield* Effect.try({
    try: () => {
      const selection = decodeSourceSelection(
        new TextDecoder("utf-8", { fatal: true }).decode(input),
      );
      return decodeInstalledFeatureSelection({
        ...selection,
        plugins: selection.plugins.map(({ enabled, release }) => ({
          enabled,
          release:
            "effectVersion" in release
              ? release
              : { ...release, effectVersion: effectPackageJson.version },
        })),
      });
    },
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
  const descriptor = selected.release;
  if ("operations" in descriptor && !isBundledFeatureRelease(descriptor)) {
    return yield* new PackFeaturePluginError({
      message: "This packer requires a web-only release or a bundled Node and web release.",
    });
  }
  const paired = "operations" in descriptor;
  const targets = paired ? { node: nodeManifest, web: webManifest } : { web: webManifest };
  const pending = Object.keys(targets);
  const sourceTargets = yield* fs.readDirectoryEntries(source);
  if (
    sourceTargets.length !== pending.length ||
    sourceTargets.some(({ name, type }) => type !== "Directory" || !pending.includes(name))
  ) {
    return yield* new PackFeaturePluginError({
      message: `Expected only ${pending.join(" and ")} target directories.`,
    });
  }
  const files = new Map<string, Uint8Array>();
  let remaining = MAX_INSTALLATION_BYTES;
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
      T3CODE_FEATURE_PLUGINS: canonicalizeJson({
        format: 1,
        plugins: [{ enabled: true, release }],
      }),
    },
  });
  if (encoder.encode(pointer).length > MAX_METADATA_BYTES) {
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
          yield* fs.chmod(destination, writeOptions.mode);
        }
        yield* fs.writeFile(path.join(install, "inventory.json"), inventory, writeOptions);
        yield* verifyFeatureArtifact(install, release, inventorySha256);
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
      Argument.withDescription(
        "Federation build directory containing web/ and, for paired releases, node/.",
      ),
    ),
    outputDirectory: Argument.String("new-output-directory").pipe(
      Argument.withDescription("New distribution directory in an existing parent directory."),
    ),
  },
  ({ selection, filesDirectory, outputDirectory }) =>
    packFeaturePlugin(selection, filesDirectory, outputDirectory).pipe(Effect.flatMap(Console.log)),
).pipe(Command.withDescription("Package a built federation feature for T3."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, NodeCrypto.layer]),
    NodeRuntime.runMain,
  );
}
