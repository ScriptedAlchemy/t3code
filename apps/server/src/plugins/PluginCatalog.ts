import { canonicalizeJson, canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type {
  FeatureInstallPointer,
  ProviderInstallPointer,
} from "@t3tools/contracts/desktopBootstrap";
import {
  PluginIntelligenceCapability,
  type PluginCatalog as PluginCatalogResult,
  type PluginCatalogEntry,
  type PluginChangeInput,
  type PluginChangeResult,
  type PluginInstallSource,
  type PluginKind,
} from "@t3tools/contracts/pluginCatalog";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  ProviderInstallationError,
  WEB_INSTALLED_PREFIX,
  featureInstallationRoot,
  providerInstallationRoot,
  readFeatureActivation,
  readFeatureCompanionPins,
  readProviderActivation,
  readProviderPin,
} from "@t3tools/plugin-api/installation";
import {
  findInstallRecord,
  type InstallRecord,
  isCertainRecord,
  releaseSource,
} from "@t3tools/plugin-api/provider-sources";
import { isCompanionRelease } from "@t3tools/plugin-api/registry";
import {
  contributedDriverKinds,
  validateProviderReleaseCompatibility,
  type ProviderPluginRelease,
} from "@t3tools/plugin-api/release";
import { providerHostCompatibility } from "@t3tools/plugin-api/sharing";
import {
  type InstalledFeatureRelease,
  uiContributionId,
} from "@t3tools/plugin-api/feature-release";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as IntelligencePlugins from "./IntelligencePlugins.ts";
import { declaredAgentTools } from "./FeatureAgentTools.ts";
import * as FeaturePluginInstaller from "./FeaturePluginInstaller.ts";
import { nativeInputOf } from "./NativeInput.ts";
import { holdPluginChangeLock } from "./pluginChangeLock.ts";
import * as PluginRegistries from "./PluginRegistries.ts";
import * as ProviderPluginSource from "./ProviderPluginSource.ts";
import * as ProviderPluginInstaller from "./ProviderPluginInstaller.ts";
import type { AccountRequest } from "./providerAccounts.ts";
import { preparationMarker } from "./providerPreparationSelection.ts";

type PluginChange = Exclude<
  PluginChangeInput,
  {
    readonly action:
      | "previewRollback"
      | "previewRegistry"
      | "addRegistry"
      | "removeRegistry"
      | "setRegistryEnabled";
  }
>;
/** Stops what a running plugin still does before its selection changes. */
export type BeforeChange = (
  change: PluginChange,
  apply: (
    revoke?: Effect.Effect<void, ProviderInstallationError>,
  ) => Effect.Effect<unknown, ProviderInstallationError>,
) => Effect.Effect<unknown, ProviderInstallationError>;

interface Installed {
  readonly kind: PluginKind;
  readonly pluginId: string;
  readonly releaseId: string;
  readonly title: string | undefined;
  readonly description: string | undefined;
  readonly enabled: boolean;
  readonly unavailable: string | undefined;
  /** Identifies the files on disk. A provider added by URL has none. */
  readonly artifact: string | undefined;
  readonly url: string | undefined;
  readonly provider: ProviderPluginRelease | undefined;
  readonly feature?: InstalledFeatureRelease;
  /** The plugin API and Effect versions the release was built for. */
  readonly builtFor: BuiltFor;
  readonly capabilities?: ReadonlyArray<PluginIntelligenceCapability>;
  readonly editors: ReadonlyArray<string>;
  readonly footers: ReadonlyArray<string>;
}

const fail = (problem: string) => new ProviderInstallationError({ problem });
const declaresNativeInput = (release: InstalledFeatureRelease | undefined) =>
  release !== undefined && nativeInputOf(release) !== undefined;
const unknownSelection = "unreadable" as const;

// Re-enabling a local plugin can re-encode its embedded selection in a different key order.
const decodeSelection = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
function selectionKey(
  pin: FeatureInstallPointer | ProviderInstallPointer | "none" | "unreadable",
): string {
  if (typeof pin === "string") return pin;
  if (pin.format === 1) {
    const json =
      "T3CODE_PROVIDER_PLUGINS" in pin.environment
        ? pin.environment.T3CODE_PROVIDER_PLUGINS
        : pin.environment.T3CODE_FEATURE_PLUGINS;
    return canonicalizeJson([pin.lockSha256, Option.getOrElse(decodeSelection(json), () => json)]);
  }
  if ("remotes" in pin)
    return canonicalizeJson([pin.local && selectionKey(pin.local), pin.remotes]);
  if (pin.entries)
    return canonicalizeJson([
      pin.entries.map(selectionKey),
      pin.selectedEditor,
      pin.selectedReplacement,
    ]);
  return canonicalizeJson(pin);
}

interface BuiltFor {
  readonly hostApiVersion: string;
  /** A release without its own server code can leave this out. A registry names it anyway. */
  readonly effectVersion?: string | undefined;
}
const sameBuildTarget = (listing: BuiltFor, installed: BuiltFor) =>
  listing.hostApiVersion === installed.hostApiVersion &&
  (installed.effectVersion === undefined || listing.effectVersion === installed.effectVersion);

const accountRequestEntry = ({
  source: { key, origin, publisher, registry, url },
  accounts,
  previous,
}: AccountRequest): NonNullable<PluginCatalogEntry["accountRequest"]> => ({
  source: key,
  origin,
  ...(publisher === undefined ? {} : { publisher }),
  ...(registry === undefined ? {} : { registry }),
  ...(url === undefined ? {} : { url }),
  accounts,
  ...(previous === undefined
    ? {}
    : {
        previous: {
          origin: previous.origin,
          ...(previous.publisher === undefined ? {} : { publisher: previous.publisher }),
          ...(previous.url === undefined ? {} : { url: previous.url }),
        },
      }),
});

const incompatible = (release: ProviderPluginRelease) => {
  try {
    validateProviderReleaseCompatibility(release, providerHostCompatibility);
    return undefined;
  } catch {
    return "This plugin was built for a different version of T3 Code.";
  }
};

const dependencyProblems: ReadonlyArray<readonly [code: string, problem: string]> = [
  ["dependency-cycle", "This plugin and another plugin each wait for the other to start."],
  [
    "ambiguous-service:",
    "More than one enabled plugin provides something this plugin needs. Disable one of them.",
  ],
  ["missing-service:", "This plugin needs another plugin that is not installed or is disabled."],
  ["unavailable-provider:", "Another plugin that this one needs could not start."],
];

/** The feature installer reports a dependency failure as a code for programs. */
const featureProblem = (reason: string | undefined) =>
  dependencyProblems.find(([code]) => reason?.startsWith(code))?.[1] ?? reason;

export class PluginCatalog extends Context.Service<
  PluginCatalog,
  {
    readonly list: (options?: {
      readonly refresh?: boolean | undefined;
      readonly settings?: Pick<ServerSettings, "providerInstances">;
    }) => Effect.Effect<PluginCatalogResult, ProviderInstallationError>;
    readonly change: (
      input: PluginChangeInput,
      options?: {
        readonly settings?: Pick<ServerSettings, "providerInstances">;
        readonly beforeChange?: BeforeChange;
      },
    ) => Effect.Effect<PluginChangeResult, ProviderInstallationError>;
    /** Runs a change that goes to an installer directly, so that no other plugin change overlaps it. */
    readonly exclusive: <A, E, R>(
      change: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | ProviderInstallationError, R>;
    /** `exclusive`, plus what the user must hear about it. A failed change says so in its error. */
    readonly exclusiveWithNotice: <A, R>(
      change: Effect.Effect<A, ProviderInstallationError, R>,
    ) => Effect.Effect<
      { readonly value: A; readonly notice?: string },
      ProviderInstallationError,
      R
    >;
  }
>()("t3/plugins/PluginCatalog") {}

const make = Effect.fn("PluginCatalog.make")(function* (
  stateDir: string,
  /** The selections this process loaded, when something else read them first. */
  running: {
    readonly companionDisabled?: () => boolean;
    readonly provider?: ProviderInstallPointer | "none" | "unreadable" | undefined;
    readonly feature?: FeatureInstallPointer | "none" | "unreadable" | undefined;
  },
) {
  const providers = yield* ProviderPluginInstaller.ProviderPluginInstaller;
  const features = yield* FeaturePluginInstaller.FeaturePluginInstaller;
  const registries = yield* PluginRegistries.PluginRegistries;
  const environment = yield* HostProcess.Environment;
  const changes = yield* Semaphore.make(1);
  const path = yield* Path.Path;
  const files = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const overridden = {
    provider: environment.T3CODE_PROVIDER_PLUGINS !== undefined,
    feature: environment.T3CODE_FEATURE_PLUGINS !== undefined,
  };

  const savedSelections = Effect.all({
    provider: readProviderPin(stateDir).pipe(Effect.orElseSucceed(() => unknownSelection)),
    feature: features.launchPin.pipe(Effect.orElseSucceed(() => unknownSelection)),
    intelligence: featureInstallationRoot(stateDir).pipe(
      Effect.flatMap(IntelligencePlugins.read),
      Effect.result,
    ),
    companions: featureInstallationRoot(stateDir).pipe(
      Effect.flatMap(readFeatureCompanionPins),
      Effect.map((pins) => Object.fromEntries(pins)),
      Effect.orElseSucceed(() => unknownSelection),
    ),
  }).pipe(Effect.provide(files));
  const saved = yield* savedSelections;
  const loaded = {
    provider: selectionKey(running.provider ?? saved.provider),
    feature: selectionKey(running.feature ?? saved.feature),
    intelligence: canonicalizeJson(
      (yield* IntelligencePlugins.AtStartup) ??
        Result.getOrUndefined(saved.intelligence) ??
        IntelligencePlugins.unavailableChoices,
    ),
    companions: canonicalizeJson(saved.companions),
  };
  // Nothing asks about plugins that an environment variable chose.
  // What this server left out when it started. The command line has no server to ask.
  const started = yield* Effect.serviceOption(ProviderPluginSource.ProviderPluginSource);
  const accountRequests = overridden.provider
    ? Effect.succeed([])
    : Effect.andThen(
        // An account that was just added with a running plugin is no reason to ask about it.
        Option.getOrUndefined(started)?.rememberAccounts ?? Effect.void,
        providers.accountRequests,
      );
  const heldAtStart = new Set(
    (Option.isSome(started)
      ? started.value.waiting
      : yield* accountRequests.pipe(Effect.orElseSucceed(() => []))
    ).map(({ pluginId }) => pluginId),
  );
  const checkRestart = (
    plugins: ReadonlyArray<Installed>,
    requests: ReadonlyArray<AccountRequest>,
    now: typeof saved,
  ) => {
    // Enabling a native input plugin again does not revive the runtime stopped by disabling it.
    return (
      (!overridden.provider && selectionKey(now.provider) !== loaded.provider) ||
      // Allowed since this server started without it, or not allowed any more while it still runs.
      heldAtStart.symmetricDifference(new Set(requests.map(({ pluginId }) => pluginId))).size > 0 ||
      (!overridden.feature &&
        (selectionKey(now.feature) !== loaded.feature ||
          canonicalizeJson(
            Result.getOrUndefined(now.intelligence) ?? IntelligencePlugins.unavailableChoices,
          ) !== loaded.intelligence ||
          canonicalizeJson(now.companions) !== loaded.companions ||
          (running.companionDisabled?.() === true &&
            plugins.some(({ feature, enabled }) => enabled && declaresNativeInput(feature)))))
    );
  };

  const readInstalled = Effect.fn("PluginCatalog.readInstalled")(function* (
    previous?: PluginKind,
    checkCompanions = false,
  ) {
    const selection = previous ? "previous" : "active";
    const provider = previous === "feature" ? undefined : yield* providers.status(selection);
    const feature =
      previous === "provider"
        ? undefined
        : yield* features.status(selection, checkCompanions ? {} : { checkCompanions });
    const reason = (
      status: { readonly unavailable: ReadonlyArray<{ pluginId: string; reason: string }> },
      id: string,
    ) => {
      const failure = status.unavailable.find(({ pluginId }) => pluginId === id);
      return failure
        ? `${failure.reason} Check for updates or reinstall from a trusted source.`
        : undefined;
    };
    const plugins: ReadonlyArray<Installed> = [
      ...(provider?.plugins ?? []).map(({ enabled, release }): Installed => {
        const { entry } = release.artifacts.web;
        const unavailable = reason(provider!, release.pluginId);
        return {
          kind: "provider",
          pluginId: release.pluginId,
          releaseId: release.releaseId,
          title: release.title,
          description: release.description,
          // A damaged plugin is off for now but still selected.
          enabled: enabled || unavailable !== undefined,
          unavailable: unavailable ?? (enabled ? incompatible(release) : undefined),
          artifact: entry.startsWith(WEB_INSTALLED_PREFIX)
            ? entry.slice(WEB_INSTALLED_PREFIX.length).split("/", 1)[0]
            : undefined,
          url: provider!.remotes.find(({ pluginId }) => pluginId === release.pluginId)?.source,
          provider: release,
          builtFor: release,
          editors: [],
          footers: [],
        };
      }),
      ...(feature?.plugins ?? []).map(({ enabled, release, lockSha256 }): Installed => {
        const unavailable = featureProblem(reason(feature!, release.pluginId));
        const companion = feature!.companions.find(({ pluginId }) => pluginId === release.pluginId);
        const provided = (kind: "composer.editor" | "replacement") =>
          unavailable === undefined
            ? (release.contributions ?? [])
                .filter((contribution) => contribution.kind === kind)
                .map(({ localId }) => uiContributionId(release.pluginId, localId))
            : [];
        return {
          kind: "feature",
          pluginId: release.pluginId,
          releaseId: release.releaseId,
          title: undefined,
          description: undefined,
          enabled: enabled || unavailable !== undefined,
          unavailable:
            unavailable ?? (companion && FeaturePluginInstaller.companionProblem(companion)),
          artifact: lockSha256,
          url: undefined,
          provider: undefined,
          feature: release,
          builtFor: release,
          capabilities: PluginIntelligenceCapability.literals.filter((capability) =>
            IntelligencePlugins.supports(release, capability),
          ),
          editors: provided("composer.editor"),
          footers: provided("replacement"),
        };
      }),
    ];
    return {
      plugins,
      savedComposer: feature?.savedComposer ?? {},
      canRollback: {
        provider: provider?.canRollback ?? false,
        feature: feature?.canRollback ?? false,
      },
    };
  });

  // A provider added by URL has no artifact, and nothing here installed it.
  const recordOf = (records: ReadonlyArray<InstallRecord>, plugin: Installed) =>
    plugin.artifact === undefined
      ? undefined
      : findInstallRecord(records, { ...plugin, artifact: plugin.artifact });

  /** The registry an installed release came from. The host's catalog predates install records. */
  const originOf = (
    plugin: Installed,
    record: InstallRecord | undefined,
    sources: ReadonlyArray<PluginRegistries.ReadRegistry>,
  ) =>
    record
      ? sources.find(({ status }) => status.url === record.registryUrl)
      : sources.find(
          ({ status, plugins }) =>
            status.readOnly && plugins.some(({ sha256 }) => sha256 === plugin.artifact),
        );

  const usedBy = (
    plugin: Installed,
    settings: Pick<ServerSettings, "providerInstances"> | undefined,
  ): PluginCatalogEntry["usedBy"] => {
    const { provider } = plugin;
    if (!provider || !settings) return [];
    const kinds = contributedDriverKinds({
      format: 1,
      plugins: [{ enabled: true, release: provider }],
    });
    return Object.entries(settings.providerInstances).flatMap(([id, instance]) => {
      const marker = preparationMarker(instance.environment);
      return kinds.includes(instance.driver) ||
        (marker.kind === "selected" && marker.pluginId === plugin.pluginId)
        ? [
            {
              instanceId: id as PluginCatalogEntry["usedBy"][number]["instanceId"],
              name: instance.displayName ?? id,
            },
          ]
        : [];
    });
  };

  const list: PluginCatalog["Service"]["list"] = Effect.fn("PluginCatalog.list")(function* (
    options = {},
  ) {
    const { refresh, settings } = options;
    const [sources, records, installed, requests, now] = yield* Effect.all([
      registries.read({ refresh }),
      registries.installs,
      readInstalled(undefined, true),
      accountRequests,
      savedSelections,
    ]);
    const choices = IntelligencePlugins.resolve(
      environment,
      Result.getOrUndefined(now.intelligence),
    );
    const problem =
      !overridden.feature && Result.isFailure(now.intelligence)
        ? now.intelligence.failure
        : undefined;
    const canReset = problem !== undefined && IntelligencePlugins.canReset(problem);
    const intelligence = (plugin: Installed) => {
      if (plugin.kind !== "feature") return {};
      const options = PluginIntelligenceCapability.literals.flatMap((capability) => {
        const { pluginId, overridden } = choices[capability];
        if (problem && !overridden) return [];
        const selected = pluginId === plugin.pluginId;
        return selected || plugin.capabilities?.includes(capability)
          ? [{ capability, selected, overridden }]
          : [];
      });
      const agentTools = plugin.feature
        ? declaredAgentTools(
            plugin.feature,
            options.some(({ capability, selected }) => capability === "code" && selected),
          )
        : [];
      return {
        ...(options.length ? { intelligence: options } : {}),
        ...(agentTools.length ? { agentTools } : {}),
      };
    };
    const joined = installed.plugins.map((plugin) => {
      const record = recordOf(records, plugin);
      const origin = originOf(plugin, record, sources);
      const receives = origin?.status.enabled === true;
      const listing = receives
        ? origin.plugins.find(
            ({ pluginId, kind }) => pluginId === plugin.pluginId && kind === plugin.kind,
          )
        : undefined;
      const source: PluginInstallSource = record
        ? {
            type: "registry",
            name: origin?.status.name ?? record.registryName,
            url: record.registryUrl,
            ...(receives ? {} : { detached: true as const }),
          }
        : origin
          ? { type: "registry", name: origin.status.name, url: origin.status.url }
          : plugin.url === undefined
            ? { type: "local" }
            : { type: "url", url: plugin.url };
      // Features are pinned by the listed digest itself. A provider's shared lock is not, so its record has it.
      const digest = record?.sha256 ?? plugin.artifact;
      const update =
        !listing || listing.sha256 === digest
          ? ("none" as const)
          : // The same release rebuilt for another T3 Code version is an update, not tampering.
            listing.releaseId === plugin.releaseId && sameBuildTarget(listing, plugin.builtFor)
            ? ("digest-changed" as const)
            : listing.problem === undefined
              ? ("available" as const)
              : ("none" as const);
      return {
        plugin,
        record,
        origin: receives ? origin : undefined,
        listing,
        source,
        digest,
        update,
        request:
          plugin.kind === "provider"
            ? requests.find(({ pluginId }) => pluginId === plugin.pluginId)
            : undefined,
      };
    });
    const installedRows = joined.map(
      ({
        plugin,
        record,
        origin,
        listing,
        source,
        digest,
        update,
        request,
      }): PluginCatalogEntry => ({
        pluginId: plugin.pluginId,
        kind: plugin.kind,
        ...PluginRegistries.presentation(
          listing ??
            record ?? {
              title: plugin.title ?? plugin.pluginId,
              description: plugin.description ?? "",
            },
        ),
        ...(origin ? { registryId: origin.status.id } : {}),
        installed: {
          releaseId: plugin.releaseId,
          ...(digest === undefined ? {} : { digest }),
          enabled: plugin.enabled,
          ...(plugin.unavailable === undefined ? {} : { unavailable: plugin.unavailable }),
          source,
        },
        ...(listing ? { available: PluginRegistries.availableRelease(listing) } : {}),
        update,
        usedBy: usedBy(plugin, settings),
        hasSettings: (plugin.provider?.preparations ?? []).some(
          (preparation) => "settings" in preparation && preparation.settings !== undefined,
        ),
        ...(declaresNativeInput(plugin.feature) ? { nativeInput: true as const } : {}),
        ...intelligence(plugin),
        ...(plugin.editors.length > 0
          ? {
              composerEditors: plugin.editors.map((id) => ({
                id,
                selected: id === installed.savedComposer.selectedEditor,
              })),
            }
          : {}),
        ...(plugin.footers.length > 0
          ? {
              composerFooters: plugin.footers.map((id) => ({
                id,
                selected: id === installed.savedComposer.selectedReplacement,
              })),
            }
          : {}),
        ...(request ? { accountRequest: accountRequestEntry(request) } : {}),
        ...(plugin.kind === "provider" &&
        plugin.enabled &&
        !request &&
        heldAtStart.has(plugin.pluginId)
          ? { startsAfterRestart: true as const }
          : {}),
      }),
    );
    const shown = new Set(joined.flatMap(({ listing }) => (listing ? [listing] : [])));
    return {
      registries: sources.map(({ status }) => status),
      plugins: [
        ...installedRows,
        ...sources.flatMap(({ status, plugins }) =>
          plugins
            .filter((entry) => !shown.has(entry))
            .map((entry): PluginCatalogEntry => ({
              pluginId: entry.pluginId,
              kind: entry.kind,
              ...PluginRegistries.presentation(entry),
              registryId: status.id,
              available: PluginRegistries.availableRelease(entry),
              update: "none",
              usedBy: [],
              hasSettings: false,
            })),
        ),
      ],
      ...(problem
        ? {
            intelligenceProblem: {
              canReset,
              message: canReset
                ? "T3 Code cannot read intelligence.json. Reset saves a backup and restores the default code choice after restart."
                : "T3 Code cannot read intelligence.json. Check the file and its permissions on the server, then refresh the list.",
            },
          }
        : {}),
      restartRequired: checkRestart(installed.plugins, requests, now),
      canRollback: installed.canRollback,
      overridden,
    };
  });

  const requireEditable = (kind: PluginKind) =>
    overridden[kind]
      ? Effect.fail(
          fail(
            `The ${kind === "provider" ? "T3CODE_PROVIDER_PLUGINS" : "T3CODE_FEATURE_PLUGINS"} variable chooses these plugins on this server, so they cannot be changed here.`,
          ),
        )
      : Effect.void;

  const requireInstalled = Effect.fn("PluginCatalog.requireInstalled")(function* (
    pluginId: string,
  ) {
    const matches = (yield* readInstalled()).plugins.filter((item) => item.pluginId === pluginId);
    const [plugin] = matches;
    if (!plugin) return yield* fail(`Plugin '${pluginId}' is not installed.`);
    if (matches.length > 1) {
      return yield* fail(
        `A provider plugin and an app plugin named '${pluginId}' are both installed. Use the t3 plugins command to change one.`,
      );
    }
    yield* requireEditable(plugin.kind);
    return plugin;
  });

  const install = Effect.fn("PluginCatalog.install")(function* (
    registryId: string,
    pluginId: string,
  ) {
    const [registry] = yield* registries.read({ id: registryId });
    if (!registry) return yield* fail("This source is not in the list.");
    const { status, plugins } = registry;
    if (!status.enabled) return yield* fail(`Turn on ${status.name} to install from it.`);
    const entry = plugins.find((item) => item.pluginId === pluginId);
    if (!entry) {
      return yield* fail(
        status.problem === undefined
          ? `${status.name} does not list '${pluginId}'.`
          : `Could not find '${pluginId}' in ${status.name}. ${status.problem}`,
      );
    }
    if (entry.problem !== undefined) return yield* fail(entry.problem);
    yield* requireEditable(entry.kind);
    const [records, installed, sources] = yield* Effect.all([
      registries.installs,
      readInstalled(),
      registries.read(),
    ]);
    const current = installed.plugins.find((item) => item.pluginId === pluginId);
    if (current && current.kind !== entry.kind) {
      return yield* fail(
        `Another kind of plugin named '${pluginId}' is installed. Uninstall it first.`,
      );
    }
    const record = current && recordOf(records, current);
    const origin = current && originOf(current, record, sources);
    // The record also covers a registry that was removed since.
    if (record ? record.registryUrl !== status.url : origin && origin.status.id !== registryId) {
      return yield* fail(
        `${entry.title} was installed from ${origin?.status.name ?? record?.registryName}. Uninstall it before you install it from ${status.name}.`,
      );
    }
    const { url, sha256 } = entry;
    const expected = {
      ...entry,
      keepDisabled: current?.enabled === false,
      firstInstall: current === undefined,
      // What was allowed for one source is not for another, nor for files whose source is a guess.
      changesSource:
        !record ||
        !isCertainRecord(record) ||
        releaseSource(record) !== releaseSource({ ...entry, registryUrl: status.url }),
      registry: {
        registryUrl: status.url,
        registryName: status.name,
        ...(entry.publisher === undefined ? {} : { publisher: entry.publisher }),
      },
    };
    const installer: Effect.Effect<unknown, ProviderInstallationError> =
      entry.kind === "provider"
        ? providers.addPinned(url, sha256, expected)
        : isCompanionRelease(entry)
          ? features.enable(url, sha256, expected)
          : features.add(url, sha256, expected);
    const source = {
      kind: entry.kind,
      pluginId,
      releaseId: entry.releaseId,
      sha256,
      registryUrl: status.url,
      registryName: status.name,
      ...PluginRegistries.presentation(entry),
    };
    const isPending = (item: InstallRecord) => item.artifact === undefined;
    yield* registries.saveInstalls((saved) => [
      ...saved,
      { ...source, ...(current?.artifact === undefined ? {} : { replaces: current.artifact }) },
    ]);
    yield* installer.pipe(
      Effect.tapError(() =>
        registries
          .saveInstalls((saved) => saved.filter((item) => !isPending(item)))
          .pipe(Effect.ignore),
      ),
      Effect.mapError(
        ({ problem, cause }) =>
          new ProviderInstallationError({
            problem: `${entry.title} was not installed. ${problem}`,
            cause,
          }),
      ),
    );
    const artifact = (yield* readInstalled()).plugins.find(
      (item) => item.pluginId === pluginId && item.kind === entry.kind,
    )?.artifact;
    if (artifact === undefined) return;
    // The plugin is installed by now, and the pending record already names its source.
    yield* registries
      .saveInstalls((saved) => [
        ...saved.filter(
          (item) =>
            !isPending(item) &&
            (item.kind !== entry.kind || item.pluginId !== pluginId || item.artifact !== artifact),
        ),
        { ...source, artifact },
      ])
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not save where a plugin was installed from.", { cause }),
        ),
      );
  });

  /** An install that crashed left a record without files. Ties it to them while they are still the active ones. */
  const settleInstalls = Effect.fn("PluginCatalog.settleInstalls")(
    function* () {
      const records = yield* registries.installs;
      if (records.every(({ artifact }) => artifact !== undefined)) return;
      const settled = (yield* readInstalled()).plugins.flatMap((plugin) => {
        const record = recordOf(records, plugin);
        if (!record || record.artifact !== undefined || plugin.artifact === undefined) return [];
        const { replaces: _, ...source } = record;
        return [{ ...source, artifact: plugin.artifact, restored: true as const }];
      });
      yield* registries.saveInstalls((saved) => [
        ...saved.filter(({ artifact }) => artifact !== undefined),
        ...settled,
      ]);
    },
    Effect.catch((cause) =>
      Effect.logWarning("Could not finish an interrupted install record.", { cause }),
    ),
  );

  // An install decides from what is installed, so nothing may change that until it finishes. The
  // file lock covers the CLI, which changes the same selection from another process.
  const exclusive: PluginCatalog["Service"]["exclusive"] = (change) =>
    holdPluginChangeLock(stateDir).pipe(
      Effect.provideService(Path.Path, path),
      Effect.andThen(settleInstalls()),
      Effect.andThen(change),
      Effect.scoped,
      changes.withPermits(1),
    );

  const exclusiveWithNotice: PluginCatalog["Service"]["exclusiveWithNotice"] = (change) =>
    exclusive(
      featureInstallationRoot(stateDir).pipe(
        Effect.flatMap((root) => IntelligencePlugins.withClearedNotice(root, change)),
        Effect.provide(files),
      ),
    );

  // Another client or the CLI can change either side of a rollback while the dialog is open.
  const rollbackRevision = Effect.fn("PluginCatalog.rollbackRevision")(function* (
    kind: PluginKind,
  ) {
    const activation =
      kind === "provider"
        ? yield* readProviderActivation(yield* providerInstallationRoot(stateDir))
        : yield* readFeatureActivation(yield* featureInstallationRoot(stateDir));
    return canonicalJsonDigest(activation);
  }, Effect.provide(files));

  const rollbackTarget = Effect.fn("PluginCatalog.rollbackTarget")(function* (kind: PluginKind) {
    yield* requireEditable(kind);
    const revision = yield* rollbackRevision(kind);
    const {
      plugins,
      savedComposer: { selectedEditor, selectedReplacement },
    } = yield* readInstalled(kind);
    if (!plugins.length) return yield* fail("There is no earlier setup to go back to.");
    const records = yield* registries.installs;
    return {
      revision,
      plugins: plugins.map((plugin) => {
        const digest = recordOf(records, plugin)?.sha256 ?? plugin.artifact;
        return {
          pluginId: plugin.pluginId,
          releaseId: plugin.releaseId,
          enabled: plugin.enabled,
          ...(digest ? { digest } : {}),
        };
      }),
      ...(selectedEditor ? { selectedEditor } : {}),
      ...(selectedReplacement ? { selectedReplacement } : {}),
    };
  });

  const applyPlugin = Effect.fn("PluginCatalog.applyPlugin")(function* (
    input: PluginChange,
    revoke?: Effect.Effect<void, ProviderInstallationError>,
  ) {
    switch (input.action) {
      case "install":
        return yield* install(input.registryId, input.pluginId);
      case "addUrl":
        yield* requireEditable("provider");
        yield* providers.add(input.url);
        return;
      case "enable": {
        const { kind, pluginId } = yield* requireInstalled(input.pluginId);
        yield* kind === "provider"
          ? providers.enable(pluginId)
          : features.enableInstalled(pluginId);
        return;
      }
      case "allowAccounts":
        yield* requireEditable("provider");
        yield* providers.allowAccounts(input);
        return;
      case "disable": {
        const { kind, pluginId } = yield* requireInstalled(input.pluginId);
        if (revoke) yield* revoke;
        yield* kind === "provider" ? providers.disable(pluginId) : features.disable(pluginId);
        return;
      }
      case "uninstall": {
        const { kind, pluginId } = yield* requireInstalled(input.pluginId);
        if (revoke) yield* revoke;
        yield* kind === "provider" ? providers.uninstall(pluginId) : features.uninstall(pluginId);
        yield* registries
          .saveInstalls((saved) =>
            saved.filter((item) => item.kind !== kind || item.pluginId !== pluginId),
          )
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not forget where a plugin was installed from.", { cause }),
            ),
          );
        return;
      }
      case "rollback":
        yield* requireEditable(input.kind);
        if (
          input.revision !== undefined &&
          input.revision !== (yield* rollbackRevision(input.kind))
        ) {
          return yield* fail(
            "Your plugins changed in the meantime. Select Roll back again to review the change.",
          );
        }
        yield* input.kind === "provider"
          ? providers.rollback()
          : features.manageCompanions({ action: "rollback" }, revoke);
        return;
      case "resetInvalidIntelligence":
      case "setIntelligencePlugin":
        yield* requireEditable("feature");
        yield* features.selectIntelligence(input);
        return;
      case "setComposerEditor":
        yield* requireEditable("feature");
        yield* features.selectEditor(input.id ?? undefined);
        return;
      case "setComposerFooter":
        yield* requireEditable("feature");
        yield* features.selectFooter(input.id ?? undefined);
        return;
    }
  });

  const change: PluginCatalog["Service"]["change"] = Effect.fn("PluginCatalog.change")(function* (
    input,
    options = {},
  ) {
    yield* Effect.annotateCurrentSpan({ "plugins.action": input.action });
    const { settings, beforeChange = (_, apply) => apply() } = options;
    const listed = list(settings ? { settings } : {});
    switch (input.action) {
      case "previewRollback": {
        const rollback = yield* rollbackTarget(input.kind);
        return { ...(yield* listed), rollback };
      }
      case "previewRegistry": {
        const preview = yield* registries.preview(input.url);
        return { ...(yield* listed), preview };
      }
      case "addRegistry":
        yield* registries.add(input.url);
        break;
      case "removeRegistry":
        yield* registries.remove(input.id);
        break;
      case "setRegistryEnabled":
        yield* registries.setEnabled(input.id, input.enabled);
        break;
      case "setIntelligencePlugin":
        yield* exclusive(beforeChange(input, (revoke) => applyPlugin(input, revoke)));
        break;
      default: {
        const { notice } = yield* exclusiveWithNotice(
          beforeChange(input, (revoke) => applyPlugin(input, revoke)),
        );
        return { ...(yield* listed), ...(notice && { notice }) };
      }
    }
    return yield* listed;
  });

  return PluginCatalog.of({ list, change, exclusive, exclusiveWithNotice });
});

export const layer = (stateDir: string, running: Parameters<typeof make>[1] = {}) =>
  Layer.effect(PluginCatalog, make(stateDir, running)).pipe(
    Layer.provide(PluginRegistries.layer(stateDir)),
  );
