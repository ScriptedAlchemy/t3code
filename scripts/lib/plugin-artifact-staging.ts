// oxlint-disable effecttsgo/node-builtin-import -- Shared by Vite lifecycle hooks and the standalone distribution artifact CLI.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePathLayer from "@effect/platform-node/NodePath";
import * as Effect from "effect/Effect";

import {
  assertPluginArtifactPath,
  canonicalArtifactJson,
  validatePluginArtifactInventory,
  type PluginArtifactInventory,
  type PluginArtifactLock,
} from "@t3tools/plugin-api/artifacts";
import {
  prepareArtifactSelection,
  readArtifactSelection,
  resolvePluginEnvironment,
  selectedPluginReleases,
  selectPluginEnvironment,
} from "@t3tools/plugin-api/artifact-selection";

import {
  ArtifactFiles,
  type ArtifactRelease,
} from "../../apps/server/src/plugins/artifactFiles.ts";

export const artifactSha256 = (value: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

export function pluginArtifactLock(
  release: ArtifactRelease,
  inventorySha256: string,
): PluginArtifactLock {
  return {
    format: 1,
    plugins: [
      {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        descriptorSha256: artifactSha256(canonicalArtifactJson(release)),
        inventorySha256,
      },
    ],
  };
}

export async function preparePluginArtifacts<Release extends ArtifactRelease>(input: {
  readonly release: Release;
  readonly files: string;
  readonly store: string;
  readonly platforms: PluginArtifactInventory["platforms"];
  readonly architectures: PluginArtifactInventory["architectures"];
  readonly targets: PluginArtifactInventory["targets"];
}): Promise<{ readonly release: Release; readonly lock: PluginArtifactLock }> {
  const files: PluginArtifactInventory["files"][number][] = [];
  const walk = async (relative: string): Promise<void> => {
    const directory = NodePath.join(input.files, relative);
    if (!(await NodeFSP.lstat(directory)).isDirectory())
      throw new Error("Artifact source must be a directory.");
    for (const entry of await NodeFSP.readdir(directory, { withFileTypes: true })) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      assertPluginArtifactPath(name);
      if (entry.isDirectory()) await walk(name);
      else if (entry.isFile()) {
        const source = NodePath.join(input.files, name);
        const stat = await NodeFSP.lstat(source);
        if (stat.size > 67_108_864 || stat.nlink !== 1 || (stat.mode & 0o6000) !== 0)
          throw new Error("Artifact source file exceeds its limits.");
        const bytes = await NodeFSP.readFile(source);
        files.push({
          path: name,
          size: bytes.length,
          sha256: artifactSha256(bytes),
          mode: stat.mode & 0o111 ? 0o555 : 0o444,
        });
      } else throw new Error("Artifact sources cannot contain links or special files.");
    }
  };
  await walk("");
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (files.length === 0) throw new Error("Artifact set is empty.");
  const inventory: PluginArtifactInventory = {
    format: 1,
    pluginId: input.release.pluginId,
    releaseId: input.release.releaseId,
    platforms: input.platforms,
    architectures: input.architectures,
    targets: input.targets,
    files: files as [PluginArtifactInventory["files"][number], ...PluginArtifactInventory["files"]],
  };
  validatePluginArtifactInventory(inventory);
  const inventorySha256 = artifactSha256(canonicalArtifactJson(inventory));
  const release =
    input.release.artifacts.web === undefined
      ? input.release
      : {
          ...input.release,
          artifacts: {
            ...input.release.artifacts,
            web: {
              ...input.release.artifacts.web,
              entry: `/federation/installed/${inventorySha256}/${input.targets.web}`,
            },
          },
        };
  if (input.release.artifacts.web !== undefined && input.targets.web === undefined)
    throw new Error("A selected browser contribution requires a browser target.");
  const lock = pluginArtifactLock(release, inventorySha256);
  const parent = NodePath.join(input.store, "staged");
  await NodeFSP.mkdir(parent, { recursive: true });
  const temporary = await NodeFSP.mkdtemp(NodePath.join(parent, ".prepare-"));
  try {
    await NodeFSP.cp(input.files, NodePath.join(temporary, "files"), {
      recursive: true,
      dereference: false,
    });
    await NodeFSP.writeFile(
      NodePath.join(temporary, "inventory.json"),
      canonicalArtifactJson(inventory),
    );
    try {
      await NodeFSP.rename(temporary, NodePath.join(parent, inventorySha256));
    } catch (error) {
      if (
        error === null ||
        typeof error !== "object" ||
        !("code" in error) ||
        (error.code !== "EEXIST" && error.code !== "ENOTEMPTY")
      )
        throw error;
    }
    const store = new ArtifactFiles(input.store, lock, input.platforms[0], input.architectures[0]);
    try {
      await store.acquire(release);
    } finally {
      await store.close();
    }
    return { release: release as Release, lock };
  } finally {
    await NodeFSP.rm(temporary, { recursive: true, force: true });
  }
}

export async function resolveInstalledPluginEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): Promise<Readonly<Record<string, string | undefined>>> {
  const root = environment.T3CODE_PLUGIN_ARTIFACT_STORE?.trim();
  if (!root || environment.T3CODE_PLUGIN_ARTIFACT_LOCK?.trim()) return environment;
  const defaults = await Effect.runPromise(
    readArtifactSelection(root).pipe(
      Effect.provide([NodeCryptoLayer.layer, NodeFileSystem.layer, NodePathLayer.layer]),
    ),
  );
  return resolvePluginEnvironment(defaults, environment);
}

async function readPluginStagingInputs(environment: Readonly<Record<string, string | undefined>>) {
  const root = environment.T3CODE_PLUGIN_ARTIFACT_STORE?.trim();
  const configured = environment.T3CODE_PLUGIN_ARTIFACT_LOCK?.trim();
  if (!root && !configured) return undefined;
  if (!root) throw new Error("A distribution lock requires an installed artifact store.");
  const lock = JSON.parse(
    configured || (await NodeFSP.readFile(NodePath.join(root, "lock.json"), "utf8")),
  );
  return { root, lock, environment: await resolveInstalledPluginEnvironment(environment) };
}

export async function stageInstalledPluginWebArtifacts(
  publicRoot: string,
  environment: Readonly<Record<string, string | undefined>>,
  platform: string,
  architecture: string,
): Promise<void> {
  const inputs = await readPluginStagingInputs(environment);
  if (inputs === undefined) return;
  const { root, lock } = inputs;
  const releases = selectedPluginReleases(selectPluginEnvironment(inputs.environment)).filter(
    (release) => "web" in release.artifacts && release.artifacts.web !== undefined,
  );
  for (const arch of architecture === "universal" ? ["x64", "arm64"] : [architecture]) {
    const store = new ArtifactFiles(root, lock, platform, arch);
    try {
      for (const release of releases) await store.stageWeb(release, publicRoot);
    } finally {
      await store.close();
    }
  }
}

export async function stageInstalledPluginStore(
  destination: string,
  environment: Readonly<Record<string, string | undefined>>,
  platform: string,
  architecture: string,
): Promise<void> {
  await NodeFSP.mkdir(destination, { recursive: true });
  const inputs = await readPluginStagingInputs(environment);
  if (inputs === undefined) return;
  const { root, lock } = inputs;
  const selection = await Effect.runPromise(
    prepareArtifactSelection(inputs.environment, lock).pipe(Effect.provide(NodeCryptoLayer.layer)),
  );
  for (const arch of architecture === "universal" ? ["x64", "arm64"] : [architecture]) {
    const source = new ArtifactFiles(root, lock, platform, arch);
    const target = new ArtifactFiles(destination, lock, platform, arch, root);
    try {
      for (const release of selectedPluginReleases(selection.environment)) {
        await source.acquire(release);
        await target.acquire(release);
      }
    } finally {
      await target.close();
      await source.close();
    }
  }
  await NodeFSP.writeFile(NodePath.join(destination, "lock.json"), canonicalArtifactJson(lock));
  await NodeFSP.writeFile(
    NodePath.join(destination, "selection.json"),
    canonicalArtifactJson(selection),
  );
}
