import { canonicalizeJson } from "@t3tools/contracts/canonicalDigest";
import type { VaultInstallPointer } from "@t3tools/contracts/desktopBootstrap";
import {
  ProviderInstallationError,
  encodeVaultActivation,
  readPluginLock,
  readVaultActivation,
  readVaultDistribution,
  vaultInstallationRoot,
  verifyVaultArtifact,
  verifyVaultInstallation,
} from "@t3tools/plugin-api/installation";
import {
  SecretProviderOwnership,
  type SecretProviderPluginSelection,
  planSecretProviderOwnership,
} from "@t3tools/plugin-api/secret-provider-release";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { SECRET_PROVIDER_OWNERS_FILE } from "../secrets/SecretProviderCatalog.ts";
import { BUILT_IN_SECRET_PROVIDER_DRIVER_LIST } from "../secrets/secretProviderDefinitions.ts";
import { makePluginArtifactStore } from "./pluginArtifactStore.ts";
import { localDistribution } from "./pluginDistribution.ts";

type Verified = Effect.Success<ReturnType<typeof verifyVaultInstallation>>;
type Activation = Effect.Success<ReturnType<typeof readVaultActivation>>;

const decodeOwners = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Array(SecretProviderOwnership)),
);

const describe = (verified: Verified, canRollback: boolean) => ({
  lockSha256: verified.pointer.lockSha256,
  plugins: verified.requestedSelection.plugins,
  unavailable: verified.installation.unavailable,
  canRollback,
});
type Status = ReturnType<typeof describe>;

/** The lock entry of each vault that cannot run. It pins the exact release and files. */
const unavailablePins = ({ lockBytes, installation }: Verified) =>
  new Map(
    readPluginLock(lockBytes)
      .plugins.filter((entry) =>
        installation.unavailable.some(({ pluginId }) => pluginId === entry.pluginId),
      )
      .map((entry) => [entry.pluginId, canonicalizeJson(entry)]),
  );

export class VaultPluginInstaller extends Context.Service<
  VaultPluginInstaller,
  {
    /** Adds or updates one packed vault, and enables it. The other vaults stay as they are. */
    readonly install: (
      source: string,
      pin: string,
    ) => Effect.Effect<Status, ProviderInstallationError>;
    readonly status: () => Effect.Effect<Status | undefined, ProviderInstallationError>;
    readonly setEnabled: (
      pluginId: string,
      enabled: boolean,
    ) => Effect.Effect<Status, ProviderInstallationError>;
    readonly rollback: () => Effect.Effect<Status, ProviderInstallationError>;
  }
>()("t3/plugins/VaultPluginInstaller") {}

const make = Effect.fn("VaultPluginInstaller.make")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const root = yield* vaultInstallationRoot(stateDir);
  const context = Context.make(FileSystem.FileSystem, fs).pipe(
    Context.add(Path.Path, path),
    Context.add(Digest.Digest, digest),
    Context.add(HostProcess.Platform, yield* HostProcess.Platform),
  );
  const { activate, exclusive, stageDistribution } = yield* makePluginArtifactStore(
    "vault",
    root,
    encodeVaultActivation,
  );

  const readCurrent = Effect.fn("VaultPluginInstaller.readCurrent")(
    function* () {
      const activation = yield* readVaultActivation(root);
      return (
        activation && { activation, ...(yield* verifyVaultInstallation(root, activation.active)) }
      );
    },
    Effect.mapError(
      (cause) =>
        new ProviderInstallationError({
          problem: `${cause.problem} To start over, move ${path.join(root, "activation.json")} away and install your vaults again. Saved vault settings and references stay.`,
          cause,
        }),
    ),
  );

  // The server also refuses another owner's vault type, but only at its next start.
  const requireOwnership = Effect.fn("VaultPluginInstaller.requireOwnership")(function* (
    selection: SecretProviderPluginSelection,
  ) {
    const owners = yield* fs.readFileString(path.join(stateDir, SECRET_PROVIDER_OWNERS_FILE)).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed("[]"),
      ),
      Effect.flatMap(decodeOwners),
      Effect.mapError(
        (cause) =>
          new ProviderInstallationError({ problem: "Cannot read the saved vault owners.", cause }),
      ),
    );
    yield* Effect.try({
      try: () =>
        planSecretProviderOwnership(
          selection,
          owners,
          BUILT_IN_SECRET_PROVIDER_DRIVER_LIST.map((driver) => driver.kind),
        ),
      catch: (cause) =>
        new ProviderInstallationError({
          problem: "Another plugin already owns this vault type on this server.",
          cause,
        }),
    });
  });

  /** Checks only what a change affects, so a vault that was already broken does not block it. */
  const requireRunnable = Effect.fn("VaultPluginInstaller.requireRunnable")(function* (
    verified: Verified,
    affects: (pluginId: string) => boolean,
  ) {
    const damaged = verified.installation.unavailable.find((entry) => affects(entry.pluginId));
    if (damaged) {
      return yield* new ProviderInstallationError({
        problem: `Vault plugin '${damaged.pluginId}' can't run: ${damaged.reason}`,
      });
    }
    yield* requireOwnership(verified.requestedSelection);
  });

  const select = Effect.fn("VaultPluginInstaller.select")(function* (
    next: Verified,
    activation: Activation,
  ) {
    if (activation && canonicalizeJson(activation.active) === canonicalizeJson(next.pointer)) {
      return describe(next, activation.previous !== undefined);
    }
    yield* activate(next.pointer, activation?.active);
    return describe(next, activation !== undefined);
  });

  const pointerFor = (
    lockSha256: string,
    plugins: SecretProviderPluginSelection["plugins"],
  ): VaultInstallPointer => ({
    format: 1,
    lockSha256,
    environment: { T3CODE_SECRET_PROVIDER_PLUGINS: canonicalizeJson({ format: 1, plugins }) },
  });

  const install = Effect.fn("VaultPluginInstaller.install")(
    function* (source: string, pin: string) {
      const added = yield* readVaultDistribution(yield* localDistribution(source, pin), pin);
      const [plugin, ...rest] = added.requestedSelection.plugins;
      if (!plugin?.enabled || rest.length > 0) {
        return yield* new ProviderInstallationError({
          problem: "Expected one enabled vault release.",
        });
      }
      const { pluginId } = plugin.release;
      return yield* exclusive(
        "install",
        Effect.gen(function* () {
          const current = yield* readCurrent();
          const plugins = [
            ...(current?.requestedSelection.plugins ?? []).filter(
              ({ release }) => release.pluginId !== pluginId,
            ),
            plugin,
          ];
          yield* requireOwnership({ format: 1, plugins });
          // The lock pins each plugin on its own, so entries move between locks.
          const lockBytes = new TextEncoder().encode(
            canonicalizeJson({
              format: 1,
              plugins: [
                ...(current ? readPluginLock(current.lockBytes).plugins : []).filter(
                  (entry) => entry.pluginId !== pluginId,
                ),
                ...readPluginLock(added.lockBytes).plugins,
              ],
            }),
          );
          const pointer = pointerFor(yield* digest.digestHex(Digest.sha256, lockBytes), plugins);
          yield* stageDistribution(
            { pointer, lockBytes, artifacts: added.artifacts },
            verifyVaultArtifact,
          );
          const next = yield* verifyVaultInstallation(root, pointer);
          yield* requireRunnable(next, (id) => id === pluginId);
          return yield* select(next, current?.activation);
        }),
      );
    },
    Effect.scoped,
    Effect.provide(context),
  );

  const status = Effect.fn("VaultPluginInstaller.status")(function* () {
    const current = yield* readCurrent();
    return current && describe(current, current.activation.previous !== undefined);
  }, Effect.provide(context));

  const setEnabled = Effect.fn("VaultPluginInstaller.setEnabled")(function* (
    pluginId: string,
    enabled: boolean,
  ) {
    return yield* exclusive(
      "change",
      Effect.gen(function* () {
        const current = yield* readCurrent();
        const selected = current?.requestedSelection.plugins ?? [];
        if (!current || !selected.some(({ release }) => release.pluginId === pluginId)) {
          return yield* new ProviderInstallationError({
            problem: `Vault plugin '${pluginId}' is not installed.`,
          });
        }
        const plugins = selected.map((plugin) =>
          plugin.release.pluginId === pluginId ? { ...plugin, enabled } : plugin,
        );
        const next = yield* verifyVaultInstallation(
          root,
          pointerFor(current.pointer.lockSha256, plugins),
        );
        if (enabled) yield* requireRunnable(next, (id) => id === pluginId);
        return yield* select(next, current.activation);
      }),
    );
  }, Effect.provide(context));

  const rollback = Effect.fn("VaultPluginInstaller.rollback")(function* () {
    return yield* exclusive(
      "roll back",
      Effect.gen(function* () {
        const activation = yield* readVaultActivation(root);
        if (activation?.previous === undefined) {
          return yield* new ProviderInstallationError({
            problem: "No previous vault installation to restore.",
          });
        }
        const next = yield* verifyVaultInstallation(root, activation.previous);
        // A selection that cannot be read excuses nothing, but can still be rolled back.
        const current = yield* Effect.option(verifyVaultInstallation(root, activation.active));
        const before = Option.match(current, {
          onNone: () => new Map<string, string>(),
          onSome: unavailablePins,
        });
        const after = unavailablePins(next);
        yield* requireRunnable(next, (id) => after.get(id) !== before.get(id));
        return yield* select(next, activation);
      }),
    );
  }, Effect.provide(context));

  return VaultPluginInstaller.of({ install, status, setEnabled, rollback });
});

export const layer = (stateDir: string) => Layer.effect(VaultPluginInstaller, make(stateDir));
