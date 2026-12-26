// oxlint-disable-next-line effecttsgo/node-builtin-import -- The producer's lock API returns a synchronous digest.
import * as NodeCrypto from "node:crypto";

import * as PlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { canonicalArtifactJson } from "@t3tools/plugin-api/artifacts";
import {
  FeatureSha256,
  verifyCompanionArtifact,
  type FeatureCompanionVariant,
} from "@t3tools/plugin-api/feature-installation";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Digest from "effect/crypto/Digest";

import {
  ProviderInstallationError,
  readArtifactFiles,
  requireDirectory,
  validateArtifactPaths,
} from "../../../../packages/plugin-api/src/artifactInstallation.ts";

export const artifactSha256 = (bytes: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

const platforms = Schema.Literals(["linux", "darwin", "win32"]);
const architectures = Schema.Literals(["arm64", "x64"]);
const decodePlatform = Schema.decodeUnknownSync(platforms);
const decodeArchitecture = Schema.decodeUnknownSync(architectures);

const ArtifactLock = Schema.Struct({
  format: Schema.Literal(1),
  plugins: Schema.NonEmptyArray(
    Schema.Struct({
      pluginId: Schema.NonEmptyString,
      releaseId: Schema.NonEmptyString,
      descriptorSha256: FeatureSha256,
      inventorySha256: FeatureSha256,
    }),
  ),
});
export const decodeArtifactLock = Schema.decodeUnknownSync(ArtifactLock);
export type ArtifactLock = typeof ArtifactLock.Type;

export function pluginArtifactLock(
  release: FeaturePluginRelease,
  inventorySha256: string,
): ArtifactLock {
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

export function lockedInventory(lock: ArtifactLock, release: FeaturePluginRelease): string {
  const matches = lock.plugins.filter(
    (plugin) => plugin.pluginId === release.pluginId && plugin.releaseId === release.releaseId,
  );
  const [entry] = matches;
  if (
    matches.length !== 1 ||
    !entry ||
    entry.descriptorSha256 !== artifactSha256(canonicalArtifactJson(release))
  ) {
    throw new Error("The feature release does not match its artifact lock.");
  }
  return entry.inventorySha256;
}

export function companionInventoryTarget(
  release: FeaturePluginRelease,
  inventorySha256: string,
  platform: string,
  architecture: string,
): FeatureCompanionVariant {
  const target = decodePlatform(platform);
  const fields = { release, inventorySha256, architecture: decodeArchitecture(architecture) };
  // Inventory verification only uses OS and CPU. The companion producer supplies libc and Node-API.
  return target === "linux"
    ? { ...fields, platform: target, libc: "glibc", minNapi: 1 }
    : { ...fields, platform: target, minNapi: 1 };
}

export const runArtifactOperation = <A, E>(
  operation: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Digest.Digest>,
) => Effect.runPromise(operation.pipe(Effect.provide([NodeServices.layer, PlatformCrypto.layer])));

const exists = Effect.fn("ArtifactFiles.exists")(function* (filename: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.lstat(filename).pipe(
    Effect.as(true),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(false),
    ),
  );
});

export const writeArtifactFiles = Effect.fn("ArtifactFiles.write")(function* (
  directory: string,
  files: ReadonlyMap<string, Uint8Array>,
  modes: ReadonlyMap<string, number>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [file, bytes] of files) {
    const destination = path.join(directory, file);
    yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
    const mode = modes.get(file)!;
    yield* fs.writeFile(destination, bytes, { flag: "wx", mode });
    yield* fs.chmod(destination, mode);
  }
});

export const stageArtifactDirectory = Effect.fn("ArtifactFiles.stageDirectory")(function* <
  A,
  E,
  R,
  E2,
  R2,
>(
  destination: string,
  write: (stage: string) => Effect.Effect<A, E, R>,
  existing: () => Effect.Effect<A, E2, R2>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const parent = path.dirname(destination);
  yield* fs.makeDirectory(parent, { recursive: true });
  yield* requireDirectory(parent);
  if (yield* exists(destination)) return yield* existing();
  const scratch = yield* fs.makeTempDirectoryScoped({ directory: parent, prefix: ".feature-" });
  const stage = path.join(scratch, "artifact");
  yield* fs.makeDirectory(stage);
  const result = yield* write(stage);
  return yield* fs.rename(stage, destination).pipe(
    Effect.as(result),
    Effect.catch((error) =>
      Effect.gen(function* () {
        if (yield* exists(destination)) return yield* existing();
        return yield* error;
      }),
    ),
  );
}, Effect.scoped);

const acquireArtifact = Effect.fn("ArtifactFiles.acquire")(function* (
  root: string,
  seed: string | undefined,
  variant: FeatureCompanionVariant,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const installed = path.join(root, "installed");
  const destination = path.join(installed, variant.inventorySha256);
  const verify = () => verifyCompanionArtifact(destination, variant);
  if (yield* exists(root)) yield* requireDirectory(root);
  if (yield* exists(installed)) yield* requireDirectory(installed);
  if (seed === undefined || (yield* exists(destination))) return yield* verify();
  const seedInstalled = path.join(seed, "installed");
  yield* requireDirectory(seed);
  yield* requireDirectory(seedInstalled);
  const artifact = yield* verifyCompanionArtifact(
    path.join(seedInstalled, variant.inventorySha256),
    variant,
    "distribution",
  );
  return yield* stageArtifactDirectory(
    destination,
    (stage) =>
      Effect.gen(function* () {
        yield* writeArtifactFiles(path.join(stage, "files"), artifact.files, artifact.modes);
        yield* fs.writeFile(path.join(stage, "inventory.json"), artifact.inventoryBytes, {
          flag: "wx",
          mode: 0o444,
        });
        return yield* verifyCompanionArtifact(stage, variant);
      }),
    verify,
  );
});

type VerifiedArtifact = Effect.Success<ReturnType<typeof verifyCompanionArtifact>>;
type InventoryFile = {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly mode: number;
};
type VerifiedInventory = {
  readonly platforms: ReadonlyArray<string>;
  readonly architectures: ReadonlyArray<string>;
  readonly files: ReadonlyArray<InventoryFile>;
  readonly targets: VerifiedArtifact["targets"];
};

export class ArtifactFiles {
  private readonly root: string;
  private readonly lock: ArtifactLock;
  private readonly platform: string;
  private readonly architecture: string;
  private readonly seed: string | undefined;
  private readonly resources = new Map<string, string>();

  constructor(root: string, lock: unknown, platform: string, architecture: string, seed?: string) {
    this.root = root;
    this.lock = decodeArtifactLock(lock, { onExcessProperty: "error" });
    this.platform = platform;
    this.architecture = architecture;
    this.seed = seed;
  }

  private async verifiedRelease(release: FeaturePluginRelease) {
    const digest = lockedInventory(this.lock, release);
    const variant = companionInventoryTarget(release, digest, this.platform, this.architecture);
    const artifact = await runArtifactOperation(acquireArtifact(this.root, this.seed, variant));
    const inventory: VerifiedInventory = JSON.parse(
      new TextDecoder().decode(artifact.inventoryBytes),
    );
    return { digest, artifact, inventory };
  }

  async acquire(release: FeaturePluginRelease) {
    const { digest, inventory } = await this.verifiedRelease(release);
    const resources = await runArtifactOperation(
      Effect.map(Path.Path, (path) =>
        path.resolve(this.root, "installed", digest, "files", inventory.targets.resources),
      ),
    );
    this.resources.set(digest, resources);
    return { inventory };
  }

  resourceRoot(release: FeaturePluginRelease) {
    const directory = this.resources.get(lockedInventory(this.lock, release));
    if (directory === undefined)
      throw new Error("Acquire the feature artifact before reading its resources.");
    return directory;
  }

  async stageWeb(release: FeaturePluginRelease, publicRoot: string) {
    if (!release.artifacts.web) return;
    const { digest, artifact, inventory } = await this.verifiedRelease(release);
    const webFiles = new Map([...artifact.files].filter(([file]) => file.startsWith("web/")));
    const declared = inventory.files.filter(({ path }) => path.startsWith("web/"));
    await runArtifactOperation(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const directories = validateArtifactPaths(declared, Infinity, false);
        const destination = path.join(publicRoot, "federation", "installed", digest);
        const verify = (directory: string) =>
          requireDirectory(directory).pipe(
            Effect.andThen(readArtifactFiles(directory, declared, directories)),
          );
        yield* stageArtifactDirectory(
          destination,
          (stage) =>
            writeArtifactFiles(stage, webFiles, artifact.modes).pipe(Effect.andThen(verify(stage))),
          () => verify(destination),
        );
      }),
    );
  }

  async close() {
    this.resources.clear();
  }
}

export const artifactInputError = (problem: string) => new ProviderInstallationError({ problem });
