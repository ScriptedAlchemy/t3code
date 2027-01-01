import {
  CompanionLibc,
  FEATURE_COMPANION_MANIFEST,
  FeatureSha256,
  acquireCompanionArtifact,
  readPinnedCompanionVariant,
  validateCompanionHostCompatibility,
  NodeApiVersion,
  verifyCompanionArtifact,
} from "@t3tools/plugin-api/feature-installation";
import { canonicalizeJson } from "@t3tools/contracts/canonicalDigest";
import {
  FeatureInstallPointer,
  type LocalFeatureInstallPointer,
} from "@t3tools/contracts/desktopBootstrap";
import type { PluginChangeInput } from "@t3tools/contracts/pluginCatalog";
import type {
  FeatureCompanionManagementInput,
  FeatureCompanionManagementResult,
} from "@t3tools/contracts/server";
import {
  ProviderInstallationError,
  MAX_METADATA_BYTES,
  PSTACK_PLUGIN_ID,
  isPstackOptOutPending,
  readFeatureLaunchPin,
  readPluginFile,
  readPstackOptOut,
  readPstackSetting,
  requireDirectory,
  savePstackOptOut,
  disableFeatureDefault,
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
  withFeaturesEnabled,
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
import { validateRemoteProviderUrl } from "@t3tools/plugin-api/release";
import {
  findInstallRecord,
  isCertainRecord,
  readSavedRegistries,
  releaseSource,
} from "@t3tools/plugin-api/provider-sources";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { updateSettingsFile } from "../cli/theme.ts";
import * as IntelligencePlugins from "./IntelligencePlugins.ts";
import { NATIVE_INPUT_ACCESS_FILE, nativeInputOf } from "./NativeInput.ts";
import { forgetPluginPermissions, PluginSettingsLock } from "./pluginPermissions.ts";
import { changedPlugins, mayChooseIntelligence, replacesSource } from "./codeSearchChoice.ts";
import { readCompanionCatalog } from "./companionCatalog.ts";
import {
  type ExpectedRelease,
  localDistribution,
  requireExpectedRelease,
} from "./pluginDistribution.ts";
import { makePluginArtifactStore } from "./pluginArtifactStore.ts";
import { openRemoteCompanion } from "./remoteFeatureCompanion.ts";

/** Starting a plugin again belongs to the running host, not to its saved selection. */
export type FeatureSelectionInput = Exclude<
  FeatureCompanionManagementInput,
  { readonly action: "retry" }
>;

const isFeatureSha256 = Schema.is(FeatureSha256);

const encodeSelection = Schema.encodeEffect(Schema.fromJsonString(InstalledFeatureSelection));
const isFeatureInstallPointer = Schema.is(FeatureInstallPointer);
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

const pluginIds = (selection: Verified | undefined) =>
  new Set(selection?.requestedSelection.plugins.map(({ release }) => release.pluginId));

/** The plugins of these selections whose release declares native input. */
const nativeInputIds = (...selections: ReadonlyArray<Verified | undefined>) =>
  new Set(
    selections.flatMap((selection) =>
      (selection?.requestedSelection.plugins ?? []).flatMap(({ release }) =>
        nativeInputOf(release) === undefined ? [] : [release.pluginId],
      ),
    ),
  );

function nativeInputState(selection: Verified | undefined, pluginId: string) {
  const plugin = selection?.requestedSelection.plugins.find(
    ({ release }) => release.pluginId === pluginId,
  );
  if (!selection || !plugin) return "absent";
  if (!plugin.enabled) return "disabled";
  return describe(selection, false).unavailable.some((entry) => entry.pluginId === pluginId)
    ? "unavailable"
    : "ready";
}

interface ComposerChoices {
  readonly selectedEditor?: string | undefined;
  readonly selectedReplacement?: string | undefined;
}

/** The chosen editor and footer, also while their plugin is off and the built-in ones are used. */
const savedComposer = ({ pointer }: Pick<Verified, "pointer">): ComposerChoices =>
  pointer.format === 2
    ? { selectedEditor: pointer.selectedEditor, selectedReplacement: pointer.selectedReplacement }
    : {};

const describe = (verified: Verified, canRollback: boolean) => ({
  canRollback,
  lockSha256: verified.entries.length === 1 ? verified.entries[0]!.lockSha256 : undefined,
  selectedEditor: verified.installation.selection.selectedEditor,
  selectedReplacement: verified.installation.selection.selectedReplacement,
  savedComposer: savedComposer(verified),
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
export type CompanionStatus = {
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

/** Why a feature cannot use its companion, in words for users. */
export function companionProblem(companion: CompanionStatus): string | undefined {
  const { pluginId, companionPluginId } = companion;
  const command = `"t3 plugins feature companion ${pluginId} <path-or-url> --manifest-sha256 <digest>"`;
  switch (companion.state) {
    case "missing":
      return `This plugin needs a companion, a separate set of files, that is not set up. Run ${command} or enable '${companionPluginId}'.`;
    case "invalid":
      return `This plugin's companion files cannot be used. ${companion.reason} To repair it, run ${command}.`;
    case "partial-override":
      return `Only some of the variables this plugin needs are set on this machine: ${companion.environment.join(", ")}. Set all of them or none.`;
    default:
      return undefined;
  }
}

function selectionPointer(
  entries: ReadonlyArray<LocalFeatureInstallPointer>,
  { selectedEditor, selectedReplacement }: ComposerChoices,
): FeatureInstallPointer {
  const first = entries[0]!;
  if (entries.length === 1 && selectedEditor === undefined && selectedReplacement === undefined)
    return first;
  return {
    format: 2,
    entries: [first, ...entries.slice(1)],
    ...(selectedEditor === undefined ? {} : { selectedEditor }),
    ...(selectedReplacement === undefined ? {} : { selectedReplacement }),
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
    // Repairing the same pin must retain a composer choice hidden by a damaged artifact.
    return current.pointer;
  } else {
    entries[index] = entry;
  }
  return selectionPointer(entries, savedComposer(current));
}

export class FeaturePluginInstaller extends Context.Service<
  FeaturePluginInstaller,
  {
    /** An environment variable replaces the saved selection, so every change is refused. */
    readonly overridden: boolean;
    readonly launchPin: Effect.Effect<FeatureInstallPointer | "none", ProviderInstallationError>;
    /**
     * Persist retired preferences before a settings save can erase them. The launch pin
     * honors a pending opt-out even when the selection lock is busy.
     */
    readonly prepareFeatureLaunch: Effect.Effect<void, ProviderInstallationError>;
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
      expected?: ExpectedRelease,
    ) => Effect.Effect<Status, ProviderInstallationError>;
    readonly add: (
      source: string,
      pin: string,
      expected?: ExpectedRelease,
    ) => Effect.Effect<Status, ProviderInstallationError>;
    /** Turns an installed plugin back on from its saved files. */
    readonly enableInstalled: (
      pluginId: string,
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
    /** Checking companions hashes large files. Skip it when only the selection matters. */
    readonly status: (
      selection?: "active" | "previous",
      options?: { readonly checkCompanions?: false },
    ) => Effect.Effect<Status | undefined, ProviderInstallationError>;
    /** `revokeNativeInput` replaces deleting the saved access when a rollback drops a native input plugin. */
    readonly manageCompanions: (
      input: FeatureSelectionInput,
      revokeNativeInput?: Effect.Effect<void, ProviderInstallationError>,
    ) => Effect.Effect<FeatureCompanionManagementResult, ProviderInstallationError>;
    readonly selectIntelligence: (
      input: Extract<
        PluginChangeInput,
        { action: "setIntelligencePlugin" | "resetInvalidIntelligence" }
      >,
    ) => Effect.Effect<void, ProviderInstallationError>;
    readonly selectEditor: (
      id: string | undefined,
    ) => Effect.Effect<Status, ProviderInstallationError>;
    readonly selectFooter: (
      id: string | undefined,
    ) => Effect.Effect<Status, ProviderInstallationError>;
    readonly disable: (pluginId?: string) => Effect.Effect<Status, ProviderInstallationError>;
    /** Undefined once the last feature is gone. */
    readonly uninstall: (
      pluginId: string,
    ) => Effect.Effect<Status | undefined, ProviderInstallationError>;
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

const pluginPin = (verified: Verified, pluginId: string) =>
  verified.entries[
    verified.requestedSelection.plugins.findIndex(({ release }) => release.pluginId === pluginId)
  ]?.lockSha256;

const requireActivatable = Effect.fn("FeaturePluginInstaller.requireActivatable")(function* (
  verified: Verified,
  current?: Verified,
  /** The plugin being changed. Others that already could not run do not block it. */
  changed?: string,
) {
  const unavailable = verified.installation.unavailable.find(
    ({ pluginId }) =>
      changed === undefined ||
      pluginId === changed ||
      !current?.installation.unavailable.some((entry) => entry.pluginId === pluginId) ||
      pluginPin(current, pluginId) !== pluginPin(verified, pluginId),
  );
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
        problem: `Feature plugin '${pluginId}' can't use another plugin it depends on (${problem}).`,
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
  const context = Context.make(FileSystem.FileSystem, fs).pipe(
    Context.add(Path.Path, path),
    Context.add(Digest.Digest, digest),
    Context.add(HostProcess.Platform, platform),
    Context.add(HostProcess.Architecture, architecture),
    Context.add(CompanionLibc, yield* CompanionLibc),
    Context.add(NodeApiVersion, yield* NodeApiVersion),
  );
  const { activate, deactivate, discard, exclusive, stageDistribution } =
    yield* makePluginArtifactStore("feature", root, encodeFeatureActivation);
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

  const forgetNativeInputAccess = Effect.gen(function* () {
    const file = path.join(stateDir, NATIVE_INPUT_ACCESS_FILE);
    yield* fs.remove(file, { force: true });
    yield* fs.remove(file + ".pending", { force: true });
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderInstallationError({
          problem: "Could not remove saved Computer Use access. Your plugins are unchanged.",
          cause,
        }),
    ),
  );
  /**
   * Plugins whose new files come from someone else. The permission was for the old code's source,
   * so these arrive like any other plugin. The same source publishing new files is an update.
   */
  const replacedBySource = Effect.fn("FeaturePluginInstaller.replacedBySource")(function* (
    current: Verified | undefined,
    next: Verified | undefined,
    changesSource: boolean | undefined,
    isRollback: boolean,
  ) {
    const releases = (selection: Verified | undefined) =>
      (selection?.requestedSelection.plugins ?? []).map(({ release }, index) => ({
        kind: "feature" as const,
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        artifact: selection!.entries[index]!.lockSha256,
      }));
    const before = new Map(releases(current).map((release) => [release.pluginId, release]));
    const updated = releases(next).flatMap((release) => {
      const old = before.get(release.pluginId);
      return old && old.artifact !== release.artifact ? [{ old, release }] : [];
    });
    if (updated.length === 0 || changesSource === false) return new Set<string>();
    if (changesSource) return new Set(updated.map(({ release }) => release.pluginId));
    // Unreadable records cannot vouch for an update.
    const records = yield* readSavedRegistries(stateDir).pipe(
      Effect.map(({ installs }) => installs),
      Effect.orElseSucceed(() => undefined),
    );
    return new Set(
      updated.flatMap(({ old, release }) => {
        const { pluginId } = release;
        if (!records) return [pluginId];
        const from = findInstallRecord(records, old);
        const to = findInstallRecord(records, release);
        if (!isRollback && !from && !to) return [];
        if (
          !from?.publisher ||
          !to ||
          from.publisher !== to.publisher ||
          !isCertainRecord(from) ||
          !isCertainRecord(to)
        ) {
          return [pluginId];
        }
        return replacesSource(releaseSource(from), releaseSource(to)) ? [pluginId] : [];
      }),
    );
  });
  // Read both selections before changing either. A missing approval disables a companion.
  const forgetPermissions = Effect.fn("FeaturePluginInstaller.forgetPermissions")(function* (
    pluginIds: ReadonlySet<string>,
    /** The changing plugins that declare native input, in either selection. */
    nativeInput: ReadonlySet<string>,
    revokeNativeInput: Effect.Effect<void, ProviderInstallationError> = forgetNativeInputAccess,
  ) {
    const pins = yield* readFeatureCompanionPins(root);
    const kept = new Map([...pins].filter(([pluginId]) => !pluginIds.has(pluginId)));
    yield* IntelligencePlugins.forget(root, pluginIds);
    if (kept.size < pins.size) yield* writeFeatureCompanionPins(root, kept);
    yield* (yield* PluginSettingsLock)(forgetPluginPermissions(settingsPath, pluginIds)).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderInstallationError({
            problem: "Could not remove plugin permissions. Your plugins are unchanged.",
            cause,
          }),
      ),
    );
    if ([...pluginIds].some((pluginId) => nativeInput.has(pluginId))) yield* revokeNativeInput;
  });
  // Permissions go first. A crash or failed write may leave a plugin without them, never the
  // reverse. An arriving plugin loses them too: after an uninstall it runs until the restart, and
  // what the user allows it then must not reach a reinstall.
  const select = Effect.fn("FeaturePluginInstaller.select")(function* (
    next: Verified | undefined,
    pointer: FeatureInstallPointer | undefined,
    previous: unknown,
    current: Verified | undefined,
    {
      revokeNativeInput = forgetNativeInputAccess,
      changesSource,
      isRollback = false,
    }: {
      readonly revokeNativeInput?: Effect.Effect<void, ProviderInstallationError> | undefined;
      readonly changesSource?: boolean | undefined;
      readonly isRollback?: boolean;
    } = {},
  ) {
    // Others keep theirs, also outside this selection, such as a packaged default. When the old
    // selection cannot be read, all of the new one counts as arriving, and what left unseen keeps
    // its permissions until it arrives again.
    const changed = changedPlugins(
      pluginIds(current),
      pluginIds(next),
      yield* replacedBySource(current, next, changesSource, isRollback),
    );
    const nativeInput = nativeInputIds(current, next);
    if (changed.size > 0) yield* forgetPermissions(changed, nativeInput, revokeNativeInput);
    const restricted = [...nativeInput].some((pluginId) => {
      if (changed.has(pluginId)) return false;
      const before = nativeInputState(current, pluginId);
      const after = nativeInputState(next, pluginId);
      // The old host runs until the restart and may have saved access again since the disable.
      return (
        before === "disabled" ||
        after === "disabled" ||
        (before === "ready" && after === "unavailable")
      );
    });
    if (restricted) yield* revokeNativeInput;
    yield* pointer ? activate(pointer, previous) : deactivate;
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
    active?: {
      readonly operation: "enable" | "use";
      readonly activation: Activation;
      readonly expected?: ExpectedRelease | undefined;
    },
  ) {
    const readVariant = Effect.fnUntraced(function* (bytes: Uint8Array) {
      const variant = yield* readPinnedCompanionVariant(bytes, pin);
      if (active?.operation === "enable") {
        yield* requireExpectedRelease(variant.release, active.expected);
        yield* validateCompanionHostCompatibility(variant);
      }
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
        validateRemoteProviderUrl(source);
        if (url.search) throw new Error("Invalid companion source URL.");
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
    const readRemote = remote && (yield* openRemoteCompanion(remote));
    const lockBytes = yield* readRemote === undefined
      ? readPluginFile(path.join(local, FEATURE_COMPANION_MANIFEST), MAX_METADATA_BYTES)
      : readRemote(FEATURE_COMPANION_MANIFEST, MAX_METADATA_BYTES);
    const variant = yield* readVariant(lockBytes);
    const digest = variant.inventorySha256;
    const artifact = yield* readRemote === undefined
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
          readRemote("plugin-artifacts/installed/" + digest + "/" + file, limit, exactSize),
        );
    const current = yield* stageFeature(
      active ? active.activation : yield* readFeatureActivation(root),
      active?.operation ?? "stage",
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
    const { variant } = yield* exclusive("stage", acquireCompanion(source, pin));
    return `Staged ${variant.release.pluginId} ${variant.release.releaseId} (${variant.inventorySha256}). Feature activation unchanged.`;
  }, Effect.provide(context));

  const withEnabled = Effect.fn("FeaturePluginInstaller.withEnabled")(function* (
    current: Verified,
    enabled: boolean,
    pluginId?: string,
  ) {
    const entries = yield* withFeaturesEnabled(
      current,
      enabled,
      (id) => pluginId === undefined || id === pluginId,
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderInstallationError({ problem: "Cannot encode feature selection.", cause }),
      ),
    );
    return entries.every((entry, index) => entry === current.entries[index])
      ? current
      : yield* inspect(selectionPointer(entries, savedComposer(current)));
  });

  // Nightlies through .531 still honored `pstackEnabled`, and an update can skip every later one.
  // docs/operations/fork-differences.md says when this one-time migration can go.
  const settingsPath = path.join(stateDir, "settings.json");
  const readSetting = readPstackSetting(stateDir);
  const readOptOut = readPstackOptOut(root);
  /** Call after the selection is saved. A setting that cannot be cleared must not count again. */
  const finishOptOut = Effect.fn("FeaturePluginInstaller.finishOptOut")(function* (
    previous?: unknown,
  ) {
    const hasSetting = (yield* readSetting) !== undefined;
    // Desktop reads the selection without this lock. Keep the applied marker until the
    // retired key is gone, even if cleanup is interrupted or fails again.
    if (previous !== undefined || hasSetting) {
      yield* savePstackOptOut(
        root,
        previous === undefined ? { applied: true } : { applied: true, previous },
      );
    }
    if (hasSetting) {
      const cleanup = yield* (yield* PluginSettingsLock)(
        updateSettingsFile(settingsPath, ({ pstackEnabled: _retired, ...settings }) => settings),
      ).pipe(Effect.result);
      if (Result.isFailure(cleanup)) {
        return yield* Effect.logWarning("Could not remove the retired pstack setting.", {
          cause: cleanup.failure,
        });
      }
    }
    if (previous === undefined) yield* savePstackOptOut(root);
  });
  /** Call under the lock, before anything uses or rewrites the previous selection. */
  const settlePreviousOptOut = Effect.gen(function* () {
    const optOut = yield* readOptOut;
    if (!optOut?.applied) return;
    const activation = yield* readFeatureActivation(root);
    const { previous } = optOut;
    if (
      previous === undefined ||
      !isFeatureInstallPointer(activation?.active) ||
      canonicalizeJson(activation.previous ?? null) !== canonicalizeJson(previous)
    )
      return yield* finishOptOut();
    const disabled = yield* inspect(previous).pipe(
      Effect.flatMap((saved) => withEnabled(saved, false, PSTACK_PLUGIN_ID)),
      Effect.option,
    );
    if (Option.isNone(disabled)) return yield* finishOptOut(previous);
    yield* activate(activation.active, disabled.value.pointer);
    yield* finishOptOut();
  });

  const migratePstackOptOut = Effect.gen(function* () {
    if (overridden) return undefined;
    const setting = yield* readSetting;
    if (setting !== undefined && setting !== false) {
      yield* finishOptOut().pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not remove the retired pstack setting.", { cause }),
        ),
      );
      return undefined;
    }
    if (setting === undefined && !(yield* readOptOut)) return undefined;

    return yield* exclusive(
      "migrate pstack enablement",
      Effect.gen(function* () {
        const optOut = yield* readOptOut;
        if (optOut?.applied) {
          yield* settlePreviousOptOut;
          return undefined;
        }
        if (!optOut && (yield* readSetting) !== false) return undefined;
        // Packaged defaults apply whenever no activation exists, now or after an uninstall.
        yield* disableFeatureDefault(root, PSTACK_PLUGIN_ID);
        const activation = yield* readFeatureActivation(root);
        if (!activation) {
          yield* finishOptOut();
          return undefined;
        }
        const current = yield* inspect(activation.active);
        const disabled = yield* withEnabled(current, false, PSTACK_PLUGIN_ID);
        const saved =
          activation.previous === undefined
            ? Option.none()
            : yield* inspect(activation.previous).pipe(
                Effect.flatMap((previous) => withEnabled(previous, false, PSTACK_PLUGIN_ID)),
                Effect.option,
              );
        const previous = Option.isSome(saved) ? saved.value.pointer : activation.previous;
        if (
          disabled !== current ||
          canonicalizeJson(previous ?? null) !== canonicalizeJson(activation.previous ?? null)
        )
          yield* select(disabled, disabled.pointer, previous, current);
        yield* finishOptOut(Option.isSome(saved) ? undefined : previous);
        return undefined;
      }),
    ).pipe(
      Effect.catch((cause) =>
        Effect.gen(function* () {
          const optOut = yield* readOptOut;
          yield* Effect.logWarning("Could not finish turning pstack off. The next start retries.", {
            cause,
          });
          if (optOut?.applied) return undefined;
          if (!optOut) yield* savePstackOptOut(root, { applied: false });
          return undefined;
        }),
      ),
    );
  }).pipe(
    Effect.mapError(
      (cause) =>
        new ProviderInstallationError({ problem: "Could not save the pstack opt-out.", cause }),
    ),
    Effect.withSpan("FeaturePluginInstaller.migratePstackOptOut"),
    Effect.provide(context),
  );

  const installSelection = Effect.fn("FeaturePluginInstaller.installSelection")(function* (
    pointer: FeatureInstallPointer,
    activation: Activation,
    current?: Verified,
    options: {
      readonly changed?: string;
      readonly before?: Verified | undefined;
      readonly changesSource?: boolean | undefined;
      readonly firstInstall?: boolean | undefined;
    } = {},
  ) {
    const { changed, before = current, changesSource, firstInstall } = options;
    const unchanged =
      activation !== undefined && canonicalizeJson(activation.active) === canonicalizeJson(pointer);
    const previous = unchanged ? activation.previous : activation?.active;
    const installed =
      unchanged && current?.installation.unavailable.length === 0
        ? current
        : yield* inspect(pointer);
    yield* requireActivatable(installed, current, changed);
    if (!unchanged) {
      const selected = selectionPointer(installed.entries, savedComposer(installed));
      yield* select(installed, selected, previous, before, { changesSource });
    } else if (changesSource && changed) {
      // Reattributing the same files makes the next release an update from the new publisher.
      yield* forgetPermissions(new Set([changed]), nativeInputIds(current, installed));
    }
    // An update or repair does not say that the user wants pstack back.
    if (firstInstall && changed === PSTACK_PLUGIN_ID) yield* finishOptOut();
    return yield* report(installed, previous !== undefined);
  });

  const enable = Effect.fn("FeaturePluginInstaller.enable")(function* (
    source: string,
    pin: string,
    expected?: ExpectedRelease,
  ) {
    return yield* exclusive(
      "enable",
      Effect.gen(function* () {
        const activation = yield* readFeatureActivation(root);
        const { variant, current: before } = yield* acquireCompanion(source, pin, {
          operation: "enable",
          activation,
          expected,
        });
        const current = before ?? (activation && (yield* inspect(activation.active)));
        const entry = {
          format: 2 as const,
          lockSha256: pin,
          enabled: expected?.keepDisabled !== true,
        };
        const { pluginId } = variant.release;
        const pointer = current ? withFeature(current, pluginId, entry) : entry;
        return yield* installSelection(pointer, activation, current, {
          changed: pluginId,
          changesSource: expected?.changesSource,
          firstInstall: expected?.firstInstall,
        });
      }),
    );
  }, Effect.provide(context));

  const install = Effect.fn("FeaturePluginInstaller.install")(
    function* (source: string, pin: string) {
      const distribution = yield* readFeatureDistribution(
        yield* localDistribution(source, pin),
        pin,
      );
      return yield* exclusive(
        "install",
        Effect.gen(function* () {
          const activation = yield* readFeatureActivation(root, { recoverMalformed: true });
          const before = yield* stageFeature(
            activation,
            "install",
            distribution,
            verifyFeatureArtifact,
          );
          return yield* installSelection(distribution.pointer, activation, undefined, { before });
        }),
      );
    },
    Effect.scoped,
    Effect.provide(context),
  );

  const add = Effect.fn("FeaturePluginInstaller.add")(
    function* (source: string, pin: string, expected?: ExpectedRelease) {
      const distribution = yield* readFeatureDistribution(
        yield* localDistribution(source, pin),
        pin,
      );
      const { release } = distribution.requestedSelection.plugins[0]!;
      const { pluginId } = release;
      yield* requireExpectedRelease(release, expected);
      return yield* exclusive(
        "add to",
        Effect.gen(function* () {
          const activation = yield* readFeatureActivation(root);
          const before = yield* stageFeature(
            activation,
            "add",
            distribution,
            verifyFeatureArtifact,
          );
          const current = before ?? (activation && (yield* inspect(activation.active)));
          const added = expected?.keepDisabled
            ? {
                ...distribution.pointer,
                environment: {
                  T3CODE_FEATURE_PLUGINS: yield* encodeSelection({
                    format: 1,
                    plugins: [{ enabled: false, release }],
                  }),
                },
              }
            : distribution.pointer;
          const pointer = current ? withFeature(current, pluginId, added) : added;
          return yield* installSelection(pointer, activation, current, {
            changed: pluginId,
            changesSource: expected?.changesSource,
            firstInstall: expected?.firstInstall,
          });
        }),
      );
    },
    Effect.scoped,
    Effect.provide(context),
  );

  const requireCompanionUse = Effect.fn("FeaturePluginInstaller.requireCompanionUse")(function* (
    pluginId: string,
    verified: Verified | undefined,
  ) {
    const use = verified?.installation.companionUses.get(pluginId);
    if (use) return use;
    const damaged = verified?.installation.unavailable.find((entry) => entry.pluginId === pluginId);
    if (damaged) {
      return yield* new ProviderInstallationError({
        problem: `Feature plugin '${pluginId}' is damaged. ${damaged.reason} Install it again first.`,
      });
    }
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
        const pins = yield* readFeatureCompanionPins(root);
        // The same companion can also be an enabled feature whose damage makes the selection unreadable.
        const before = activation && (yield* Effect.option(inspect(activation.active)));
        if (!before || Option.isSome(before)) yield* requireCompanionUse(pluginId, before?.value);
        const { variant } = yield* acquireCompanion(source, pin, { operation: "use", activation });
        const current = activation && (yield* inspect(activation.active));
        const { companionPluginId } = yield* requireCompanionUse(pluginId, current);
        if (variant.release.pluginId !== companionPluginId) {
          return yield* new ProviderInstallationError({
            problem: `The feature requires the '${companionPluginId}' companion.`,
          });
        }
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

  const status: FeaturePluginInstaller["Service"]["status"] = Effect.fn(
    "FeaturePluginInstaller.status",
  )(function* (selection = "active", options) {
    const pending = yield* isPstackOptOutPending(stateDir);
    const activation = yield* readFeatureActivation(root);
    if (activation?.[selection] === undefined) return undefined;
    const saved = yield* inspect(activation[selection]);
    const current = pending ? yield* withEnabled(saved, false, PSTACK_PLUGIN_ID) : saved;
    const canRollback = activation.previous !== undefined;
    return options?.checkCompanions === false
      ? { ...describe(current, canRollback), companions: [] }
      : yield* report(current, canRollback);
  }, Effect.provide(context));

  const setEnabled = Effect.fn("FeaturePluginInstaller.setEnabled")(function* (
    target: {
      readonly pluginId?: string;
      readonly companionOnly?: true;
    },
    enabled: boolean,
  ) {
    const { pluginId, companionOnly } = target;
    const operation = enabled ? "enable" : "disable";
    return yield* exclusive(
      operation,
      Effect.gen(function* () {
        const activation = yield* readFeatureActivation(root);
        if (!activation) {
          return yield* new ProviderInstallationError({
            problem: `No feature installation to ${operation}.`,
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
        const changed = yield* withEnabled(current, enabled, pluginId);
        if (enabled) yield* requireActivatable(changed, current, pluginId);
        if (changed !== current) yield* select(changed, changed.pointer, current.pointer, current);
        if (enabled && pluginId === PSTACK_PLUGIN_ID) yield* finishOptOut();
        return yield* report(changed, changed !== current || activation.previous !== undefined);
      }),
    );
  }, Effect.provide(context));

  const companionInventory = Effect.fn("FeaturePluginInstaller.companionInventory")(function* (
    pin: string,
  ) {
    const manifest = path.join(root, "locks", pin + ".json");
    const bytes = yield* readPluginFile(manifest, MAX_METADATA_BYTES);
    return (yield* readPinnedCompanionVariant(bytes, pin)).inventorySha256;
  });

  const uninstall = Effect.fn("FeaturePluginInstaller.uninstall")(function* (target: {
    readonly pluginId: string;
    readonly companionOnly?: true;
  }) {
    const { pluginId, companionOnly } = target;
    return yield* exclusive(
      "uninstall",
      Effect.gen(function* () {
        yield* settlePreviousOptOut;
        const activation = yield* readFeatureActivation(root);
        const current = activation && (yield* inspect(activation.active));
        const installed = current?.requestedSelection.plugins.some(
          ({ release }, index) =>
            release.pluginId === pluginId &&
            (!companionOnly || current.entries[index]!.format === 2),
        );
        if (!current || !installed) {
          return yield* new ProviderInstallationError({
            problem: `Feature plugin '${pluginId}' is not installed.`,
          });
        }
        // Rollback must not bring the plugin back, so it leaves the previous selection too.
        const previous =
          activation.previous === undefined
            ? undefined
            : yield* inspect(activation.previous).pipe(Effect.orElseSucceed(() => undefined));
        const removed = new Map<string, string>();
        const retained = new Set<string>();
        const without = (selection: Verified) => {
          const kept = selection.entries.filter(({ lockSha256 }, index) => {
            const inventorySha256 = selection.inventories[index]!;
            if (selection.requestedSelection.plugins[index]!.release.pluginId !== pluginId) {
              retained.add(inventorySha256);
              return true;
            }
            removed.set(lockSha256, inventorySha256);
            return false;
          });
          if (kept.length === 0) return undefined;
          const keep = (id: string | undefined) =>
            id?.slice(0, id.lastIndexOf("/")) === pluginId ? undefined : id;
          const { selectedEditor, selectedReplacement } = savedComposer(selection);
          return selectionPointer(kept, {
            selectedEditor: keep(selectedEditor),
            selectedReplacement: keep(selectedReplacement),
          });
        };
        const active = without(current);
        const restorable = previous && without(previous);
        const canRollback =
          active !== undefined &&
          restorable !== undefined &&
          canonicalizeJson(active) !== canonicalizeJson(restorable);
        const remaining = active && (yield* inspect(active));
        const pins = new Map(yield* readFeatureCompanionPins(root));
        const forgotten = pins.get(pluginId);
        pins.delete(pluginId);
        if (forgotten !== undefined) {
          const inventory = yield* Effect.option(companionInventory(forgotten));
          if (Option.isSome(inventory)) removed.set(forgotten, inventory.value);
        }
        for (const pin of pins.values()) {
          retained.add(pin);
          const inventory = yield* Effect.option(companionInventory(pin));
          if (Option.isSome(inventory)) retained.add(inventory.value);
        }
        yield* select(remaining, active, canRollback ? restorable : undefined, current);
        for (const [pin, inventorySha256] of removed) {
          // Another feature still runs these files.
          if (retained.has(pin) || retained.has(inventorySha256)) continue;
          // The selection no longer names these files, so a failed delete only leaves them behind.
          yield* discard(pin, inventorySha256).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not delete uninstalled feature files", { pin, cause }),
            ),
          );
        }
        return remaining && (yield* report(remaining, canRollback));
      }),
    );
  }, Effect.provide(context));

  const selectIntelligence: FeaturePluginInstaller["Service"]["selectIntelligence"] = Effect.fn(
    "FeaturePluginInstaller.selectIntelligence",
  )(function* (input) {
    if (
      overridden ||
      (input.action === "setIntelligencePlugin" &&
        IntelligencePlugins.resolve(environment)[input.capability].overridden)
    ) {
      return yield* new ProviderInstallationError({
        problem: "An environment variable controls this choice.",
      });
    }
    yield* exclusive(
      "select intelligence for",
      Effect.gen(function* () {
        if (input.action === "resetInvalidIntelligence")
          return yield* IntelligencePlugins.resetInvalid(root);
        const { pluginId, capability, selected } = input;
        const saved = yield* IntelligencePlugins.read(root);
        const next = { ...saved };
        if (selected) {
          const current = yield* status("active", { checkCompanions: false });
          const plugin = current?.plugins.find(({ release }) => release.pluginId === pluginId);
          if (
            !plugin ||
            !mayChooseIntelligence(
              plugin.enabled,
              IntelligencePlugins.supports(plugin.release, capability),
            )
          ) {
            return yield* new ProviderInstallationError({
              problem: "Enable a compatible plugin before selecting it.",
            });
          }
          next[capability] = pluginId;
        } else {
          if (saved[capability] !== pluginId) {
            return yield* new ProviderInstallationError({
              problem: "The selected plugin has changed. Refresh the list and try again.",
            });
          }
          delete next[capability];
        }
        yield* IntelligencePlugins.write(root, next);
      }),
    );
  }, Effect.provide(context));

  const selectComposer = Effect.fn("FeaturePluginInstaller.selectComposer")(function* (
    part: keyof ComposerChoices,
    id: string | undefined,
  ) {
    const name = part === "selectedEditor" ? "editor" : "footer";
    return yield* exclusive(
      `select ${name} for`,
      Effect.gen(function* () {
        const activation = yield* readFeatureActivation(root);
        if (!activation) {
          return yield* new ProviderInstallationError({
            problem: "No installed feature selection.",
          });
        }
        const current = yield* inspect(activation.active);
        const saved = savedComposer(current);
        if (saved[part] === id && current.installation.selection[part] === id) {
          return yield* report(current, activation.previous !== undefined);
        }
        const updated = yield* inspect(selectionPointer(current.entries, { ...saved, [part]: id }));
        if (updated.installation.selection[part] !== id) {
          return yield* new ProviderInstallationError({
            problem: `Enable this plugin before you use its ${name}.`,
          });
        }
        yield* activate(updated.pointer, current.pointer);
        return yield* report(updated, true);
      }),
    );
  }, Effect.provide(context));

  const rollback = Effect.fn("FeaturePluginInstaller.rollback")(function* (
    revokeNativeInput: Effect.Effect<void, ProviderInstallationError> | undefined,
  ) {
    return yield* exclusive(
      "roll back",
      Effect.gen(function* () {
        yield* settlePreviousOptOut;
        const activation = yield* readFeatureActivation(root);
        if (activation?.previous === undefined) {
          return yield* new ProviderInstallationError({
            problem: "No previous feature installation to restore.",
          });
        }
        const previous = yield* inspect(activation.previous);
        // Rollback is also the way out of a selection that can no longer be read.
        const active = yield* inspect(activation.active).pipe(Effect.result);
        const current =
          previous.dependencyFailures.length > 0 ? yield* Effect.fromResult(active) : undefined;
        yield* requireActivatable(previous, current);
        yield* select(
          previous,
          previous.pointer,
          activation.active,
          Result.getOrUndefined(active),
          { revokeNativeInput, isRollback: true },
        );
        return yield* report(previous, true);
      }),
    );
  }, Effect.provide(context));

  const manageCompanions = Effect.fn("FeaturePluginInstaller.manageCompanions")(function* (
    input: FeatureSelectionInput,
    revokeNativeInput?: Effect.Effect<void, ProviderInstallationError>,
  ) {
    if (overridden && input.action !== "status") {
      return yield* new ProviderInstallationError({
        problem: "The host overrides the installed feature selection.",
      });
    }
    const catalog = yield* readCompanionCatalog(environment.T3CODE_FEATURE_COMPANION_CATALOG);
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
        saved = yield* setEnabled({ pluginId: input.pluginId, companionOnly: true }, false);
        break;
      case "uninstall":
        saved = yield* uninstall({ pluginId: input.pluginId, companionOnly: true });
        break;
      case "rollback":
        saved = yield* rollback(revokeNativeInput);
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
      canRollback: saved?.canRollback ?? false,
      canUninstall: true as const,
      overridden,
    };
  });

  return FeaturePluginInstaller.of({
    overridden,
    launchPin: readFeatureLaunchPin(stateDir).pipe(Effect.provide(context)),
    prepareFeatureLaunch: migratePstackOptOut,
    stage,
    install,
    add,
    enable,
    useCompanion,
    forgetCompanion,
    status,
    disable: Effect.fn("FeaturePluginInstaller.disableSelection")((pluginId) =>
      setEnabled(pluginId === undefined ? {} : { pluginId }, false),
    ),
    enableInstalled: Effect.fn("FeaturePluginInstaller.enableInstalled")((pluginId) =>
      setEnabled({ pluginId }, true),
    ),
    uninstall: Effect.fn("FeaturePluginInstaller.uninstallSelection")((pluginId) =>
      uninstall({ pluginId }),
    ),
    selectIntelligence,
    selectEditor: Effect.fn("FeaturePluginInstaller.selectEditor")((id) =>
      selectComposer("selectedEditor", id),
    ),
    selectFooter: Effect.fn("FeaturePluginInstaller.selectFooter")((id) =>
      selectComposer("selectedReplacement", id),
    ),
    rollback: Effect.fn("FeaturePluginInstaller.rollbackSelection")(() => rollback(undefined)),
    manageCompanions,
  });
});

export const layer = (stateDir: string) => Layer.effect(FeaturePluginInstaller, make(stateDir));
