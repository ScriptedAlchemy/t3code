import type { ProviderInstallPointer } from "@t3tools/contracts";
import {
  ProviderInstallationError,
  isProviderInstallationError,
  providerInstallationRoot,
  readProviderActivation,
  readProviderDistribution,
  verifyProviderArtifact,
  verifyProviderInstallation,
} from "@t3tools/plugin-api/installation";
import {
  ProviderPluginSelection,
  validateProviderReleaseCompatibility,
} from "@t3tools/plugin-api/release";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { acquireServiceSelectionLock } from "../cloud/serviceSelectionLock.ts";
import { validateProviderOwnership } from "./providerOwnership.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeSelection = Schema.encodeEffect(Schema.fromJsonString(ProviderPluginSelection));

const describe = (verified: Effect.Success<ReturnType<typeof verifyProviderInstallation>>) => ({
  lockSha256: verified.pointer.lockSha256,
  plugins: verified.installation.selection.plugins,
  unavailable: verified.installation.unavailable,
});
type Status = ReturnType<typeof describe>;

export class ProviderPluginInstaller extends Context.Service<
  ProviderPluginInstaller,
  {
    readonly install: (
      source: string,
      pin: string,
    ) => Effect.Effect<Status, ProviderInstallationError>;
    readonly status: () => Effect.Effect<Status | undefined, ProviderInstallationError>;
    readonly disable: () => Effect.Effect<Status, ProviderInstallationError>;
    readonly rollback: () => Effect.Effect<Status, ProviderInstallationError>;
  }
>()("t3/plugins/ProviderPluginInstaller") {}

const make = Effect.fn("ProviderPluginInstaller.make")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const platform = yield* HostProcess.Platform;
  const root = yield* providerInstallationRoot(stateDir);
  const activationPath = path.join(root, "activation.json");
  const context = Context.make(FileSystem.FileSystem, fs).pipe(
    Context.add(Path.Path, path),
    Context.add(Digest.Digest, digest),
    Context.add(HostProcess.Platform, platform),
  );

  const ensureDirectory = Effect.fn("ProviderPluginInstaller.ensureDirectory")(function* (
    directory: string,
  ) {
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    if ((yield* fs.lstat(directory)).type !== "Directory") {
      return yield* new ProviderInstallationError({
        problem: "Invalid provider installation directory.",
      });
    }
  });

  const exclusive = <A, E, R>(operation: string, body: Effect.Effect<A, E, R>) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* ensureDirectory(root);
        yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => acquireServiceSelectionLock(activationPath),
            catch: (cause) =>
              new ProviderInstallationError({ problem: "Cannot lock provider activation.", cause }),
          }),
          (release) =>
            Effect.sync(release).pipe(Effect.catchDefect((cause) => Effect.logWarning(cause))),
        );
        return yield* body;
      }),
    ).pipe(
      Effect.mapError((cause) =>
        isProviderInstallationError(cause)
          ? cause
          : new ProviderInstallationError({
              problem: `Cannot ${operation} provider installation.`,
              cause,
            }),
      ),
    );

  const activate = Effect.fn("ProviderPluginInstaller.activate")(function* (
    active: ProviderInstallPointer,
    previous: unknown,
  ) {
    const contents = yield* encodeJson({
      format: 1,
      active,
      ...(previous === undefined ? {} : { previous }),
    });
    yield* writeFileStringAtomically({ filePath: activationPath, contents, mode: 0o600 });
  });

  const inspect = (pointer: unknown) => verifyProviderInstallation(root, pointer);
  const requireComplete = Effect.fn("ProviderPluginInstaller.requireComplete")(function* (
    verified: Effect.Success<ReturnType<typeof verifyProviderInstallation>>,
  ) {
    const unavailable = verified.installation.unavailable[0];
    if (unavailable) {
      return yield* new ProviderInstallationError({ problem: unavailable.reason });
    }
    yield* validateProviderOwnership(stateDir, verified.installation.selection);
    yield* Effect.try({
      try: () => {
        for (const { enabled, release } of verified.installation.selection.plugins) {
          if (enabled) validateProviderReleaseCompatibility(release, providerHostCompatibility);
        }
      },
      catch: (cause) =>
        new ProviderInstallationError({
          problem: "Provider release requires a different host API or Effect version.",
          cause,
        }),
    });
  });

  const install = Effect.fn("ProviderPluginInstaller.install")(function* (
    source: string,
    pin: string,
  ) {
    const distribution = yield* readProviderDistribution(path.resolve(source), pin);
    return yield* exclusive(
      "install",
      Effect.gen(function* () {
        yield* requireComplete(distribution);
        const activation = yield* readProviderActivation(root, { recoverMalformed: true });
        const installedDir = path.join(root, "installed");
        const locksDir = path.join(root, "locks");
        yield* ensureDirectory(installedDir);
        yield* ensureDirectory(locksDir);

        for (const artifact of distribution.artifacts) {
          const destination = path.join(installedDir, artifact.digest);
          const exists = yield* fs.exists(destination);
          if (
            exists &&
            (yield* verifyProviderArtifact(destination, artifact.release, artifact.digest).pipe(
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
              for (const [relative, bytes] of artifact.files) {
                const file = path.join(stage, "files", relative);
                yield* fs.makeDirectory(path.dirname(file), { recursive: true });
                yield* fs.writeFile(file, bytes, { mode: 0o444 });
              }
              yield* verifyProviderArtifact(stage, artifact.release, artifact.digest);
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

        const lockPath = path.join(locksDir, `${distribution.pointer.lockSha256}.json`);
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

        const current = activation?.active;
        const pointer = distribution.pointer;
        const verified = yield* inspect(pointer);
        yield* requireComplete(verified);
        if (
          current === undefined ||
          (yield* encodeJson(current)) !== (yield* encodeJson(pointer))
        ) {
          yield* activate(pointer, current);
        }
        return describe(verified);
      }),
    );
  }, Effect.provide(context));

  const status = Effect.fn("ProviderPluginInstaller.status")(function* () {
    const activation = yield* readProviderActivation(root);
    return activation && describe(yield* inspect(activation.active));
  }, Effect.provide(context));

  const disable = Effect.fn("ProviderPluginInstaller.disable")(function* () {
    return yield* exclusive(
      "disable",
      Effect.gen(function* () {
        const activation = yield* readProviderActivation(root);
        if (!activation)
          return yield* new ProviderInstallationError({
            problem: "No provider installation to disable.",
          });
        const current = yield* inspect(activation.active);
        const selection = current.installation.selection;
        if (!current.requestedSelection.plugins.some(({ enabled }) => enabled))
          return describe(current);
        const pointer: ProviderInstallPointer = {
          ...current.pointer,
          environment: {
            T3CODE_PROVIDER_PLUGINS: yield* encodeSelection({
              ...selection,
              plugins: selection.plugins.map((plugin) => ({ ...plugin, enabled: false })),
            }),
          },
        };
        const disabled = yield* inspect(pointer);
        yield* activate(pointer, current.pointer);
        return describe(disabled);
      }),
    );
  }, Effect.provide(context));

  const rollback = Effect.fn("ProviderPluginInstaller.rollback")(function* () {
    return yield* exclusive(
      "roll back",
      Effect.gen(function* () {
        const activation = yield* readProviderActivation(root);
        if (activation?.previous === undefined) {
          return yield* new ProviderInstallationError({
            problem: "No previous provider installation to restore.",
          });
        }
        const previous = yield* inspect(activation.previous);
        yield* requireComplete(previous);
        yield* activate(previous.pointer, activation.active);
        return describe(previous);
      }),
    );
  }, Effect.provide(context));

  return ProviderPluginInstaller.of({ install, status, disable, rollback });
});

export const layer = (stateDir: string) => Layer.effect(ProviderPluginInstaller, make(stateDir));
