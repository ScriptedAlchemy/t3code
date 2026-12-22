import {
  FEATURE_COMPANION_MANIFEST,
  FeatureSha256,
  acquireCompanionArtifact,
  readPinnedCompanionVariant,
  validateCompanionHostCompatibility,
  NodeApiVersion,
  verifyCompanionArtifact,
} from "@t3tools/plugin-api/feature-installation";
import {
  FeatureInstallPointer,
  type FeatureCompanionManagementInput,
  type FeatureCompanionManagementResult,
  canonicalizeJson,
  type LocalFeatureInstallPointer,
} from "@t3tools/contracts";
import {
  ProviderInstallationError,
  MAX_METADATA_BYTES,
  readPluginFile,
  requireDirectory,
  encodeFeatureActivation,
  featureInstallationRoot,
  type FeatureCompanionUse,
  featureInventoryName,
  readFeatureActivation,
  readFeatureCompanionPins,
  readFeatureDistribution,
  verifyFeatureArtifact,
  verifyFeatureCompanion,
  verifyFeatureInstallation,
  writeFeatureCompanionPins,
} from "@t3tools/plugin-api/installation";
import {
  type FeatureDependencyUnavailableReason,
  type PlannedFeatureService,
  planFeatureDependencies,
} from "@t3tools/plugin-api/feature-dependency-plan";
import {
  InstalledFeatureSelection,
  projectServerFeatures,
} from "@t3tools/plugin-api/feature-release";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { makePluginArtifactStore } from "./pluginArtifactStore.ts";
import { readRemoteCompanionFile } from "./remoteFeatureCompanion.ts";

const isFeatureSha256 = Schema.is(FeatureSha256);

const encodeSelection = Schema.encodeEffect(Schema.fromJsonString(InstalledFeatureSelection));
const isFeatureInstallPointer = Schema.is(FeatureInstallPointer);
const CompanionCatalog = Schema.Array(
  Schema.Struct({
    title: Schema.NonEmptyString.check(Schema.isTrimmed(), Schema.isMaxLength(120)),
    manifestSha256: FeatureSha256,
    source: Schema.String.check(
      Schema.isTrimmed(),
      Schema.isMaxLength(2048),
      Schema.makeFilter((source) => {
        const url = URL.parse(source);
        return (
          url?.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
        );
      }),
    ),
  }),
).check(
  Schema.isMaxLength(128),
  Schema.makeFilter(
    (rows) => new Set(rows.map(({ manifestSha256 }) => manifestSha256)).size === rows.length,
  ),
);
const decodeCatalog = Schema.decodeUnknownEffect(Schema.fromJsonString(CompanionCatalog), {
  onExcessProperty: "error",
});

type Verified = ReturnType<typeof checkDependencies>;
type Activation = Effect.Success<ReturnType<typeof readFeatureActivation>>;

function dependencyFailures(
  selection: InstalledFeatureSelection,
  entries: ReadonlyArray<LocalFeatureInstallPointer>,
) {
  const { plugins } = projectServerFeatures(selection);
  const enabled = plugins.flatMap(({ enabled, release }) => (enabled ? [release] : []));
  const plan = planFeatureDependencies(enabled, new Set(enabled.map(({ pluginId }) => pluginId)));
  return plan.plugins.flatMap(({ pluginId, unavailable, services }) => {
    if (!unavailable) return [];
    const index = selection.plugins.findIndex(({ release }) => release.pluginId === pluginId);
    const lockSha256 = entries[index]!.lockSha256;
    return [{ pluginId, reason: unavailable, lockSha256, services }];
  });
}

function checkDependencies(verified: Effect.Success<ReturnType<typeof verifyFeatureInstallation>>) {
  return {
    ...verified,
    dependencyFailures: dependencyFailures(verified.installation.selection, verified.entries),
  };
}

const describe = (verified: Verified, canRollback: boolean) => ({
  canRollback,
  lockSha256: verified.entries.length === 1 ? verified.entries[0]!.lockSha256 : undefined,
  selectedEditor: verified.installation.selection.selectedEditor,
  plugins: Arr.zipWith(
    verified.installation.selection.plugins,
    verified.entries,
    (plugin, entry) => ({
      ...plugin,
      enabled:
        plugin.enabled &&
        !verified.dependencyFailures.some(({ pluginId }) => pluginId === plugin.release.pluginId),
      lockSha256: entry.lockSha256,
      companion: entry.format === 2,
    }),
  ),
  unavailable: [
    ...verified.installation.unavailable,
    ...verified.dependencyFailures.map(({ pluginId, reason }) => ({ pluginId, reason })),
  ],
});
type CompanionStatus = {
  readonly pluginId: string;
  readonly companionPluginId: string;
} & (
  | { readonly state: "ready"; readonly manifestSha256: string }
  | { readonly state: "missing" | "override" }
  | { readonly state: "partial-override"; readonly environment: ReadonlyArray<string> }
  | { readonly state: "invalid"; readonly reason: string }
);
type Status = ReturnType<typeof describe> & {
  readonly companions: ReadonlyArray<CompanionStatus>;
};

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

function withFeature(
  current: Verified,
  pluginId: string,
  entry: LocalFeatureInstallPointer,
): FeatureInstallPointer {
  const plugins = current.requestedSelection.plugins;
  const index = plugins.findIndex(({ release }) => release.pluginId === pluginId);
  const entries = [...current.entries];
  if (index === -1) {
    entries.push(entry);
  } else if (plugins[index]!.enabled && entries[index]!.lockSha256 === entry.lockSha256) {
    // Repairing the same pin must retain a saved editor hidden by a damaged artifact.
    return current.pointer;
  } else {
    entries[index] = entry;
  }
  return selectionPointer(entries, current.installation.selection.selectedEditor);
}

export class FeaturePluginInstaller extends Context.Service<
  FeaturePluginInstaller,
  {
    readonly stage: (
      source: string,
      pin: string,
    ) => Effect.Effect<string, ProviderInstallationError>;
    readonly install: (
      source: string,
      pin: string,
    ) => Effect.Effect<Status, ProviderInstallationError>;
    readonly enable: (
      source: string,
      pin: string,
    ) => Effect.Effect<Status, ProviderInstallationError>;
    /** Stores a pinned companion for one installed feature without activating the companion. */
    readonly useCompanion: (
      pluginId: string,
      source: string,
      pin: string,
    ) => Effect.Effect<Status, ProviderInstallationError>;
    readonly forgetCompanion: (
      pluginId: string,
    ) => Effect.Effect<Status | undefined, ProviderInstallationError>;
    readonly add: (source: string, pin: string) => Effect.Effect<Status, ProviderInstallationError>;
    readonly status: () => Effect.Effect<Status | undefined, ProviderInstallationError>;
    readonly manageCompanions: (
      input: FeatureCompanionManagementInput,
    ) => Effect.Effect<FeatureCompanionManagementResult, ProviderInstallationError>;
    readonly selectEditor: (
      id: string | undefined,
    ) => Effect.Effect<Status, ProviderInstallationError>;
    readonly disable: (pluginId?: string) => Effect.Effect<Status, ProviderInstallationError>;
    readonly rollback: () => Effect.Effect<Status, ProviderInstallationError>;
  }
>()("t3/plugins/FeaturePluginInstaller") {}

function newDependencyFailure(
  services: ReadonlyArray<PlannedFeatureService>,
  previous: ReadonlyArray<PlannedFeatureService>,
): FeatureDependencyUnavailableReason | undefined {
  for (const { localId, required, matches, provider, cyclic } of services) {
    const before = previous.find((service) => service.localId === localId)!;
    if (matches.length > 1) {
      if (matches.some((id) => !before.matches.includes(id))) return `ambiguous-service:${localId}`;
      continue;
    }
    const [match] = matches;
    if (cyclic && (!before.cyclic || match !== before.matches[0])) return "dependency-cycle";
    if (!required || provider || before.matches.length === 0) continue;
    if (match === undefined) return `missing-service:${localId}`;
    if (before.provider || !before.matches.includes(match))
      return `unavailable-provider:${localId}`;
  }
}

const requireActivatable = Effect.fn("FeaturePluginInstaller.requireActivatable")(function* (
  verified: Verified,
  current?: Verified,
) {
  const unavailable = verified.installation.unavailable[0];
  if (unavailable) {
    return yield* new ProviderInstallationError({ problem: unavailable.reason });
  }
  if (verified.dependencyFailures.length === 0) return;
  const baselines = [current?.dependencyFailures ?? []];
  if (current?.installation.unavailable.length) {
    const requested = dependencyFailures(current.requestedSelection, current.entries);
    const damaged = new Set(current.damagedInventories.values());
    baselines[0] = [
      ...current.dependencyFailures,
      ...requested.filter(({ lockSha256 }) => damaged.has(lockSha256)),
    ];
    baselines.push(requested);
  }
  for (const previous of baselines) {
    for (const { pluginId, lockSha256, reason, services } of verified.dependencyFailures) {
      const existing = previous.find((failure) => failure.lockSha256 === lockSha256);
      const problem = existing ? newDependencyFailure(services, existing.services) : reason;
      if (!problem) continue;
      return yield* new ProviderInstallationError({
        problem: `Feature plugin '${pluginId}' has an unavailable service dependency (${problem}).`,
      });
    }
  }
});

const make = Effect.fn("FeaturePluginInstaller.make")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const root = yield* featureInstallationRoot(stateDir);
  const environment = yield* HostProcess.Environment;
  const overridden = environment.T3CODE_FEATURE_PLUGINS !== undefined;
  const catalog = environment.T3CODE_FEATURE_COMPANION_CATALOG;
  const readCatalog =
    catalog === undefined
      ? Effect.succeed([])
      : decodeCatalog(catalog).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderInstallationError({
                problem: "Cannot read the host's feature companion catalog.",
                cause,
              }),
          ),
        );
  const context = Context.make(FileSystem.FileSystem, fs).pipe(
    Context.add(Path.Path, path),
    Context.add(Digest.Digest, digest),
    Context.add(HostProcess.Platform, platform),
    Context.add(HostProcess.Architecture, architecture),
    Context.add(HostProcess.LinuxLibc, yield* HostProcess.LinuxLibc),
    Context.add(NodeApiVersion, yield* NodeApiVersion),
  );
  const { activate, exclusive, stageDistribution } = yield* makePluginArtifactStore(
    "feature",
    root,
    encodeFeatureActivation,
  );
  const inspect = (pointer: unknown) =>
    verifyFeatureInstallation(root, pointer).pipe(Effect.map(checkDependencies));

  // Only the process that holds the variables can see an override: the CLI reports its own shell.
  const companionStatus = Effect.fn("FeaturePluginInstaller.companionStatus")(function* (
    pluginId: string,
    use: FeatureCompanionUse,
  ) {
    const identity = { pluginId, companionPluginId: use.companionPluginId };
    const set = use.environment.filter((name) => environment[name]);
    if (set.length > 0) {
      return set.length === use.environment.length
        ? { ...identity, state: "override" as const }
        : { ...identity, state: "partial-override" as const, environment: use.environment };
    }
    return yield* readFeatureCompanionPins(root).pipe(
      Effect.flatMap((pins) => verifyFeatureCompanion(root, use, pins.get(pluginId))),
      Effect.match({
        onSuccess: (files) =>
          files
            ? { ...identity, state: "ready" as const, manifestSha256: files.manifestSha256 }
            : { ...identity, state: "missing" as const },
        onFailure: ({ message }) => ({ ...identity, state: "invalid" as const, reason: message }),
      }),
    );
  });
  const report = Effect.fn("FeaturePluginInstaller.report")(function* (
    verified: Verified,
    canRollback: boolean,
  ) {
    const companions: ReadonlyArray<CompanionStatus> = yield* Effect.forEach(
      verified.installation.companionUses,
      ([pluginId, use]) => companionStatus(pluginId, use),
    );
    return { ...describe(verified, canRollback), companions };
  });

  const stageFeature = Effect.fn("FeaturePluginInstaller.stageFeature")(function* <Release, E, R>(
    activation: Activation,
    operation: "enable" | "use" | "stage" | "install" | "add",
    distribution: Parameters<typeof stageDistribution<Release, E, R>>[0],
    verify: (directory: string, release: Release, digest: string) => Effect.Effect<unknown, E, R>,
  ) {
    const pin = distribution.pointer.lockSha256;
    const { digest } = distribution.artifacts[0]!;
    const active = activation?.active;
    const current =
      activation &&
      (yield* inspect(active).pipe(
        Effect.catch((error) => {
          if (operation === "install") return Effect.undefined;
          if (!isFeatureInstallPointer(active)) return Effect.fail(error);
          const entries =
            active.format === 2 && active.entries !== undefined ? active.entries : [active];
          return entries.some((entry) => entry.lockSha256 === pin)
            ? Effect.undefined
            : Effect.fail(error);
        }),
      ));
    if (
      (operation === "install" || operation === "add") &&
      current?.entries.some(
        (entry, index) =>
          entry.lockSha256 === pin && current.installation.selection.plugins[index]!.enabled,
      )
    ) {
      return current;
    }
    const owner = current?.damagedInventories.get(digest);
    if (owner === pin || (activation && !current && operation !== "install")) {
      if (operation === "stage") {
        return yield* new ProviderInstallationError({
          problem: "Enable the active feature to repair its installed files.",
        });
      }
      const candidate = yield* fs.makeTempDirectoryScoped({ directory: root, prefix: ".repair-" });
      const store = yield* makePluginArtifactStore("feature", candidate, encodeFeatureActivation);
      yield* store.stageDistribution(distribution, verify);
      const repaired = yield* verifyFeatureInstallation(root, active, {
        root: candidate,
        lockSha256: pin,
      });
      yield* requireActivatable(checkDependencies(repaired), current);
    }
    yield* stageDistribution(distribution, verify, owner);
    return current;
  });

  const acquireCompanion = Effect.fn("FeaturePluginInstaller.acquireCompanion")(function* (
    source: string,
    pin: string,
    operation: "enable" | "use" | "stage",
    activation: Activation,
  ) {
    const readVariant = Effect.fnUntraced(function* (bytes: Uint8Array) {
      const variant = yield* readPinnedCompanionVariant(bytes, pin);
      if (operation === "enable") yield* validateCompanionHostCompatibility(variant);
      return variant;
    });
    if (!isFeatureSha256(pin)) {
      return yield* new ProviderInstallationError({ problem: "Expected a trusted SHA-256 pin." });
    }
    const remote = yield* Effect.try({
      try: () => {
        if (!/^[a-z][a-z0-9+.-]*:/i.test(source) || /^[a-z]:[\\/]/i.test(source)) {
          return undefined;
        }
        const url = new URL(source);
        if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
          throw new Error("Invalid companion source URL.");
        }
        if (url.pathname.endsWith("/" + FEATURE_COMPANION_MANIFEST)) {
          return new URL("./", url);
        }
        if (!url.pathname.endsWith("/")) url.pathname += "/";
        return url;
      },
      catch: () =>
        new ProviderInstallationError({
          problem:
            "Use a local directory or an HTTPS companion URL without credentials, query or fragment.",
        }),
    });
    const locks = path.join(root, "locks");
    const installed = path.join(root, "installed");
    const cached = yield* Effect.gen(function* () {
      yield* requireDirectory(locks);
      const lockBytes = yield* readPluginFile(path.join(locks, pin + ".json"), MAX_METADATA_BYTES);
      const variant = yield* readVariant(lockBytes);
      yield* requireDirectory(installed);
      const name = yield* featureInventoryName(installed, variant.inventorySha256, pin);
      yield* verifyCompanionArtifact(path.join(installed, name), variant);
      return variant;
    }).pipe(Effect.option);
    if (Option.isSome(cached)) return { variant: cached.value, current: undefined };

    const local = path.resolve(source);
    if (remote === undefined) yield* requireDirectory(local);
    const lockBytes = yield* remote === undefined
      ? readPluginFile(path.join(local, FEATURE_COMPANION_MANIFEST), MAX_METADATA_BYTES)
      : readRemoteCompanionFile(new URL(FEATURE_COMPANION_MANIFEST, remote), MAX_METADATA_BYTES);
    const variant = yield* readVariant(lockBytes);
    const digest = variant.inventorySha256;
    const artifact = yield* remote === undefined
      ? Effect.gen(function* () {
          const store = path.join(local, "plugin-artifacts");
          yield* requireDirectory(store);
          const variants = path.join(store, "installed");
          yield* requireDirectory(variants);
          return yield* verifyCompanionArtifact(
            path.join(variants, digest),
            variant,
            "distribution",
          );
        })
      : acquireCompanionArtifact(variant, (file, limit, exactSize) =>
          readRemoteCompanionFile(
            new URL("plugin-artifacts/installed/" + digest + "/" + file, remote),
            limit,
            exactSize,
          ),
        );
    const current = yield* stageFeature(
      activation,
      operation,
      {
        pointer: { lockSha256: pin },
        lockBytes,
        artifacts: [{ ...artifact, release: variant, digest }],
      },
      (directory, variant) => verifyCompanionArtifact(directory, variant),
    );
    return { variant, current };
  });

  const stage = Effect.fn("FeaturePluginInstaller.stage")(function* (source: string, pin: string) {
    const { variant } = yield* exclusive(
      "stage",
      Effect.flatMap(readFeatureActivation(root), (activation) =>
        acquireCompanion(source, pin, "stage", activation),
      ),
    );
    return `Staged ${variant.release.pluginId} ${variant.release.releaseId} (${variant.inventorySha256}). Feature activation unchanged.`;
  }, Effect.provide(context));

  const installSelection = Effect.fn("FeaturePluginInstaller.installSelection")(function* (
    pointer: FeatureInstallPointer,
    activation: Activation,
    current?: Verified,
  ) {
    const unchanged =
      activation !== undefined && canonicalizeJson(activation.active) === canonicalizeJson(pointer);
    const previous = unchanged ? activation.previous : activation?.active;
    const installed =
      unchanged && current?.installation.unavailable.length === 0
        ? current
        : yield* inspect(pointer);
    yield* requireActivatable(installed, current);
    if (!unchanged) {
      const selected = selectionPointer(
        installed.entries,
        installed.installation.selection.selectedEditor,
      );
      yield* activate(selected, previous);
    }
    return yield* report(installed, previous !== undefined);
  });

  const enable = Effect.fn("FeaturePluginInstaller.enable")(function* (
    source: string,
    pin: string,
  ) {
    return yield* exclusive(
      "enable",
      Effect.gen(function* () {
        const activation = yield* readFeatureActivation(root);
        const { variant, current: before } = yield* acquireCompanion(
          source,
          pin,
          "enable",
          activation,
        );
        const current = before ?? (activation && (yield* inspect(activation.active)));
        const entry = { format: 2 as const, lockSha256: pin, enabled: true };
        const pointer = current ? withFeature(current, variant.release.pluginId, entry) : entry;
        return yield* installSelection(pointer, activation, current);
      }),
    );
  }, Effect.provide(context));

  const install = Effect.fn("FeaturePluginInstaller.install")(function* (
    source: string,
    pin: string,
  ) {
    const distribution = yield* readFeatureDistribution(path.resolve(source), pin);
    return yield* exclusive(
      "install",
      Effect.gen(function* () {
        const activation = yield* readFeatureActivation(root, { recoverMalformed: true });
        yield* stageFeature(activation, "install", distribution, verifyFeatureArtifact);
        return yield* installSelection(distribution.pointer, activation);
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
        const before = yield* stageFeature(activation, "add", distribution, verifyFeatureArtifact);
        const current = before ?? (activation && (yield* inspect(activation.active)));
        const pointer = current
          ? withFeature(current, pluginId, distribution.pointer)
          : distribution.pointer;
        return yield* installSelection(pointer, activation, current);
      }),
    );
  }, Effect.provide(context));

  const requireCompanionUse = Effect.fn("FeaturePluginInstaller.requireCompanionUse")(function* (
    pluginId: string,
    verified: Verified | undefined,
  ) {
    const use = verified?.installation.companionUses.get(pluginId);
    if (use) return use;
    return yield* new ProviderInstallationError({
      problem: `No enabled feature plugin '${pluginId}' uses a companion.`,
    });
  });

  const useCompanion = Effect.fn("FeaturePluginInstaller.useCompanion")(function* (
    pluginId: string,
    source: string,
    pin: string,
  ) {
    return yield* exclusive(
      "set up a companion for",
      Effect.gen(function* () {
        const activation = yield* readFeatureActivation(root);
        // The same companion can also be an enabled feature whose damage makes the selection unreadable.
        const before = activation && (yield* Effect.option(inspect(activation.active)));
        if (!before || Option.isSome(before)) yield* requireCompanionUse(pluginId, before?.value);
        const { variant } = yield* acquireCompanion(source, pin, "use", activation);
        const current = activation && (yield* inspect(activation.active));
        const { companionPluginId } = yield* requireCompanionUse(pluginId, current);
        if (variant.release.pluginId !== companionPluginId) {
          return yield* new ProviderInstallationError({
            problem: `The feature requires the '${companionPluginId}' companion.`,
          });
        }
        // Unreadable digests are unusable, so setting one up again replaces them.
        const pins = yield* readFeatureCompanionPins(root).pipe(
          Effect.orElseSucceed(() => new Map<string, string>()),
        );
        yield* writeFeatureCompanionPins(root, new Map(pins).set(pluginId, pin));
        return yield* report(current!, activation!.previous !== undefined);
      }),
    );
  }, Effect.provide(context));

  const forgetCompanion = Effect.fn("FeaturePluginInstaller.forgetCompanion")(function* (
    pluginId: string,
  ) {
    return yield* exclusive(
      "forget a companion for",
      Effect.gen(function* () {
        const pins = new Map(yield* readFeatureCompanionPins(root));
        if (!pins.delete(pluginId)) {
          return yield* new ProviderInstallationError({
            problem: `No companion is saved for '${pluginId}'.`,
          });
        }
        yield* writeFeatureCompanionPins(root, pins);
        return yield* status();
      }),
    );
  }, Effect.provide(context));

  const status = Effect.fn("FeaturePluginInstaller.status")(function* () {
    const activation = yield* readFeatureActivation(root);
    return (
      activation &&
      (yield* report(yield* inspect(activation.active), activation.previous !== undefined))
    );
  }, Effect.provide(context));

  const disable = Effect.fn("FeaturePluginInstaller.disable")(function* (target: {
    readonly pluginId?: string;
    readonly companionOnly?: true;
  }) {
    const { pluginId, companionOnly } = target;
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
          !plugins.some(
            ({ release }, index) =>
              release.pluginId === pluginId &&
              (!companionOnly || current.entries[index]?.format === 2),
          )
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
          if (entry.format === 2) return Effect.succeed({ ...entry, enabled: false });
          return encodeSelection({ format: 1, plugins: [{ ...plugin, enabled: false }] }).pipe(
            Effect.map((selection) => ({
              ...entry,
              environment: { T3CODE_FEATURE_PLUGINS: selection },
            })),
          );
        });
        if (entries.every((entry, index) => entry === current.entries[index])) {
          return yield* report(current, activation.previous !== undefined);
        }
        const editor = current.pointer.format === 2 ? current.pointer.selectedEditor : undefined;
        const owner = editor?.slice(0, editor.lastIndexOf("/"));
        const disabled = yield* inspect(
          selectionPointer(entries, pluginId && pluginId !== owner ? editor : undefined),
        );
        yield* activate(disabled.pointer, current.pointer);
        return yield* report(disabled, true);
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
          return yield* report(current, activation.previous !== undefined);
        }
        const updated = yield* inspect(selectionPointer(current.entries, id));
        if (updated.installation.selection.selectedEditor !== id) {
          return yield* new ProviderInstallationError({
            problem: "Choose an editor from an enabled, available feature.",
          });
        }
        yield* activate(updated.pointer, current.pointer);
        return yield* report(updated, true);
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
        const current =
          previous.dependencyFailures.length > 0 ? yield* inspect(activation.active) : undefined;
        yield* requireActivatable(previous, current);
        yield* activate(previous.pointer, activation.active);
        return yield* report(previous, true);
      }),
    );
  }, Effect.provide(context));

  const manageCompanions = Effect.fn("FeaturePluginInstaller.manageCompanions")(function* (
    input: FeatureCompanionManagementInput,
  ) {
    if (overridden && input.action !== "status") {
      return yield* new ProviderInstallationError({
        problem: "The host overrides the installed feature selection.",
      });
    }
    const catalog = yield* readCatalog;
    let saved: Status | undefined;
    switch (input.action) {
      case "enable": {
        const release = catalog.find(
          ({ manifestSha256 }) => manifestSha256 === input.manifestSha256,
        );
        if (!release) {
          return yield* new ProviderInstallationError({
            problem: "This feature companion release is not approved on the host.",
          });
        }
        saved = yield* enable(release.source, release.manifestSha256);
        break;
      }
      case "disable":
        saved = yield* disable({ pluginId: input.pluginId, companionOnly: true });
        break;
      case "rollback":
        saved = yield* rollback();
        break;
      case "status":
        saved = yield* status();
        break;
    }
    return {
      releases: catalog.map(({ title, manifestSha256 }) => ({ title, manifestSha256 })),
      companions: (saved?.plugins ?? []).flatMap(({ enabled, release, lockSha256, companion }) =>
        companion
          ? [
              {
                pluginId: release.pluginId,
                releaseId: release.releaseId,
                manifestSha256: lockSha256,
                enabled,
                ...(saved?.unavailable.some(({ pluginId }) => pluginId === release.pluginId) && {
                  unavailable: true as const,
                }),
              },
            ]
          : [],
      ),
      dependents: (saved?.companions ?? []).map(({ pluginId, companionPluginId, state }) => ({
        pluginId,
        companionPluginId,
        state,
      })),
      canRollback: saved?.canRollback ?? false,
      overridden,
    };
  });

  return FeaturePluginInstaller.of({
    stage,
    install,
    add,
    enable,
    useCompanion,
    forgetCompanion,
    status,
    disable: Effect.fn("FeaturePluginInstaller.disableSelection")((pluginId) =>
      disable(pluginId === undefined ? {} : { pluginId }),
    ),
    selectEditor,
    rollback,
    manageCompanions,
  });
});

export const layer = (stateDir: string) => Layer.effect(FeaturePluginInstaller, make(stateDir));
