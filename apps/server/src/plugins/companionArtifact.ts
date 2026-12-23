import { canonicalArtifactJson } from "@t3tools/plugin-api/artifacts";
import { verifyCompanionArtifact } from "@t3tools/plugin-api/feature-installation";
import {
  decodeFeaturePluginSelection,
  type FeaturePluginRelease,
} from "@t3tools/plugin-api/feature-release";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  MAX_METADATA_BYTES,
  WEB_INSTALLED_PREFIX,
  assertArtifactPath,
  readPluginFile,
  requireDirectory,
} from "../../../../packages/plugin-api/src/artifactInstallation.ts";
import {
  artifactInputError,
  artifactSha256,
  companionInventoryTarget,
  stageArtifactDirectory,
  writeArtifactFiles,
} from "./artifactFiles.ts";

const maxFiles = 16_384;
const maxFileBytes = 64 * 1024 * 1024;
const maxArtifactBytes = 512 * 1024 * 1024;

const collectFiles = Effect.fn("CompanionArtifact.collectFiles")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = new Map<string, Uint8Array>();
  const modes = new Map<string, number>();
  const pending = [""];
  let remaining = maxArtifactBytes;
  while (pending.length > 0) {
    const directory = pending.pop()!;
    const parent = path.join(root, directory);
    yield* requireDirectory(parent);
    for (const entry of yield* fs.readDirectoryEntries(parent)) {
      const name = directory ? `${directory}/${entry.name}` : entry.name;
      yield* Effect.try({
        try: () => assertArtifactPath(name),
        catch: () => artifactInputError(`Invalid artifact path: ${name}`),
      });
      if (entry.type === "Directory") {
        pending.push(name);
        continue;
      }
      if (entry.type !== "File" || files.size >= maxFiles) {
        return yield* artifactInputError(
          "Artifact source contains a link, special file, or too many files.",
        );
      }
      const source = path.join(parent, entry.name);
      const { mode } = yield* fs.lstat(source);
      if ((mode & 0o6000) !== 0)
        return yield* artifactInputError("Artifact source contains a set-ID file.");
      const bytes = yield* readPluginFile(source, Math.min(maxFileBytes, remaining));
      files.set(name, bytes);
      modes.set(name, mode & 0o111 ? 0o555 : 0o444);
      remaining -= bytes.length;
    }
  }
  return { files, modes };
});

/** Hashes one platform's files into a companion store and verifies the result as the installer does. */
export const prepareCompanionArtifact = Effect.fn("CompanionArtifact.prepare")(function* <
  Release extends FeaturePluginRelease,
>(input: {
  readonly release: Release;
  readonly files: string;
  readonly store: string;
  readonly platforms: readonly [string];
  readonly architectures: readonly [string];
  readonly targets: { readonly node: string; readonly web?: string; readonly resources: string };
}) {
  const web = input.release.artifacts.web;
  if ((web === undefined) !== (input.targets.web === undefined)) {
    return yield* artifactInputError("The browser target must match the release artifacts.");
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { files, modes } = yield* collectFiles(path.resolve(input.files));
  const inventoryBytes = new TextEncoder().encode(
    canonicalArtifactJson({
      format: 1,
      pluginId: input.release.pluginId,
      releaseId: input.release.releaseId,
      platforms: input.platforms,
      architectures: input.architectures,
      targets: input.targets,
      files: [...files.keys()].sort().map((file) => {
        const bytes = files.get(file)!;
        return {
          path: file,
          size: bytes.length,
          mode: modes.get(file)!,
          sha256: artifactSha256(bytes),
        };
      }),
    }),
  );
  if (inventoryBytes.length > MAX_METADATA_BYTES) {
    return yield* artifactInputError("Artifact inventory exceeds the size limit.");
  }
  const digest = artifactSha256(inventoryBytes);
  const release =
    web === undefined
      ? input.release
      : {
          ...input.release,
          artifacts: {
            ...input.release.artifacts,
            web: { ...web, entry: `${WEB_INSTALLED_PREFIX}${digest}/${input.targets.web}` },
          },
        };
  const variant = yield* Effect.try({
    try: () => {
      decodeFeaturePluginSelection(
        { format: 1, plugins: [{ enabled: true, release }] },
        { onExcessProperty: "error" },
      );
      return companionInventoryTarget(release, digest, input.platforms[0], input.architectures[0]);
    },
    catch: (cause) => artifactInputError(String(cause)),
  });
  const destination = path.join(input.store, "installed", digest);
  yield* stageArtifactDirectory(
    destination,
    (stage) =>
      Effect.gen(function* () {
        yield* writeArtifactFiles(path.join(stage, "files"), files, modes);
        yield* fs.writeFile(path.join(stage, "inventory.json"), inventoryBytes, {
          flag: "wx",
          mode: 0o444,
        });
        return yield* verifyCompanionArtifact(stage, variant);
      }),
    () => verifyCompanionArtifact(destination, variant),
  );
  return { release, inventorySha256: digest };
});
