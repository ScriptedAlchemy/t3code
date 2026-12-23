import {
  canonicalizeJson,
  type LocalProviderInstallPointer,
  type ProviderInstallPointer,
  type ProviderPluginManagementInput,
  type ProviderPluginManagementResult,
} from "@t3tools/contracts";
import {
  ProviderInstallationError,
  encodeProviderActivation,
  providerInstallationRoot,
  readProviderActivation,
  readPluginLock,
  readProviderDistribution,
  verifyProviderArtifact,
  verifyProviderInstallation,
} from "@t3tools/plugin-api/installation";
import type { ProviderSelectionSource } from "@t3tools/plugin-api/provider-sources";
import {
  ProviderPluginSelection,
  validateProviderReleaseCompatibility,
} from "@t3tools/plugin-api/release";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import {
  type ExpectedRelease,
  isPluginUrl as isUrl,
  localDistribution,
  requireExpectedRelease,
} from "./pluginDistribution.ts";
import { makePluginArtifactStore } from "./pluginArtifactStore.ts";
import {
  type AccountRequest,
  allowProviderAccounts,
  changeProviderSelection,
  pendingAccountRequests,
} from "./providerAccounts.ts";
import { validateProviderOwnership } from "./providerOwnership.ts";
import { fetchRemoteRelease } from "./remoteProviderRelease.ts";

const encodeSelection = Schema.encodeEffect(Schema.fromJsonString(ProviderPluginSelection));

type Verified = Effect.Success<ReturnType<typeof verifyProviderInstallation>>;

const sourceOf = (verified: Verified): ProviderSelectionSource => ({
  pointer: verified.pointer,
  plugins: verified.requestedSelection.plugins,
});

const describe = (verified: Verified, canRollback: boolean) => ({
  canRollback,
  lockSha256: verified.local?.pointer.lockSha256,
  plugins: verified.installation.selection.plugins,
  unavailable: verified.installation.unavailable,
  remotes: verified.remotes.map(({ source, release }) => ({ source, pluginId: release.pluginId })),
});
type Status = ReturnType<typeof describe>;

const toClientPlugins = (status: Status | undefined, requests: ReadonlyArray<AccountRequest>) =>
  (status?.plugins ?? []).map(({ enabled, release }) => {
    const { pluginId, releaseId, title, description } = release;
    const remote = status?.remotes.find((entry) => entry.pluginId === pluginId);
    const unavailable = status?.unavailable.find((entry) => entry.pluginId === pluginId);
    const request = requests.find((entry) => entry.pluginId === pluginId);
    return {
      pluginId,
      releaseId,
      enabled,
      ...(title !== undefined ? { title } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(remote ? { origin: new URL(remote.source).origin } : {}),
      ...(unavailable ? { unavailable: unavailable.reason } : {}),
      ...(request
        ? {
            accountRequest: {
              source: request.source.key,
              origin: request.source.origin,
              accounts: request.accounts,
              ...(request.source.publisher === undefined
                ? {}
                : { publisher: request.source.publisher }),
              ...(request.source.registry === undefined
                ? {}
                : { registry: request.source.registry }),
              ...(request.source.url === undefined ? {} : { url: request.source.url }),
            },
          }
        : {}),
    };
  });

export class ProviderPluginInstaller extends Context.Service<
  ProviderPluginInstaller,
  {
    readonly install: (
      source: string,
      pin?: string,
      options?: { readonly keepRemotes: boolean },
    ) => Effect.Effect<Status, ProviderInstallationError>;
    readonly add: (url: string) => Effect.Effect<Status, ProviderInstallationError>;
    /** Adds or updates one packed provider as a local copy, so its publisher cannot change it. */
    readonly addPinned: (
      source: string,
      pin: string,
      expected?: ExpectedRelease,
    ) => Effect.Effect<Status, ProviderInstallationError>;
    /** Undefined once the last provider is gone. Rollback cannot restore the plugin. */
    readonly uninstall: (
      pluginId: string,
    ) => Effect.Effect<Status | undefined, ProviderInstallationError>;
    readonly status: () => Effect.Effect<Status | undefined, ProviderInstallationError>;
    readonly enable: (pluginId: string) => Effect.Effect<Status, ProviderInstallationError>;
    readonly disable: (pluginId?: string) => Effect.Effect<Status, ProviderInstallationError>;
    readonly rollback: () => Effect.Effect<Status, ProviderInstallationError>;
    readonly manage: (
      input: ProviderPluginManagementInput,
    ) => Effect.Effect<ProviderPluginManagementResult, ProviderInstallationError>;
  }
>()("t3/plugins/ProviderPluginInstaller") {}

const make = Effect.fn("ProviderPluginInstaller.make")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const platform = yield* HostProcess.Platform;
  const root = yield* providerInstallationRoot(stateDir);
  const context = Context.make(FileSystem.FileSystem, fs).pipe(
    Context.add(Path.Path, path),
    Context.add(Digest.Digest, digest),
    Context.add(HostProcess.Platform, platform),
  );

  const { activate, deactivate, exclusive, stageDistribution } = yield* makePluginArtifactStore(
    "provider",
    root,
    encodeProviderActivation,
  );

  const inspect = (pointer: unknown) => verifyProviderInstallation(root, pointer);
  const requireComplete = Effect.fn("ProviderPluginInstaller.requireComplete")(function* (
    verified: Pick<Verified, "installation">,
    /** Checks one plugin, so another that this T3 Code cannot run does not block the change. */
    pluginId?: string,
  ) {
    const checked = (id: string) => pluginId === undefined || id === pluginId;
    const unavailable = verified.installation.unavailable.find((entry) => checked(entry.pluginId));
    if (unavailable) {
      return yield* new ProviderInstallationError({ problem: unavailable.reason });
    }
    yield* validateProviderOwnership(stateDir, verified.installation.selection);
    yield* Effect.try({
      try: () => {
        for (const { enabled, release } of verified.installation.selection.plugins) {
          if (enabled && checked(release.pluginId)) {
            validateProviderReleaseCompatibility(release, providerHostCompatibility);
          }
        }
      },
      catch: (cause) =>
        new ProviderInstallationError({
          problem: "Provider release requires a different host API or Effect version.",
          cause,
        }),
    });
  });

  const select = Effect.fn("ProviderPluginInstaller.select")(function* (
    activation: Effect.Success<ReturnType<typeof readProviderActivation>>,
    next: Verified | undefined,
    save: Effect.Effect<
      void,
      ProviderInstallationError | PlatformError.PlatformError,
      FileSystem.FileSystem | Path.Path
    >,
    options: {
      readonly pluginId?: string | undefined;
      readonly expected?: ExpectedRelease | undefined;
    } = {},
  ) {
    const current =
      activation && (yield* inspect(activation.active).pipe(Effect.orElseSucceed(() => undefined)));
    yield* changeProviderSelection({
      ...options,
      stateDir,
      current: current && sourceOf(current),
      next: next && sourceOf(next),
      save,
    });
  });

  const replaceWith = Effect.fn("ProviderPluginInstaller.replaceWith")(function* (
    pointer: ProviderInstallPointer,
    activation: Effect.Success<ReturnType<typeof readProviderActivation>>,
    pluginId?: string,
    expected?: ExpectedRelease,
  ) {
    const verified = yield* inspect(pointer);
    yield* requireComplete(verified, pluginId);
    const unchanged =
      activation && canonicalizeJson(activation.active) === canonicalizeJson(pointer);
    // An unchanged selection still lets the command line allow a plugin that waits.
    yield* select(
      activation,
      verified,
      unchanged ? Effect.void : activate(pointer, activation?.active),
      { pluginId, expected },
    );
    return describe(verified, unchanged ? activation.previous !== undefined : !!activation);
  });

  const installRemote = Effect.fn("ProviderPluginInstaller.installRemote")(function* (url: string) {
    const { source, release } = yield* fetchRemoteRelease(url);
    return yield* exclusive(
      "install",
      Effect.gen(function* () {
        const activation = yield* readProviderActivation(root, { recoverMalformed: true });
        return yield* replaceWith(
          { format: 2, remotes: [{ source, enabled: true, release }] },
          activation,
        );
      }),
    );
  });

  const install = Effect.fn("ProviderPluginInstaller.install")(function* (
    source: string,
    pin?: string,
    options?: { readonly keepRemotes: boolean },
  ) {
    if (isUrl(source)) {
      if (options?.keepRemotes) {
        return yield* new ProviderInstallationError({
          problem: "Use add to keep other providers when installing a publisher URL.",
        });
      }
      if (pin !== undefined) {
        return yield* new ProviderInstallationError({
          problem: "A lock SHA-256 pin applies only to a local distribution.",
        });
      }
      return yield* installRemote(source);
    }
    const distribution = yield* readProviderDistribution(path.resolve(source), pin);
    return yield* exclusive(
      "install",
      Effect.gen(function* () {
        yield* requireComplete(distribution);
        const activation = yield* readProviderActivation(root, {
          recoverMalformed: !options?.keepRemotes,
        });
        const remotes =
          options?.keepRemotes && activation ? (yield* inspect(activation.active)).remotes : [];
        yield* stageDistribution(distribution, verifyProviderArtifact);
        return yield* replaceWith(
          remotes.length > 0
            ? { format: 2, local: distribution.pointer, remotes }
            : distribution.pointer,
          activation,
        );
      }),
    );
  }, Effect.provide(context));

  const add = Effect.fn("ProviderPluginInstaller.add")(function* (url: string) {
    if (!isUrl(url)) {
      return yield* new ProviderInstallationError({
        problem: "Add takes a publisher URL. Use install for a local distribution.",
      });
    }
    const { source, release } = yield* fetchRemoteRelease(url);
    const remote = { source, enabled: true, release };
    const { pluginId } = remote.release;
    return yield* exclusive(
      "add",
      Effect.gen(function* () {
        const activation = yield* readProviderActivation(root);
        const current = activation && (yield* inspect(activation.active));
        if (
          current?.local?.requestedSelection.plugins.some((p) => p.release.pluginId === pluginId)
        ) {
          return yield* new ProviderInstallationError({
            problem: `Plugin '${pluginId}' comes from a local distribution. Use install to replace the selection.`,
          });
        }
        const remotes = current?.remotes ?? [];
        const index = remotes.findIndex(({ release }) => release.pluginId === pluginId);
        return yield* replaceWith(
          {
            format: 2,
            ...(current?.local ? { local: current.local.pointer } : {}),
            remotes:
              index < 0
                ? [...remotes, remote]
                : remotes.map((entry, at) => (at === index ? remote : entry)),
          },
          activation,
        );
      }),
    );
  }, Effect.provide(context));

  /** Rebuilds the local part of a selection. The lock pins each plugin on its own, so entries move between locks. */
  const composeLocal = Effect.fn("ProviderPluginInstaller.composeLocal")(function* (
    current: Verified["local"],
    pluginId: string,
    added?: Effect.Success<ReturnType<typeof readProviderDistribution>>,
  ) {
    const others = <A>(items: ReadonlyArray<A>, id: (item: A) => string) =>
      items.filter((item) => id(item) !== pluginId);
    const plugins = [
      ...others(current?.requestedSelection.plugins ?? [], ({ release }) => release.pluginId),
      ...(added?.requestedSelection.plugins ?? []),
    ];
    if (plugins.length === 0) return undefined;
    const lockBytes = new TextEncoder().encode(
      canonicalizeJson({
        format: 1,
        plugins: [
          ...others(
            current ? readPluginLock(current.lockBytes).plugins : [],
            (entry) => entry.pluginId,
          ),
          ...(added ? readPluginLock(added.lockBytes).plugins : []),
        ],
      }),
    );
    const pointer: LocalProviderInstallPointer = {
      format: 1,
      lockSha256: yield* digest.digestHex(Digest.sha256, lockBytes),
      environment: { T3CODE_PROVIDER_PLUGINS: yield* encodeSelection({ format: 1, plugins }) },
    };
    return { pointer, lockBytes, artifacts: added?.artifacts ?? [] };
  });

  const selectionPointer = (
    local: LocalProviderInstallPointer | undefined,
    remotes: Verified["remotes"],
  ): ProviderInstallPointer | undefined =>
    remotes.length > 0 ? { format: 2, ...(local ? { local } : {}), remotes } : local;

  const addPinned = Effect.fn("ProviderPluginInstaller.addPinned")(
    function* (source: string, pin: string, expected?: ExpectedRelease) {
      const distribution = yield* readProviderDistribution(
        yield* localDistribution(source, pin),
        pin,
      );
      const [added, ...rest] = distribution.requestedSelection.plugins;
      if (!added?.enabled || rest.length > 0) {
        return yield* new ProviderInstallationError({
          problem: "Expected one enabled provider release.",
        });
      }
      const { pluginId } = added.release;
      yield* requireExpectedRelease(added.release, expected);
      return yield* exclusive(
        "add to",
        Effect.gen(function* () {
          yield* requireComplete(distribution, pluginId);
          const activation = yield* readProviderActivation(root);
          const current = activation && (yield* inspect(activation.active));
          const local = yield* composeLocal(current?.local, pluginId, distribution);
          const remotes = (current?.remotes ?? []).filter(
            ({ release }) => release.pluginId !== pluginId,
          );
          const pointer = selectionPointer(local?.pointer, remotes);
          if (!local || !pointer) return yield* Effect.die("A selection has the added plugin.");
          yield* stageDistribution(local, verifyProviderArtifact);
          return yield* replaceWith(pointer, activation, pluginId, expected);
        }),
      );
    },
    Effect.scoped,
    Effect.provide(context),
  );

  const uninstall = Effect.fn("ProviderPluginInstaller.uninstall")(function* (pluginId: string) {
    return yield* exclusive(
      "uninstall from",
      Effect.gen(function* () {
        const activation = yield* readProviderActivation(root);
        const current = activation && (yield* inspect(activation.active));
        if (
          !current?.requestedSelection.plugins.some(({ release }) => release.pluginId === pluginId)
        ) {
          return yield* new ProviderInstallationError({
            problem: `Provider plugin '${pluginId}' is not installed.`,
          });
        }
        const removed = new Set<string>();
        const kept = new Set<string>();
        const without = Effect.fnUntraced(function* (selection: Verified) {
          for (const entry of selection.local
            ? readPluginLock(selection.local.lockBytes).plugins
            : []) {
            (entry.pluginId === pluginId ? removed : kept).add(entry.inventorySha256);
          }
          const local = yield* composeLocal(selection.local, pluginId);
          // Only the lock is new. The other plugins keep their files, even damaged ones.
          if (local) yield* stageDistribution(local, verifyProviderArtifact);
          return selectionPointer(
            local?.pointer,
            selection.remotes.filter(({ release }) => release.pluginId !== pluginId),
          );
        });
        // Rollback must not bring the plugin back, so it leaves the previous selection too.
        const previous =
          activation?.previous === undefined
            ? undefined
            : yield* inspect(activation.previous).pipe(
                Effect.flatMap(without),
                Effect.orElseSucceed(() => undefined),
              );
        const active = yield* without(current);
        const restorable =
          active && previous && canonicalizeJson(previous) !== canonicalizeJson(active)
            ? previous
            : undefined;
        const remaining = active && (yield* inspect(active));
        yield* select(activation, remaining, active ? activate(active, restorable) : deactivate);
        for (const inventorySha256 of removed) {
          if (kept.has(inventorySha256)) continue;
          // The selection no longer names these files, so a failed delete only leaves them behind.
          yield* fs
            .remove(path.join(root, "installed", inventorySha256), { recursive: true, force: true })
            .pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Could not delete uninstalled provider files", { cause }),
              ),
            );
        }
        return remaining && describe(remaining, restorable !== undefined);
      }),
    );
  }, Effect.provide(context));

  const status = Effect.fn("ProviderPluginInstaller.status")(function* () {
    const activation = yield* readProviderActivation(root);
    return (
      activation && describe(yield* inspect(activation.active), activation.previous !== undefined)
    );
  }, Effect.provide(context));

  const setEnabled = Effect.fn("ProviderPluginInstaller.setEnabled")(function* (
    pluginId: string | undefined,
    enabled: boolean,
  ) {
    const operation = enabled ? "enable" : "disable";
    return yield* exclusive(
      operation,
      Effect.gen(function* () {
        const activation = yield* readProviderActivation(root);
        if (!activation)
          return yield* new ProviderInstallationError({
            problem: `No provider installation to ${operation}.`,
          });
        const current = yield* inspect(activation.active);
        const matches = (plugin: { readonly release: { readonly pluginId: string } }) =>
          pluginId === undefined || plugin.release.pluginId === pluginId;
        const selected = current.requestedSelection.plugins.filter(matches);
        if (pluginId !== undefined && selected.length === 0)
          return yield* new ProviderInstallationError({
            problem: `Unknown provider plugin '${pluginId}'.`,
          });
        if (selected.every((plugin) => plugin.enabled === enabled)) {
          if (enabled) yield* requireComplete(current, pluginId);
          return describe(current, activation.previous !== undefined);
        }
        let local = current.local?.pointer;
        const selection = current.local?.requestedSelection;
        if (local && selection?.plugins.some(matches)) {
          local = {
            ...local,
            environment: {
              T3CODE_PROVIDER_PLUGINS: yield* encodeSelection({
                ...selection,
                plugins: selection.plugins.map((plugin) =>
                  matches(plugin) ? { ...plugin, enabled } : plugin,
                ),
              }),
            },
          };
        }
        const pointer: ProviderInstallPointer =
          current.pointer.format === 1 && local
            ? local
            : {
                format: 2,
                ...(local ? { local } : {}),
                remotes: current.remotes.map((remote) =>
                  matches(remote) ? { ...remote, enabled } : remote,
                ),
              };
        if (enabled) return yield* replaceWith(pointer, activation, pluginId);
        const disabled = yield* inspect(pointer);
        yield* select(activation, disabled, activate(pointer, current.pointer));
        return describe(disabled, true);
      }),
    );
  }, Effect.provide(context));

  const enable = (pluginId: string) => setEnabled(pluginId, true);
  const disable = (pluginId?: string) => setEnabled(pluginId, false);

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
        yield* select(activation, previous, activate(previous.pointer, activation.active));
        return describe(previous, true);
      }),
    );
  }, Effect.provide(context));

  const savedSelection = Effect.gen(function* () {
    const activation = yield* readProviderActivation(root);
    return activation && sourceOf(yield* inspect(activation.active));
  });
  const accountRequests = savedSelection.pipe(
    Effect.flatMap((selection) =>
      selection ? pendingAccountRequests(stateDir, selection) : Effect.succeed([]),
    ),
    Effect.provide(context),
  );
  const allowAccounts = Effect.fn("ProviderPluginInstaller.allowAccounts")(function* (input: {
    readonly pluginId: string;
    readonly source: string;
  }) {
    yield* exclusive(
      "allow accounts for",
      Effect.gen(function* () {
        const selection = yield* savedSelection;
        if (selection) yield* allowProviderAccounts(stateDir, selection, input);
      }),
    );
    return yield* status();
  }, Effect.provide(context));

  const manage = Effect.fn("ProviderPluginInstaller.manage")(function* (
    input: ProviderPluginManagementInput,
  ) {
    yield* Effect.annotateCurrentSpan({ "provider_plugins.action": input.action });
    const operation =
      input.action === "add"
        ? add(input.url)
        : input.action === "allowAccounts"
          ? allowAccounts(input)
          : { status, disable, rollback }[input.action]();
    const saved = yield* operation;
    return {
      plugins: toClientPlugins(saved, yield* accountRequests),
      canRollback: saved?.canRollback ?? false,
      overridden: (yield* HostProcess.Environment).T3CODE_PROVIDER_PLUGINS !== undefined,
    };
  });

  return ProviderPluginInstaller.of({
    install,
    add,
    addPinned,
    uninstall,
    status,
    enable,
    disable,
    rollback,
    manage,
  });
});

export const layer = (stateDir: string) => Layer.effect(ProviderPluginInstaller, make(stateDir));
