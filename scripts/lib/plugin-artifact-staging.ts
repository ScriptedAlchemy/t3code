import { canonicalArtifactJson } from "@t3tools/plugin-api/artifacts";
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
  decodeArtifactLock,
  lockedInventory,
  pluginArtifactLock,
  runArtifactOperation,
} from "../../apps/server/src/plugins/artifactFiles.ts";
import { prepareCompanionArtifact } from "../../apps/server/src/plugins/companionArtifact.ts";
import {
  MAX_METADATA_BYTES,
  parseJson,
  readPluginFile,
  requireDirectory,
} from "../../packages/plugin-api/src/artifactInstallation.ts";

export { artifactSha256, pluginArtifactLock };

type Environment = Readonly<Record<string, string | undefined>>;

type CompanionArtifactInput<Release extends FeaturePluginRelease> = Parameters<
  typeof prepareCompanionArtifact<Release>
>[0];

export const preparePluginArtifacts = <Release extends FeaturePluginRelease>(
  input: CompanionArtifactInput<Release>,
) =>
  runArtifactOperation(
    prepareCompanionArtifact(input).pipe(
      Effect.map(({ release, inventorySha256 }) => ({
        release,
        lock: pluginArtifactLock(release, inventorySha256),
      })),
    ),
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
