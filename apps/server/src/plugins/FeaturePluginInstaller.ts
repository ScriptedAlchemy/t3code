import {
  FeatureInstallPointer,
  canonicalizeJson,
  type LocalFeatureInstallPointer,
} from "@t3tools/contracts";
import {
  ProviderInstallationError,
  encodeFeatureActivation,
  featureInstallationRoot,
  readFeatureActivation,
  readFeatureDistribution,
  verifyFeatureArtifact,
  verifyFeatureInstallation,
} from "@t3tools/plugin-api/installation";
import { InstalledFeatureSelection } from "@t3tools/plugin-api/feature-release";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { makePluginArtifactStore } from "./pluginArtifactStore.ts";

const encodeSelection = Schema.encodeEffect(Schema.fromJsonString(InstalledFeatureSelection));
const isFeatureInstallPointer = Schema.is(FeatureInstallPointer);

type Verified = Effect.Success<ReturnType<typeof verifyFeatureInstallation>>;
type Activation = Effect.Success<ReturnType<typeof readFeatureActivation>>;
type Distribution = Effect.Success<ReturnType<typeof readFeatureDistribution>>;

const describe = (verified: Verified, canRollback: boolean) => ({
  canRollback,
  selectedEditor: verified.installation.selection.selectedEditor,
  plugins: Arr.zipWith(
    verified.installation.selection.plugins,
    verified.entries,
    (plugin, entry) => ({
      ...plugin,
      lockSha256: entry.lockSha256,
    }),
  ),
  unavailable: verified.installation.unavailable,
});
type Status = ReturnType<typeof describe>;

function selectionPointer(
  entries: ReadonlyArray<LocalFeatureInstallPointer>,
  selectedEditor?: string,
): FeatureInstallPointer {
  const first = entries[0]!;
  if (entries.length === 1 && selectedEditor === undefined) return first;
  return {
    format: 2,
    entries: [first, ...entries.slice(1)],
    ...(selectedEditor === undefined ? {} : { selectedEditor }),
  };
}

export class FeaturePluginInstaller extends Context.Service<
  FeaturePluginInstaller,
  {
    readonly install: (
      source: string,
      pin: string,
    ) => Effect.Effect<Status, ProviderInstallationError>;
    readonly add: (source: string, pin: string) => Effect.Effect<Status, ProviderInstallationError>;
    readonly status: () => Effect.Effect<Status | undefined, ProviderInstallationError>;
    readonly selectEditor: (
      id: string | undefined,
    ) => Effect.Effect<Status, ProviderInstallationError>;
    readonly disable: (pluginId?: string) => Effect.Effect<Status, ProviderInstallationError>;
    readonly rollback: () => Effect.Effect<Status, ProviderInstallationError>;
  }
>()("t3/plugins/FeaturePluginInstaller") {}

const requireComplete = Effect.fn("FeaturePluginInstaller.requireComplete")(function* (
  verified: Pick<Verified, "installation">,
) {
  const unavailable = verified.installation.unavailable[0];
  if (unavailable) {
    return yield* new ProviderInstallationError({ problem: unavailable.reason });
  }
});

const make = Effect.fn("FeaturePluginInstaller.make")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const root = yield* featureInstallationRoot(stateDir);
  const context = Context.make(FileSystem.FileSystem, fs).pipe(
    Context.add(Path.Path, path),
    Context.add(Digest.Digest, digest),
    Context.add(HostProcess.Platform, platform),
    Context.add(HostProcess.Architecture, architecture),
  );
  const { activate, exclusive, stageDistribution } = yield* makePluginArtifactStore(
    "feature",
    root,
    encodeFeatureActivation,
  );
  const inspect = (pointer: unknown) => verifyFeatureInstallation(root, pointer);

  const installDistribution = Effect.fn("FeaturePluginInstaller.installDistribution")(function* (
    distribution: Distribution,
    pointer: FeatureInstallPointer,
    activation: Activation,
    current?: Verified,
  ) {
    const unchanged =
      activation !== undefined && canonicalizeJson(activation.active) === canonicalizeJson(pointer);
    const previous = unchanged ? activation.previous : activation?.active;
    if (unchanged) {
      const existing =
        current ?? (yield* inspect(pointer).pipe(Effect.orElseSucceed(() => undefined)));
      if (existing?.installation.unavailable.length === 0) {
        return describe(existing, previous !== undefined);
      }
    }
    yield* stageDistribution(distribution, verifyFeatureArtifact);
    const installed = yield* inspect(pointer);
    yield* requireComplete(installed);
    if (!unchanged) yield* activate(installed.pointer, previous);
    return describe(installed, previous !== undefined);
  });

  const install = Effect.fn("FeaturePluginInstaller.install")(function* (
    source: string,
    pin: string,
  ) {
    const distribution = yield* readFeatureDistribution(path.resolve(source), pin);
    return yield* exclusive(
      "install",
      Effect.gen(function* () {
        const activation = yield* readFeatureActivation(root, { recoverMalformed: true });
        return yield* installDistribution(distribution, distribution.pointer, activation);
      }),
    );
  }, Effect.provide(context));

  const add = Effect.fn("FeaturePluginInstaller.add")(function* (source: string, pin: string) {
    const distribution = yield* readFeatureDistribution(path.resolve(source), pin);
    const { pluginId } = distribution.requestedSelection.plugins[0]!.release;
    return yield* exclusive(
      "add to",
      Effect.gen(function* () {
        const activation = yield* readFeatureActivation(root);
        if (!activation) {
          return yield* installDistribution(distribution, distribution.pointer, activation);
        }
        const { active } = activation;
        const current = yield* inspect(active).pipe(
          Effect.catch((error) => {
            if (!isFeatureInstallPointer(active)) return Effect.fail(error);
            const entries = active.format === 1 ? [active] : active.entries;
            if (!entries.some(({ lockSha256 }) => lockSha256 === pin)) return Effect.fail(error);
            // A missing or damaged copy of this lock can prevent inspection of the selection.
            return stageDistribution(distribution, verifyFeatureArtifact).pipe(
              Effect.andThen(inspect(active)),
            );
          }),
        );
        const plugins = current.requestedSelection.plugins;
        const index = plugins.findIndex(({ release }) => release.pluginId === pluginId);
        const entries = [...current.entries];
        if (index === -1) {
          entries.push(distribution.pointer);
        } else if (
          !plugins[index]!.enabled ||
          entries[index]!.lockSha256 !== distribution.pointer.lockSha256
        ) {
          entries[index] = distribution.pointer;
        }
        const pointer = selectionPointer(entries, current.installation.selection.selectedEditor);
        return yield* installDistribution(distribution, pointer, activation, current);
      }),
    );
  }, Effect.provide(context));

  const status = Effect.fn("FeaturePluginInstaller.status")(function* () {
    const activation = yield* readFeatureActivation(root);
    return (
      activation && describe(yield* inspect(activation.active), activation.previous !== undefined)
    );
  }, Effect.provide(context));

  const disable = Effect.fn("FeaturePluginInstaller.disable")(function* (pluginId?: string) {
    return yield* exclusive(
      "disable",
      Effect.gen(function* () {
        const activation = yield* readFeatureActivation(root);
        if (!activation) {
          return yield* new ProviderInstallationError({
            problem: "No feature installation to disable.",
          });
        }
        const current = yield* inspect(activation.active);
        const plugins = current.requestedSelection.plugins;
        if (
          pluginId !== undefined &&
          !plugins.some(({ release }) => release.pluginId === pluginId)
        ) {
          return yield* new ProviderInstallationError({
            problem: `Feature plugin '${pluginId}' is not installed.`,
          });
        }
        const entries = yield* Effect.forEach(current.entries, (entry, index) => {
          const plugin = plugins[index]!;
          if (!plugin.enabled || (pluginId !== undefined && plugin.release.pluginId !== pluginId)) {
            return Effect.succeed(entry);
          }
          return encodeSelection({ format: 1, plugins: [{ ...plugin, enabled: false }] }).pipe(
            Effect.map((selection) => ({
              ...entry,
              environment: { T3CODE_FEATURE_PLUGINS: selection },
            })),
          );
        });
        if (entries.every((entry, index) => entry === current.entries[index])) {
          return describe(current, activation.previous !== undefined);
        }
        const editor = current.installation.selection.selectedEditor;
        const owner = editor?.slice(0, editor.lastIndexOf("/"));
        const disabled = yield* inspect(
          selectionPointer(entries, pluginId && pluginId !== owner ? editor : undefined),
        );
        yield* requireComplete(disabled);
        yield* activate(disabled.pointer, current.pointer);
        return describe(disabled, true);
      }),
    );
  }, Effect.provide(context));

  const selectEditor = Effect.fn("FeaturePluginInstaller.selectEditor")(function* (
    id: string | undefined,
  ) {
    return yield* exclusive(
      "select editor for",
      Effect.gen(function* () {
        const activation = yield* readFeatureActivation(root);
        if (!activation) {
          return yield* new ProviderInstallationError({
            problem: "No installed feature selection.",
          });
        }
        const current = yield* inspect(activation.active);
        const selected = current.pointer.format === 2 ? current.pointer.selectedEditor : undefined;
        if (selected === id && current.installation.selection.selectedEditor === id) {
          return describe(current, activation.previous !== undefined);
        }
        const updated = yield* inspect(selectionPointer(current.entries, id));
        if (updated.installation.selection.selectedEditor !== id) {
          return yield* new ProviderInstallationError({
            problem: "Choose an editor from an enabled, available feature.",
          });
        }
        yield* activate(updated.pointer, current.pointer);
        return describe(updated, true);
      }),
    );
  }, Effect.provide(context));

  const rollback = Effect.fn("FeaturePluginInstaller.rollback")(function* () {
    return yield* exclusive(
      "roll back",
      Effect.gen(function* () {
        const activation = yield* readFeatureActivation(root);
        if (activation?.previous === undefined) {
          return yield* new ProviderInstallationError({
            problem: "No previous feature installation to restore.",
          });
        }
        const previous = yield* inspect(activation.previous);
        yield* requireComplete(previous);
        yield* activate(previous.pointer, activation.active);
        return describe(previous, true);
      }),
    );
  }, Effect.provide(context));

  return FeaturePluginInstaller.of({ install, add, status, disable, selectEditor, rollback });
});

export const layer = (stateDir: string) => Layer.effect(FeaturePluginInstaller, make(stateDir));
