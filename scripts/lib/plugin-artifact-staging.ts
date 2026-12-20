import { canonicalArtifactJson } from "@t3tools/plugin-api/artifacts";
import { verifyCompanionArtifact } from "@t3tools/plugin-api/feature-installation";
import {
  decodeFeaturePluginSelection,
  type FeaturePluginRelease,
} from "@t3tools/plugin-api/feature-release";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  ArtifactFiles,
  artifactInputError,
  artifactSha256,
  companionInventoryTarget,
  decodeArtifactLock,
  lockedInventory,
  pluginArtifactLock,
  runArtifactOperation,
  stageArtifactDirectory,
  writeArtifactFiles,
} from "../../apps/server/src/plugins/artifactFiles.ts";
import {
  MAX_METADATA_BYTES,
  WEB_INSTALLED_PREFIX,
  assertArtifactPath,
  parseJson,
  readPluginFile,
  requireDirectory,
} from "../../packages/plugin-api/src/artifactInstallation.ts";

export { artifactSha256, pluginArtifactLock };

const maxFiles = 16_384;
const maxFileBytes = 64 * 1024 * 1024;
const maxArtifactBytes = 512 * 1024 * 1024;
type Environment = Readonly<Record<string, string | undefined>>;

const collectFiles = Effect.fn("FeatureArtifactStaging.collectFiles")(function* (root: string) {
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

export const preparePluginArtifacts = <Release extends FeaturePluginRelease>(input: {
  readonly release: Release;
  readonly files: string;
  readonly store: string;
  readonly platforms: readonly [string];
  readonly architectures: readonly [string];
  readonly targets: { readonly node: string; readonly web?: string; readonly resources: string };
}) =>
  runArtifactOperation(
    Effect.gen(function* () {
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
          return companionInventoryTarget(
            release,
            digest,
            input.platforms[0],
            input.architectures[0],
          );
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
      return { release, lock: pluginArtifactLock(release, digest) };
    }),
  );

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const readSelection = (environment: Environment) =>
  runArtifactOperation(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = environment.T3CODE_PLUGIN_ARTIFACT_STORE?.trim();
      const selection = environment.T3CODE_FEATURE_PLUGINS?.trim();
      const lockText = environment.T3CODE_PLUGIN_ARTIFACT_LOCK?.trim();
      if (!root && !selection && !lockText) return;
      if (!root || !selection) {
        return yield* artifactInputError(
          "Staging requires an artifact store and feature selection.",
        );
      }
      yield* requireDirectory(root);
      const lockInput =
        lockText ?? (yield* readPluginFile(path.join(root, "lock.json"), MAX_METADATA_BYTES));
      return yield* Effect.try({
        try: () => {
          const lock = decodeArtifactLock(
            typeof lockInput === "string" ? decodeJson(lockInput) : parseJson(lockInput),
            { onExcessProperty: "error" },
          );
          const decoded = decodeFeaturePluginSelection(decodeJson(selection), {
            onExcessProperty: "error",
          });
          const releases = decoded.plugins
            .filter(({ enabled }) => enabled)
            .map(({ release }) => release);
          for (const release of releases) lockedInventory(lock, release);
          return { root, lock, releases, selection: canonicalArtifactJson(decoded) };
        },
        catch: (cause) => artifactInputError(String(cause)),
      });
    }),
  );

export async function stageInstalledPluginWebArtifacts(
  publicRoot: string,
  environment: Environment,
  platform: string,
  architecture: string,
) {
  const selected = await readSelection(environment);
  if (!selected) return;
  const store = new ArtifactFiles(selected.root, selected.lock, platform, architecture);
  try {
    for (const release of selected.releases) await store.stageWeb(release, publicRoot);
  } finally {
    await store.close();
  }
}

export async function stageInstalledPluginStore(
  destination: string,
  environment: Environment,
  platform: string,
  architecture: string,
) {
  const selected = await readSelection(environment);
  if (!selected) return;
  const store = new ArtifactFiles(
    destination,
    selected.lock,
    platform,
    architecture,
    selected.root,
  );
  try {
    for (const release of selected.releases) await store.acquire(release);
  } finally {
    await store.close();
  }
  await runArtifactOperation(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const lock = canonicalArtifactJson(selected.lock);
      yield* fs.makeDirectory(destination, { recursive: true });
      yield* requireDirectory(destination);
      yield* fs.writeFileString(path.join(destination, "lock.json"), lock, { flag: "wx" });
      yield* fs.writeFileString(
        path.join(destination, "selection.json"),
        canonicalArtifactJson({
          format: 1,
          lockSha256: artifactSha256(lock),
          environment: { T3CODE_FEATURE_PLUGINS: selected.selection },
        }),
        { flag: "wx" },
      );
    }),
  );
}
