import {
  canonicalizeJson,
  type ProviderInstallPointer,
  type ProviderPluginManagementInput,
  type ProviderPluginManagementResult,
} from "@t3tools/contracts";
import {
  ProviderInstallationError,
  encodeProviderActivation,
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
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { makePluginArtifactStore } from "./pluginArtifactStore.ts";
import { validateProviderOwnership } from "./providerOwnership.ts";
import { fetchRemoteRelease } from "./remoteProviderRelease.ts";

const encodeSelection = Schema.encodeEffect(Schema.fromJsonString(ProviderPluginSelection));

type Verified = Effect.Success<ReturnType<typeof verifyProviderInstallation>>;

const describe = (verified: Verified, canRollback: boolean) => ({
  canRollback,
  lockSha256: verified.local?.pointer.lockSha256,
  plugins: verified.installation.selection.plugins,
  unavailable: verified.installation.unavailable,
  remotes: verified.remotes.map(({ source, release }) => ({ source, pluginId: release.pluginId })),
});
type Status = ReturnType<typeof describe>;

const toClientPlugins = (status: Status | undefined) =>
  (status?.plugins ?? []).map(({ enabled, release }) => {
    const { pluginId, releaseId, title, description } = release;
    const remote = status?.remotes.find((entry) => entry.pluginId === pluginId);
    const unavailable = status?.unavailable.find((entry) => entry.pluginId === pluginId);
    return {
      pluginId,
      releaseId,
      enabled,
      ...(title !== undefined ? { title } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(remote ? { origin: new URL(remote.source).origin } : {}),
      ...(unavailable ? { unavailable: unavailable.reason } : {}),
    };
  });

// `C:\store` parses as a URL, so only an explicit `scheme://` selects a publisher.
const isUrl = (source: string) => /^[a-z][a-z\d+.-]*:\/\//i.test(source);

export class ProviderPluginInstaller extends Context.Service<
  ProviderPluginInstaller,
  {
    readonly install: (
      source: string,
      pin?: string,
      options?: { readonly keepRemotes: boolean },
    ) => Effect.Effect<Status, ProviderInstallationError>;
    readonly add: (url: string) => Effect.Effect<Status, ProviderInstallationError>;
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

  const { activate, exclusive, stageDistribution } = yield* makePluginArtifactStore(
    "provider",
    root,
    encodeProviderActivation,
  );

  const inspect = (pointer: unknown) => verifyProviderInstallation(root, pointer);
  const requireComplete = Effect.fn("ProviderPluginInstaller.requireComplete")(function* (
    verified: Pick<Verified, "installation">,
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

  const replaceWith = Effect.fn("ProviderPluginInstaller.replaceWith")(function* (
    pointer: ProviderInstallPointer,
    activation: Effect.Success<ReturnType<typeof readProviderActivation>>,
  ) {
    const verified = yield* inspect(pointer);
    yield* requireComplete(verified);
    if (activation && canonicalizeJson(activation.active) === canonicalizeJson(pointer)) {
      return describe(verified, activation.previous !== undefined);
    }
    yield* activate(pointer, activation?.active);
    return describe(verified, activation !== undefined);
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
          if (enabled) yield* requireComplete(current);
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
        if (enabled) return yield* replaceWith(pointer, activation);
        const disabled = yield* inspect(pointer);
        yield* activate(pointer, current.pointer);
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
        yield* activate(previous.pointer, activation.active);
        return describe(previous, true);
      }),
    );
  }, Effect.provide(context));

  const manage = Effect.fn("ProviderPluginInstaller.manage")(function* (
    input: ProviderPluginManagementInput,
  ) {
    yield* Effect.annotateCurrentSpan({ "provider_plugins.action": input.action });
    const operation =
      input.action === "add" ? add(input.url) : { status, disable, rollback }[input.action]();
    const saved = yield* operation;
    return {
      plugins: toClientPlugins(saved),
      canRollback: saved?.canRollback ?? false,
      overridden: (yield* HostProcess.Environment).T3CODE_PROVIDER_PLUGINS !== undefined,
    };
  });

  return ProviderPluginInstaller.of({ install, add, status, enable, disable, rollback, manage });
});

export const layer = (stateDir: string) => Layer.effect(ProviderPluginInstaller, make(stateDir));
