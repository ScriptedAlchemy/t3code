import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";

/** A project worker's derived cache directory. Contents survive restarts until its identity changes. */
export interface WorkerCache {
  readonly directory: string;
  readonly revision: string;
  readonly retention: "derived";
}

export interface WorkerCacheInput {
  readonly cacheRoot: string;
  readonly pluginId: string;
  readonly projectId: ProjectId;
  readonly workerLocalId: string;
  readonly workspaceRoot: string;
  readonly projectCreatedAt: string;
  readonly workerVersion: number;
  readonly checkoutIds: ReadonlyArray<string>;
}

const REVISION = /^[a-f0-9]{64}$/;
const encodeIdentity = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.TupleWithRest(Schema.Tuple([Schema.String, Schema.String, Schema.Int]), [Schema.String]),
  ),
);
const PRIVATE_DIRECTORY = 0o700;

const refuse = (method: string, description: string) =>
  PlatformError.badArgument({ module: "FeatureWorkerCache", method, description });

const isNotFound = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound";

const projectCacheDirectory = (
  path: Path.Path,
  cacheRoot: string,
  pluginId: string,
  projectId: ProjectId,
) => path.join(cacheRoot, featureResourceDirectory(pluginId, projectId));

/**
 * Ensures `directory` is a real, private directory. A symlink or any other
 * file type at that path is refused rather than followed.
 */
const ensurePrivateDirectory = Effect.fn("FeatureWorkerCache.ensurePrivateDirectory")(function* (
  fs: FileSystem.FileSystem,
  directory: string,
) {
  yield* fs.makeDirectory(directory, { mode: PRIVATE_DIRECTORY }).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "AlreadyExists",
      () => Effect.void,
    ),
  );
  const info = yield* fs.lstat(directory);
  if (info.type !== "Directory")
    return yield* refuse("prepareWorkerCache", `${directory} is a ${info.type}, not a directory`);
  if ((info.mode & 0o777) !== PRIVATE_DIRECTORY) yield* fs.chmod(directory, PRIVATE_DIRECTORY);
});

/**
 * A different workspace root, creation time, worker version or physical checkout invalidates
 * the derived cache. Pruning leaves entries not named like revisions alone.
 */
export const prepareWorkerCache = Effect.fn("FeatureWorkerCache.prepare")(function* (
  input: WorkerCacheInput,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const identity = yield* encodeIdentity([
    input.workspaceRoot,
    input.projectCreatedAt,
    input.workerVersion,
    ...input.checkoutIds.toSorted(),
  ]).pipe(Effect.mapError((cause) => refuse("prepareWorkerCache", cause.message)));
  const revision = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(identity));
  const cacheRoot = path.resolve(input.cacheRoot);
  const workerDirectory = path.join(
    projectCacheDirectory(path, cacheRoot, input.pluginId, input.projectId),
    featureResourceDirectory(input.workerLocalId, "cache"),
  );
  const directory = path.join(workerDirectory, revision);

  // The cache root's ancestors may be links (macOS /tmp); the root and everything inside it may not.
  yield* fs.makeDirectory(path.dirname(cacheRoot), { recursive: true });
  let current = cacheRoot;
  yield* ensurePrivateDirectory(fs, current);
  for (const component of path.relative(cacheRoot, directory).split(path.sep)) {
    current = path.join(current, component);
    yield* ensurePrivateDirectory(fs, current);
  }

  for (const sibling of yield* fs.readDirectory(workerDirectory)) {
    if (sibling === revision || !REVISION.test(sibling)) continue;
    const target = path.join(workerDirectory, sibling);
    yield* fs.lstat(target).pipe(
      // Removing a link unlinks it; only a real directory is removed recursively.
      Effect.flatMap((info) =>
        fs.remove(target, { recursive: info.type === "Directory", force: true }),
      ),
      Effect.catchIf(isNotFound, () => Effect.void),
    );
  }

  return { directory, revision, retention: "derived" } satisfies WorkerCache as WorkerCache;
});

const removeCacheDirectory = Effect.fn("FeatureWorkerCache.removeDirectory")(function* (
  cacheRoot: string,
  directory: string,
  project: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let current = path.resolve(cacheRoot);
  if ((yield* fs.lstat(current)).type !== "Directory") return;
  for (const part of path.relative(current, directory).split(path.sep)) {
    if (!part || part === ".." || path.isAbsolute(part)) return;
    current = path.join(current, part);
    if ((yield* fs.lstat(current)).type !== "Directory") return;
  }
  // Long encoded IDs may continue below this directory. Only the worker namespace belongs
  // to this project. A nonrecursive remove leaves any longer project's subtree intact.
  if (project) yield* fs.remove(path.join(current, "plugin"), { recursive: true, force: true });
  yield* fs.remove(current, { recursive: !project, force: true });
}, Effect.ignore());

/** Removes one worker revision. Missing paths and removal failures are ignored. */
export const removeWorkerCache = (cacheRoot: string, cache: WorkerCache) =>
  removeCacheDirectory(cacheRoot, cache.directory, false);

/**
 * Removes deleted projects' caches of every plugin found on disk, so one that is disabled or
 * uninstalled leaves nothing behind. The `loaded` plugins remove their own after stopping their
 * workers. Failures are ignored; the next start tries again.
 */
export const removeDeletedProjectCaches = Effect.fn("FeatureWorkerCache.removeDeletedProjects")(
  function* (input: {
    readonly cacheRoot: string;
    readonly projectIds: ReadonlyArray<ProjectId>;
    readonly loaded: Iterable<string>;
  }) {
    if (input.projectIds.length === 0) return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cacheRoot = path.resolve(input.cacheRoot);
    const loaded = new Set(
      Array.from(input.loaded, (pluginId) =>
        path.join(cacheRoot, featureResourceDirectory(pluginId, "").split("/release/")[0]!),
      ),
    );
    // Long plugin IDs span nested `id-` directories, and one ID can be a prefix of another.
    const pending = [path.join(cacheRoot, "plugin")];
    for (let directory = pending.pop(); directory !== undefined; directory = pending.pop()) {
      const isDirectory = yield* fs.lstat(directory).pipe(
        Effect.map((info) => info.type === "Directory"),
        Effect.orElseSucceed(() => false),
      );
      if (!isDirectory) continue;
      const names = yield* fs
        .readDirectory(directory)
        .pipe(Effect.orElseSucceed((): string[] => []));
      for (const name of names) {
        if (name.startsWith("id")) pending.push(path.join(directory, name));
      }
      if (!names.includes("release") || loaded.has(directory)) continue;
      for (const projectId of input.projectIds) {
        // The part below `release` names the project whatever the plugin is.
        const project = featureResourceDirectory("", projectId).split("/release/")[1]!;
        yield* removeCacheDirectory(cacheRoot, path.join(directory, "release", project), true);
      }
    }
  },
);

/** Removes every worker cache a plugin keeps for one project. Missing paths and removal failures are ignored. */
export const removeProjectCaches = Effect.fn("FeatureWorkerCache.removeProject")(function* (input: {
  readonly cacheRoot: string;
  readonly pluginId: string;
  readonly projectId: ProjectId;
}) {
  const path = yield* Path.Path;
  yield* removeCacheDirectory(
    input.cacheRoot,
    projectCacheDirectory(path, path.resolve(input.cacheRoot), input.pluginId, input.projectId),
    true,
  );
});
