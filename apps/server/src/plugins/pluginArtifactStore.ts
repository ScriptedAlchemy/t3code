import {
  MAX_METADATA_BYTES,
  ProviderInstallationError,
  featureInventoryName,
  isProviderInstallationError,
  readPluginFile,
} from "@t3tools/plugin-api/installation";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";

import { writeArtifactFiles } from "./artifactFiles.ts";
import { acquireServiceSelectionLock } from "../cloud/serviceSelectionLock.ts";

// Selection locks use Node directly. The other writes arrive through Effect's FileSystem.
export function pluginWriteError(problem: string, cause: unknown) {
  const error = PlatformError.isPlatformError(cause) ? cause.reason.cause : cause;
  switch (Predicate.hasProperty(error, "code") ? error.code : undefined) {
    case "EDQUOT":
    case "ENOSPC":
      problem = "There is no space for plugin changes. Free up space on the server and try again.";
      break;
    case "EACCES":
    case "EPERM":
    case "EROFS":
      problem =
        "T3 Code cannot write plugin files. Check folder permissions on the server and try again.";
      break;
  }
  return new ProviderInstallationError({ problem, cause });
}

interface Distribution<Release> {
  readonly pointer: { readonly lockSha256: string };
  readonly lockBytes: Uint8Array;
  readonly artifacts: ReadonlyArray<{
    readonly release: Release;
    readonly digest: string;
    readonly inventoryBytes: Uint8Array;
    readonly files: ReadonlyMap<string, Uint8Array>;
    readonly modes: ReadonlyMap<string, number>;
  }>;
}

export const makePluginArtifactStore = Effect.fn("PluginArtifactStore.make")(function* <Pointer>(
  kind: "provider" | "feature",
  root: string,
  encodeActivation: (
    active: Pointer,
    previous: unknown,
  ) => Effect.Effect<string, ProviderInstallationError>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const activationPath = path.join(root, "activation.json");

  const ensureDirectory = Effect.fn("PluginArtifactStore.ensureDirectory")(function* (
    directory: string,
  ) {
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    if ((yield* fs.lstat(directory)).type !== "Directory") {
      return yield* new ProviderInstallationError({
        problem: `Invalid ${kind} installation directory.`,
      });
    }
  });

  // Stages exist only while their creator holds the activation lock, so under it any found are abandoned.
  const removeAbandonedStages = Effect.fn("PluginArtifactStore.removeAbandonedStages")(
    function* () {
      const stages = [
        [path.join(root, "installed"), ".install-"],
        [path.join(root, "locks"), ".lock-"],
        ...(kind === "feature" ? [[root, ".repair-"] as const] : []),
      ] as const;
      const isDirectory = (target: string) =>
        fs.lstat(target).pipe(
          Effect.map(({ type }) => type === "Directory"),
          Effect.orElseSucceed(() => false),
        );
      for (const [directory, prefix] of stages) {
        if (!(yield* isDirectory(directory))) continue;
        const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
        for (const name of names) {
          const stage = path.join(directory, name);
          if (!name.startsWith(prefix) || !(yield* isDirectory(stage))) continue;
          yield* fs
            .remove(stage, { recursive: true })
            .pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Could not remove an abandoned plugin stage.", { stage, cause }),
              ),
            );
        }
      }
    },
  );

  const exclusive = <A, E, R>(operation: string, body: Effect.Effect<A, E, R>) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* ensureDirectory(root);
        yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => acquireServiceSelectionLock(activationPath),
            catch: (cause) =>
              pluginWriteError(
                `Cannot lock ${kind} activation. Wait for other plugin changes to finish and try again.`,
                cause,
              ),
          }),
          (release) =>
            Effect.sync(release).pipe(Effect.catchDefect((cause) => Effect.logWarning(cause))),
        );
        yield* removeAbandonedStages();
        return yield* body;
      }),
    ).pipe(
      Effect.mapError((cause) =>
        isProviderInstallationError(cause)
          ? cause
          : pluginWriteError(`Cannot ${operation} ${kind} installation.`, cause),
      ),
    );

  const activate = Effect.fn("PluginArtifactStore.activate")(function* (
    active: Pointer,
    previous: unknown,
  ) {
    const contents = yield* encodeActivation(active, previous);
    yield* writeFileStringAtomically({ filePath: activationPath, contents, mode: 0o600 });
  });

  const deactivate = fs.remove(activationPath, { force: true });

  /** Deletes the files of a pin that no saved selection names. */
  const discard = Effect.fn("PluginArtifactStore.discard")(function* (
    pin: string,
    inventorySha256: string,
  ) {
    const installed = path.join(root, "installed");
    const name = yield* featureInventoryName(installed, inventorySha256, pin);
    yield* fs.remove(path.join(installed, name), { recursive: true, force: true });
    yield* fs.remove(path.join(root, "locks", pin + ".json"), { force: true });
  });

  const stageDistribution = Effect.fn("PluginArtifactStore.stageDistribution")(function* <
    Release,
    E,
    R,
  >(
    distribution: Distribution<Release>,
    verifyArtifact: (
      directory: string,
      release: Release,
      digest: string,
    ) => Effect.Effect<unknown, E, R>,
    damagedFeaturePin?: string,
  ) {
    const installedDir = path.join(root, "installed");
    const locksDir = path.join(root, "locks");
    yield* ensureDirectory(installedDir);
    yield* ensureDirectory(locksDir);

    const pin = distribution.pointer.lockSha256;
    const lockPath = path.join(locksDir, pin + ".json");
    const repair = kind === "feature" && damagedFeaturePin === pin;
    if (repair) {
      const lock = yield* readPluginFile(lockPath, MAX_METADATA_BYTES);
      const digest = yield* Digest.Digest;
      if (
        (yield* digest.digestHex(Digest.sha256, lock)) !== pin ||
        Buffer.compare(lock, distribution.lockBytes) !== 0
      ) {
        return yield* new ProviderInstallationError({
          problem: "Feature lock changed during repair.",
        });
      }
    }
    for (const artifact of distribution.artifacts) {
      const name =
        kind === "feature"
          ? yield* featureInventoryName(
              installedDir,
              artifact.digest,
              pin,
              damagedFeaturePin !== undefined && !repair,
            )
          : artifact.digest;
      const destination = path.join(installedDir, name);
      const exists = yield* fs.exists(destination);
      if (
        exists &&
        (yield* verifyArtifact(destination, artifact.release, artifact.digest).pipe(
          Effect.isSuccess,
        ))
      )
        continue;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const stage = yield* fs.makeTempDirectoryScoped({
            directory: installedDir,
            prefix: ".install-",
          });
          yield* fs.writeFile(path.join(stage, "inventory.json"), artifact.inventoryBytes, {
            mode: 0o444,
          });
          yield* writeArtifactFiles(path.join(stage, "files"), artifact.files, artifact.modes);
          yield* verifyArtifact(stage, artifact.release, artifact.digest);
          if (exists) {
            const quarantine = yield* fs.makeTempDirectory({
              directory: installedDir,
              prefix: ".damaged-",
            });
            yield* fs.rename(destination, path.join(quarantine, artifact.digest));
          }
          yield* fs.rename(stage, destination);
        }),
      );
    }

    if (repair) return;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const stage = yield* fs.makeTempDirectoryScoped({
          directory: locksDir,
          prefix: ".lock-",
        });
        const lockFile = path.join(stage, "lock.json");
        yield* fs.writeFile(lockFile, distribution.lockBytes, { mode: 0o600 });
        yield* fs.rename(lockFile, lockPath);
      }),
    );
  });

  return { activate, deactivate, discard, exclusive, stageDistribution };
});
