import type { McpServerName, McpServerProjectOverride } from "@t3tools/contracts/agentTools";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProjectScript } from "@t3tools/contracts/project";
import {
  PROVIDER_PREPARATION_ENV,
  isProviderPreparationVariable,
  type ProviderInstanceConfig,
  type ProviderInstanceMutation,
  defaultInstanceIdForDriver,
  isProviderDriverKind,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { SecretReference, SecretProviderId } from "@t3tools/contracts/secretReference";
import type { SettingsRejectedIssue } from "@t3tools/contracts/server";
import {
  DEFAULT_SERVER_SETTINGS,
  keepUnknownOverrideKeys,
  ProjectSettingsOverrides,
  resolveProviderInstanceEnabled,
  ResponseStreamingMode,
  ServerSettings,
  ServerSettingsError,
  type ServerSettingsPatch,
  type SettingsFileFault,
  globalIdleCompaction,
  withIdleCompaction,
} from "@t3tools/contracts/settings";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { ThreadPolicyDefaultSelection } from "@t3tools/contracts/threadPolicy";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Equal from "effect/Equal";
import * as Effect from "effect/Effect";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { redactConfiguredUrl } from "@t3tools/shared/httpObservability";
import { resolveSymlinkTarget } from "@t3tools/shared/symlink";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import * as ServerConfig from "./config.ts";
import { type DeepPartial, deepMerge } from "@t3tools/shared/Struct";
import { fromJsonStringPretty, fromLenientJson } from "@t3tools/shared/schemaJson";
import {
  applyServerSettingsPatch,
  changesThreadPolicyDefaults,
  setProjectMcpServer,
  deriveLegacyProjectOverrides,
  fallbackTextGenerationModelSelection,
  isModelSelectionProviderEnabled,
} from "@t3tools/shared/serverSettings";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as SecretProviderCatalog from "./secrets/SecretProviderCatalog.ts";
import {
  prepareSecretProviderPatch,
  publicSecretProviderConfigs,
} from "./secrets/secretProviderSettings.ts";
import { makeSettingsFileFault } from "./settingsFileFault.ts";
import { watchDirectoryReplacements } from "./watchDirectoryReplacements.ts";
import {
  readSecretFieldValues,
  sourceControlHostSecretName,
} from "./sourceControl/sourceControlHostSecrets.ts";
import {
  forgetMissingMcpServerSecrets,
  materializeMcpServerSecrets,
  mcpServerSecretNames,
  planMcpServerSecrets,
  redactMcpServerSecrets,
} from "./mcpServerSecrets.ts";

import {
  mapSettingsSecrets,
  mapSettingsSecretValues,
  withoutRemovedSecretProviderReferences,
  withoutRedirectedSecrets,
  SECRET_REDACTED,
  type SettingsSecret,
} from "./settingsSecrets.ts";

export {
  resolveReviewGuideModelSelection,
  resolveSourceControlWriterModelSelection,
} from "@t3tools/shared/serverSettings";

const encodeServerSettings = Schema.encodeEffect(ServerSettings);
// Offline commands can save settings before the first launch migrates installed plugins.
// Preserve their retired fields on disk only. The installer owns their removal.
const StoredServerSettings = Schema.Struct({
  ...ServerSettings.fields,
  cliProxy: Schema.optionalKey(Schema.Unknown),
  pstackEnabled: Schema.optionalKey(Schema.Boolean),
});
const encodeSparseServerSettings = Schema.encodeUnknownEffect(StoredServerSettings);
const encodeServerSettingsJson = Schema.encodeUnknownEffect(
  fromJsonStringPretty(StoredServerSettings),
);
const encodeUnknownJson = Schema.encodeUnknownEffect(fromJsonStringPretty(Schema.Unknown));
const decodeServerSettings = Schema.decodeUnknownEffect(ServerSettings);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// Conflicting flags resolve to false to preserve user disables.
const normalizeProviderInstances = (settings: ServerSettings): ServerSettings => {
  let changed = false;
  const providerInstances: Record<string, ProviderInstanceConfig> = {};
  for (const [instanceId, saved] of Object.entries(settings.providerInstances)) {
    const instance = retireNativeRoute(saved);
    changed ||= instance !== saved;
    const config = instance.config;
    // Leave malformed flags for driver schema validation rather than silently repairing them.
    if (
      config === null ||
      typeof config !== "object" ||
      Array.isArray(config) ||
      typeof (config as { readonly enabled?: unknown }).enabled !== "boolean"
    ) {
      providerInstances[instanceId] = instance;
      continue;
    }
    const { enabled: configEnabled, ...restConfig } = config as Record<string, unknown> & {
      readonly enabled: boolean;
    };
    const resolved =
      instance.enabled === false || configEnabled === false
        ? false
        : (instance.enabled ?? configEnabled);
    changed = true;
    providerInstances[instanceId] = {
      ...instance,
      enabled: resolved,
      config: restConfig,
    } satisfies ProviderInstanceConfig;
  }
  if (!changed) {
    return settings;
  }
  return {
    ...settings,
    providerInstances: providerInstances as ServerSettings["providerInstances"],
  };
};

// Older builds named these providers "Cursor" and "Grok". The flag is saved with the next write,
// so the rename happens once and users can pick those names again.
function migrateProviderDisplayNames(settings: ServerSettings): ServerSettings {
  if (settings.providerDisplayNamesMigrated) return settings;
  const providerInstances = Object.fromEntries(
    Object.entries(settings.providerInstances).map(([instanceId, instance]) => [
      instanceId,
      (instance.driver === "cursor" && instance.displayName === "Cursor") ||
      (instance.driver === "grok" && instance.displayName === "Grok")
        ? {
            ...instance,
            displayName: PROVIDER_DISPLAY_NAMES[instance.driver] ?? instance.displayName,
          }
        : instance,
    ]),
  );
  return { ...settings, providerInstances, providerDisplayNamesMigrated: true };
}

const normalizeServerSettings = (
  settings: ServerSettings,
): Effect.Effect<ServerSettings, ServerSettingsError> =>
  encodeServerSettings(settings).pipe(
    Effect.flatMap(decodeServerSettings),
    Effect.map(normalizeProviderInstances),
    Effect.map((next) => withIdleCompaction(next, globalIdleCompaction(next))),
    Effect.map((next) => ({ ...next, ...deriveLegacyProjectOverrides(next) })),
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath: "<memory>",
          operation: "normalize",
          cause,
        }),
    ),
  );

export interface SettingsClient {
  readonly secretReferences: boolean;
  readonly httpUsageLimitSources?: boolean;
}

export function redactServerSettingsForClient(
  settings: ServerSettings,
  client: SettingsClient,
  catalog: typeof SecretProviderCatalog.SecretProviderCatalog.Service = SecretProviderCatalog.SecretProviderCatalog.defaultValue(),
): ServerSettings {
  const redacted = mapSettingsSecrets(settings, (secret) =>
    secret.sensitive
      ? { value: "", redacted: secret.redacted || secret.value.length > 0 }
      : { value: secret.value, redacted: false },
  );
  // Older clients decode secret fields as strings and fail on a reference, so they see a saved secret.
  const shaped = client.secretReferences
    ? redacted
    : mapSettingsSecretValues(redacted, (value) =>
        isSecretReference(value) ? SECRET_REDACTED : value,
      );
  return redactMcpServerSecrets({
    ...shaped,
    observability: mapObservabilityUrls(shaped.observability, redactConfiguredUrl),
    secretProviders: publicSecretProviderConfigs(shaped.secretProviders, catalog),
    // Older clients decode only "cliproxy" sources and reject the whole settings payload otherwise.
    usageLimitSources: client.httpUsageLimitSources
      ? shaped.usageLimitSources
      : Object.fromEntries(
          Object.entries(shaped.usageLimitSources).filter(
            ([, source]) => source.kind === "cliproxy",
          ),
        ),
  });
}

const mapObservabilityUrls = (
  observability: ServerSettings["observability"],
  f: (url: string, key: keyof ServerSettings["observability"]) => string,
): ServerSettings["observability"] => ({
  otlpTracesUrl: f(observability.otlpTracesUrl, "otlpTracesUrl"),
  otlpMetricsUrl: f(observability.otlpMetricsUrl, "otlpMetricsUrl"),
  otlpLogsUrl: f(observability.otlpLogsUrl, "otlpLogsUrl"),
});

/** A client shown a saved OTLP URL redacted can send that form back; it keeps the saved URL. */
function withEchoedObservabilityUrls(
  current: ServerSettings,
  next: ServerSettings,
): ServerSettings {
  return {
    ...next,
    observability: mapObservabilityUrls(next.observability, (url, key) => {
      const saved = current.observability[key];
      return url !== saved && url === redactConfiguredUrl(saved) ? saved : url;
    }),
  };
}

/** A client shown a reference as a saved secret sends that marker back; it keeps the reference. */
function withEchoedSecretReferences(current: ServerSettings, next: ServerSettings): ServerSettings {
  const references = new Map<string, SecretReference>();
  mapSettingsSecretValues(current, (value, secretName) => {
    if (isSecretReference(value)) references.set(secretName, value);
    return value;
  });
  if (references.size === 0) return next;
  return mapSettingsSecretValues(next, (value, secretName) =>
    value === SECRET_REDACTED ? (references.get(secretName) ?? value) : value,
  );
}

const RETIRED_INSTANCE_ID =
  /^(?:pool_(codex|claudeAgent)|inference_(codex|claudeAgent)_[0-9a-f]{16})$/;
/** Saved-data upgrades only. Nothing resolves a provider through this at runtime. */
const retiredInstanceSuccessor = (instanceId: string) => {
  const match = RETIRED_INSTANCE_ID.exec(instanceId);
  return match === null ? undefined : (match[1] ?? match[2]);
};

function retireInstanceReferences(value: unknown): unknown {
  if (Array.isArray(value)) {
    const next = value.map(retireInstanceReferences);
    return next.some((entry, index) => entry !== value[index]) ? next : value;
  }
  if (typeof value !== "object" || value === null) return value;
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const successor = retiredInstanceSuccessor(key);
    if (successor !== undefined) {
      changed = true;
      // The successor's own entry wins. A retired entry only fills a gap.
      if (successor in value) continue;
    }
    const reference =
      (key === "instanceId" || key === "provider") && typeof entry === "string"
        ? retiredInstanceSuccessor(entry)
        : undefined;
    const nextEntry = reference ?? retireInstanceReferences(entry);
    changed ||= nextEntry !== entry;
    next[successor ?? key] = nextEntry;
  }
  return changed ? next : value;
}

/**
 * Account pools and per-host route instances became a mode of the driver's default instance.
 * Drops the old instances and points saved model choices at the default one.
 */
function retireInferenceRouteInstances(settings: ServerSettings): {
  readonly settings: ServerSettings;
  readonly dropped: ServerSettings["providerInstances"];
} {
  const { providerInstances: current, ...rest } = settings;
  const entries = Object.entries(current);
  const kept = entries.filter(([id]) => retiredInstanceSuccessor(id) === undefined);
  const dropped = entries.filter(([id]) => retiredInstanceSuccessor(id) !== undefined);
  const retired = retireInstanceReferences(rest);
  return retired === rest && dropped.length === 0
    ? { settings, dropped: {} }
    : {
        settings: {
          ...(retired as typeof rest),
          providerInstances: Object.fromEntries(kept),
        } as ServerSettings,
        dropped: Object.fromEntries(dropped) as ServerSettings["providerInstances"],
      };
}

export function applyProviderInstanceMutation(
  settings: ServerSettings,
  mutation: ProviderInstanceMutation,
): ServerSettings {
  const providerInstances = { ...settings.providerInstances };
  if (mutation.operation === "upsert" || mutation.operation === "create") {
    providerInstances[mutation.instanceId] = mutation.instance;
    return { ...settings, providerInstances };
  }
  const driver = providerInstances[mutation.instanceId]?.driver;
  delete providerInstances[mutation.instanceId];
  // Resetting a built-in default keeps its per-project switches; a custom id may be reused.
  if (driver === undefined || mutation.instanceId === defaultInstanceIdForDriver(driver)) {
    return { ...settings, providerInstances };
  }
  // A new instance given the same id must not inherit anything that named the removed one.
  const names = (selection: ModelSelection | null | undefined) =>
    selection?.instanceId === mutation.instanceId;
  const projectSettingsOverrides = { ...settings.projectSettingsOverrides };
  for (const [projectId, entry] of Object.entries(settings.projectSettingsOverrides)) {
    if (entry === undefined) continue;
    const next = { ...entry };
    if (next.providerInstances?.[mutation.instanceId] !== undefined) {
      const { [mutation.instanceId]: _removed, ...others } = next.providerInstances;
      next.providerInstances = others;
    }
    for (const key of PROJECT_MODEL_SELECTION_KEYS) {
      if (names(next[key])) delete next[key];
    }
    projectSettingsOverrides[ProjectId.make(projectId)] = next;
  }
  const { [mutation.instanceId]: _preferences, ...providerModelPreferences } =
    settings.providerModelPreferences ?? {};
  const cleared = Object.fromEntries(
    NULLABLE_MODEL_SELECTION_KEYS.flatMap((key) => (names(settings[key]) ? [[key, null]] : [])),
  );
  return {
    ...settings,
    ...cleared,
    providerInstances,
    projectSettingsOverrides,
    favorites:
      settings.favorites?.filter((favorite) => favorite.provider !== mutation.instanceId) ?? null,
    providerModelPreferences:
      settings.providerModelPreferences === null ? null : providerModelPreferences,
    textGenerationModelSelection: names(settings.textGenerationModelSelection)
      ? DEFAULT_SERVER_SETTINGS.textGenerationModelSelection
      : settings.textGenerationModelSelection,
  };
}

const NULLABLE_MODEL_SELECTION_KEYS = [
  "defaultModelSelection",
  "fallbackModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "speechPostProcessingModelSelection",
] as const satisfies ReadonlyArray<keyof ServerSettings>;

const PROJECT_MODEL_SELECTION_KEYS = [
  "defaultModelSelection",
  "textGenerationModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
] as const satisfies ReadonlyArray<keyof ProjectSettingsOverrides>;
function ensureProviderInstanceMutationAllowed(
  settings: ServerSettings,
  mutation: ProviderInstanceMutation,
  settingsPath: string,
): Effect.Effect<void, ServerSettingsError> {
  if (
    mutation.operation === "create" &&
    Object.hasOwn(settings.providerInstances, mutation.instanceId)
  ) {
    return Effect.fail(
      new ServerSettingsError({
        settingsPath,
        operation: "create-provider-instance",
        providerInstanceId: mutation.instanceId,
      }),
    );
  }
  return Effect.void;
}

interface SecretUseSelection {
  /** Absent when the value was typed, so only the requester and project can invalidate it. */
  readonly secretProviderId?: SecretProviderId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly projectId: ProjectId;
}

interface SecretUseWriteIntent {
  readonly patch: ServerSettingsPatch;
  readonly mutation?: ProviderInstanceMutation | undefined;
}

// Revisions belong to committed configuration, not decoded object identity. Equal reloads and
// unrelated MCP writes preserve approvals; a relevant replacement can never restore an old fence.
const makeSecretUseRevisions = () => {
  let generation = 0;
  type Entry = { readonly value: unknown; readonly revision: number };
  const providers = new Map<string, Entry>();
  const requesters = new Map<string, Entry>();
  const projects = new Map<string, Entry>();
  const observeMap = (
    entries: Map<string, Entry>,
    next: Readonly<Record<string, unknown>>,
    replaced: ReadonlySet<string>,
  ) => {
    for (const key of new Set([...entries.keys(), ...Object.keys(next), ...replaced])) {
      const value = Object.hasOwn(next, key) ? next[key] : undefined;
      if (replaced.has(key) || !Equal.equals(entries.get(key)?.value, value)) {
        entries.set(key, { value, revision: ++generation });
      }
    }
  };
  return {
    observe(settings: ServerSettings, intent?: SecretUseWriteIntent) {
      observeMap(
        providers,
        Object.fromEntries(
          Object.entries(settings.secretProviders).map(([id, entry]) => [
            id,
            { kind: entry.kind, config: entry.config },
          ]),
        ),
        new Set(
          Object.entries(intent?.patch.secretProviders ?? {}).flatMap(([id, entry]) =>
            entry === null || Object.hasOwn(entry, "config") ? [id] : [],
          ),
        ),
      );
      observeMap(
        requesters,
        settings.providerInstances,
        new Set([
          ...Object.keys(intent?.patch.providerInstances ?? {}),
          ...(intent?.mutation === undefined ? [] : [intent.mutation.instanceId]),
        ]),
      );
      observeMap(
        projects,
        Object.fromEntries(
          Object.entries(settings.projectSettingsOverrides).map(([id, entry]) => [
            id,
            entry.providerInstances,
          ]),
        ),
        new Set(
          Object.entries(intent?.patch.projectSettingsOverrides ?? {}).flatMap(([id, entry]) =>
            entry === null || Object.hasOwn(entry, "providerInstances") ? [id] : [],
          ),
        ),
      );
    },
    revision(selection: SecretUseSelection) {
      return [
        selection.secretProviderId === undefined
          ? 0
          : (providers.get(selection.secretProviderId)?.revision ?? 0),
        requesters.get(selection.providerInstanceId)?.revision ?? 0,
        projects.get(selection.projectId)?.revision ?? 0,
      ].join(":");
    },
  };
};

/** Names the setting at fault but never its value, which can hold a secret. */
export class ThreadPolicyDefaultError extends Schema.TaggedError<ThreadPolicyDefaultError>()(
  "ThreadPolicyDefaultError",
  {
    problem: Schema.Literals(["unreadable", "not-an-object", "invalid-setting"]),
    setting: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    const unknownPolicy =
      "T3 Code cannot tell which thread policy to use for new threads in this project";
    if (this.problem === "unreadable")
      return `T3 Code could not read settings.json, so ${unknownPolicy}. On the computer running T3 Code, check that the file can be opened, then try again.`;
    const [fault, fix] =
      this.setting === undefined
        ? ["it is not a valid JSON object", "fix the file"]
        : [`${this.setting} is not valid`, "correct that setting"];
    return `settings.json was rejected because ${fault}, so ${unknownPolicy}. On the computer running T3 Code, ${fix}, then try again. Running "t3 doctor" there shows where the file is.`;
  }
}

export class ServerSettingsService extends Context.Service<
  ServerSettingsService,
  {
    readonly start: Effect.Effect<void, ServerSettingsError>;

    readonly ready: Effect.Effect<void, ServerSettingsError>;

    /** The administrator's policy as clients see it; absent when unmanaged. */
    readonly managedPolicy?: ManagedPolicySummary | undefined;

    readonly getSettings: Effect.Effect<ServerSettings, ServerSettingsError>;
    /** Only a fully materialized, still cached snapshot is safe for synchronous publication. */
    readonly currentSettings?: () => ServerSettings | undefined;

    /**
     * The policy new threads in a project inherit. Still answers while the settings file is
     * rejected, and fails only when the file cannot say whether a policy was chosen.
     */
    readonly getThreadPolicyDefault: (
      projectId: ProjectId | null,
    ) => Effect.Effect<ThreadPolicyDefaultSelection, ThreadPolicyDefaultError>;

    /** Host-only approval fence, read with the corresponding committed settings under the write lock. */
    readonly getSecretUseSnapshot: (
      selection: SecretUseSelection,
    ) => Effect.Effect<
      { readonly settings: ServerSettings; readonly revision: string },
      ServerSettingsError
    >;

    /** `allowThreadPolicyDefaultChanges: false` refuses a write that changes a thread policy default. */
    readonly updateSettings: (
      patch: ServerSettingsPatch,
      options?: {
        readonly allowThreadPolicyDefaultChanges?: boolean;
        /** Checked against the latest settings under the write lock; false writes nothing. */
        readonly guard?: (current: ServerSettings) => boolean;
      },
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;

    readonly updateProviderInstance: (
      mutation: ProviderInstanceMutation,
      patch?: ServerSettingsPatch,
      options?: { readonly allowThreadPolicyDefaultChanges?: boolean },
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;

    /** One MCP server in a project's overrides, set on the latest settings so no other change is lost. */
    readonly updateProjectMcpServer: (
      projectId: ProjectId,
      name: McpServerName,
      server: McpServerProjectOverride | null,
    ) => Effect.Effect<ServerSettings, ServerSettingsError>;

    /** Set while the settings file is rejected and `getSettings` answers with defaults. */
    readonly getFileIssue: Effect.Effect<SettingsRejectedIssue | undefined>;

    /** `requireDecoded` fails where reads give defaults or leave out an instance with a bad key. */
    readonly withSettingsSnapshot: <A, E, R>(
      use: (settings: ServerSettings) => Effect.Effect<A, E, R>,
      options?: { readonly requireDecoded?: boolean },
    ) => Effect.Effect<A, E | ServerSettingsError, R>;

    readonly streamChanges: Stream.Stream<ServerSettings>;

    /** Host-only checks at publication. A later save cannot undo the first refusal. */
    readonly watchForWithdrawal: <E>(
      check: (settings: ServerSettings) => E | undefined,
    ) => Effect.Effect<Deferred.Deferred<never, E>, never, Scope.Scope>;

    /** Subscribe before reading a snapshot to retain changes before lazy stream startup. */
    readonly subscribeChanges: Effect.Effect<Stream.Stream<ServerSettings>, never, Scope.Scope>;
  }
>()("t3/serverSettings/ServerSettingsService") {
  static readonly layerTest = (
    overrides: DeepPartial<ServerSettings> = {},
    managedPolicy?: ManagedPolicySummary,
  ) => layerTest(overrides, managedPolicy);
}

// Compared under the write lock, so a reset that reveals an inherited policy counts as a change.
const refuseThreadPolicyDefaultChange = (
  current: ServerSettings,
  next: ServerSettings,
  settingsPath: string,
  options?: { readonly allowThreadPolicyDefaultChanges?: boolean },
) =>
  options?.allowThreadPolicyDefaultChanges === false && changesThreadPolicyDefaults(current, next)
    ? Effect.fail(
        new ServerSettingsError({ settingsPath, operation: "write-thread-policy-default" }),
      )
    : Effect.void;

const makeSettingsChanges = Effect.gen(function* () {
  const changesPubSub = yield* PubSub.unbounded<ServerSettings>();
  const observers = new Set<(settings: ServerSettings) => void>();
  const watchForWithdrawal = Effect.fn("serverSettings.watchForWithdrawal")(function* <E>(
    check: (settings: ServerSettings) => E | undefined,
  ) {
    const withdrawn = yield* Deferred.make<never, E>();
    const observe = (settings: ServerSettings) => {
      if (Deferred.isDoneUnsafe(withdrawn)) return;
      try {
        const error = check(settings);
        if (error !== undefined) Deferred.doneUnsafe(withdrawn, Effect.fail(error));
      } catch (cause) {
        // Fail the guarded operation without interrupting the settings write or other observers.
        Deferred.doneUnsafe(withdrawn, Effect.die(cause));
      }
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => observers.add(observe)),
      () => Effect.sync(() => observers.delete(observe)),
    );
    return withdrawn;
  });
  const emitChange = (settings: ServerSettings) =>
    Effect.suspend(() => {
      for (const observe of observers) observe(settings);
      return PubSub.publish(changesPubSub, settings).pipe(Effect.asVoid);
    });
  return {
    emitChange,
    changes: {
      watchForWithdrawal,
      streamChanges: Stream.fromPubSub(changesPubSub),
      subscribeChanges: PubSub.subscribe(changesPubSub).pipe(
        Effect.map((subscription) => Stream.fromSubscription(subscription)),
      ),
    },
  };
});

const makeTest = Effect.fn("serverSettings.makeTest")(function* (
  overrides: DeepPartial<ServerSettings> = {},
  managedPolicy?: ManagedPolicySummary,
) {
  const { automaticGitFetchInterval, providerHealthRefreshInterval, ...overridesForMerge } =
    overrides;
  const merged = deepMerge(DEFAULT_SERVER_SETTINGS, overridesForMerge);
  const initialSettings = yield* normalizeServerSettings({
    ...merged,
    ...(automaticGitFetchInterval !== undefined
      ? { automaticGitFetchInterval: automaticGitFetchInterval as Duration.Duration }
      : {}),
    ...(providerHealthRefreshInterval !== undefined
      ? { providerHealthRefreshInterval: providerHealthRefreshInterval as Duration.Duration }
      : {}),
  });
  const secretUseRevisions = makeSecretUseRevisions();
  secretUseRevisions.observe(resolveTextGenerationProvider(initialSettings));
  const currentSettingsRef = yield* Ref.make<ServerSettings>(initialSettings);
  const { changes, emitChange } = yield* makeSettingsChanges;
  const writeSemaphore = yield* Semaphore.make(1);
  const getSettings = Ref.get(currentSettingsRef).pipe(Effect.map(resolveTextGenerationProvider));

  const updateTestSettings = (
    update: (current: ServerSettings) => Effect.Effect<ServerSettings, ServerSettingsError>,
    options?: {
      readonly allowThreadPolicyDefaultChanges?: boolean;
      readonly guard?: (current: ServerSettings) => boolean;
    },
    intent?: SecretUseWriteIntent,
  ): Effect.Effect<ServerSettings, ServerSettingsError> =>
    writeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(currentSettingsRef);
        if (options?.guard && !options.guard(current))
          return resolveTextGenerationProvider(current);
        const next = yield* update(current).pipe(
          Effect.flatMap(normalizeServerSettings),
          Effect.tap((settings) =>
            refuseThreadPolicyDefaultChange(current, settings, "test settings", options),
          ),
        );
        yield* Ref.set(currentSettingsRef, next);
        const resolved = resolveTextGenerationProvider(next);
        secretUseRevisions.observe(resolved, intent);
        yield* emitChange(resolved);
        return resolved;
      }),
    );

  return {
    managedPolicy,
    start: Effect.void,
    ready: Effect.void,
    getSettings,
    currentSettings: () => resolveTextGenerationProvider(Ref.getUnsafe(currentSettingsRef)),
    getThreadPolicyDefault: (projectId) =>
      getSettings.pipe(
        Effect.orDie,
        Effect.map(
          (settings) =>
            resolveProjectSettings(settings, projectId).settings.defaultThreadPolicySelection,
        ),
      ),
    getSecretUseSnapshot: (selection) =>
      writeSemaphore.withPermits(1)(
        getSettings.pipe(
          Effect.map((settings) => ({
            settings,
            revision: secretUseRevisions.revision(selection),
          })),
        ),
      ),
    updateSettings: (patch, options) =>
      updateTestSettings(
        (current) => Effect.succeed(applyServerSettingsPatch(current, patch)),
        options,
        { patch },
      ),
    updateProviderInstance: (mutation, patch = {}, options) =>
      updateTestSettings(
        (currentSettings) =>
          Effect.gen(function* () {
            yield* ensureProviderInstanceMutationAllowed(
              currentSettings,
              mutation,
              "test settings",
            );
            const patched = applyServerSettingsPatch(currentSettings, patch);
            return applyProviderInstanceMutation(patched, mutation);
          }),
        options,
        { patch, mutation },
      ),
    updateProjectMcpServer: (projectId, name, server) =>
      updateTestSettings((currentSettings) =>
        Effect.succeed(setProjectMcpServer(currentSettings, projectId, name, server)),
      ),
    getFileIssue: Effect.undefined,
    withSettingsSnapshot: (use) =>
      writeSemaphore.withPermits(1)(getSettings.pipe(Effect.flatMap(use))),
    ...changes,
  } satisfies ServerSettingsService["Service"];
});

/** Test settings; `managedPolicy` only tells consumers a policy applies, it does not lock values. */
export const layerTest = (
  overrides: DeepPartial<ServerSettings> = {},
  managedPolicy?: ManagedPolicySummary,
) => Layer.effect(ServerSettingsService, makeTest(overrides, managedPolicy));

// Accept retired token delivery only on load so one old value cannot reset all settings.
const PersistedResponseStreamingMode = Schema.Union([
  ResponseStreamingMode,
  Schema.Literal("token"),
]).pipe(
  Schema.decodeTo(
    ResponseStreamingMode,
    SchemaTransformation.transform({
      decode: (mode) => (mode === "token" ? "paragraph" : mode),
      encode: (mode) => mode,
    }),
  ),
);
const PersistedServerSettings = Schema.Struct({
  ...ServerSettings.fields,
  responseStreamingMode: PersistedResponseStreamingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("paragraph" as const)),
  ),
  projectSettingsOverrides: Schema.Record(
    ProjectId,
    keepUnknownOverrideKeys(
      Schema.Struct({
        ...ProjectSettingsOverrides.fields,
        responseStreamingMode: Schema.optionalKey(PersistedResponseStreamingMode),
      }),
    ),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
});
// Parse first and decode second, so a managed policy can fill its defaults in between.
const decodeSettingsFileJsonExit = Schema.decodeUnknownExit(fromLenientJson(Schema.Unknown));

const isSettingsRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

const retiredCliHomeEnvironment = {
  codex: [
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
    "OPENAI_BASE_URL",
    "ACCESS_TOKEN",
    "T3CODE_CODEX_LAUNCH_ARGS",
  ],
  claudeAgent: [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_CUSTOM_HEADERS",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
  ],
};

function retireNativeRoute<
  T extends {
    readonly driver?: unknown;
    readonly config?: unknown;
    readonly environment?: unknown;
  },
>(instance: T): T {
  if (
    (instance.driver !== "codex" && instance.driver !== "claudeAgent") ||
    !isSettingsRecord(instance.config) ||
    !Object.hasOwn(instance.config, "useCliProxy")
  ) {
    return instance;
  }
  const { useCliProxy, ...config } = instance.config;
  if (useCliProxy !== true) return { ...instance, config };
  const environment = instance.environment;
  if (environment !== undefined && !Array.isArray(environment)) return instance;
  return {
    ...instance,
    config,
    environment: [
      ...(environment ?? []).filter(
        (entry: unknown) =>
          !isSettingsRecord(entry) ||
          typeof entry.name !== "string" ||
          !isProviderPreparationVariable(entry.name),
      ),
      { name: PROVIDER_PREPARATION_ENV, value: "legacy-provider-route", sensitive: false },
    ],
  };
}

type RetiredCliHomePath = (driver: "codex" | "claude", instanceId: string) => string;

// The retired CLI account mode ran each instance in its own home under the state directory.
const retiredCliHomePath =
  (path: Path.Path, stateDir: string): RetiredCliHomePath =>
  (driver, instanceId) =>
    path.join(stateDir, "providers", driver, instanceId, "cli");

function retireProviderConfig(raw: unknown, retiredCliHomePath: RetiredCliHomePath) {
  const secretNames: string[] = [];
  if (!isSettingsRecord(raw) || !isSettingsRecord(raw.providerInstances)) {
    return { settings: raw, secretNames, retiredCliConfig: false };
  }
  let retiredCliConfig = false;
  const instances = Object.entries(raw.providerInstances).map(([id, saved]) => {
    if (!isSettingsRecord(saved) || !isSettingsRecord(saved.config)) return [id, saved];
    const instance = retireNativeRoute(saved);
    retiredCliConfig ||= instance !== saved;
    const config = isSettingsRecord(instance.config) ? instance.config : {};
    const supportsRetiredInference = ["codex", "claudeAgent", "pi", "opencode"].includes(
      String(instance.driver),
    );
    const retiredInferenceMode = supportsRetiredInference && config.setupMode === "inference";
    const keys = Object.keys(config);
    const retiredInferenceConfig =
      retiredInferenceMode ||
      (supportsRetiredInference && keys.some((key) => key.startsWith("inference")));
    const retiredCliProfile = Object.hasOwn(config, "shareProfile");
    const retiredCliDriver = instance.driver === "codex" || instance.driver === "claudeAgent";
    const retiredCliMode = retiredCliDriver && config.setupMode === "cli";
    if (!retiredInferenceConfig && !retiredCliMode && !retiredCliProfile) {
      return [id, instance];
    }
    if (retiredInferenceConfig) {
      const retiredInferenceKey = "inferenceKey";
      const encoded = [id, String(instance.driver), retiredInferenceKey]
        .map((part) => Buffer.from(part).toString("base64url"))
        .join("-");
      secretNames.push(`provider-config-${encoded}`);
    }
    retiredCliConfig ||= retiredCliMode || retiredCliProfile;
    const nativeConfig = { ...config };
    if (retiredInferenceConfig) {
      for (const key of keys) if (key.startsWith("inference")) delete nativeConfig[key];
    }
    if (retiredCliMode) {
      delete nativeConfig.setupMode;
      if (instance.driver === "codex") {
        nativeConfig.shadowHomePath = retiredCliHomePath("codex", id);
      } else {
        nativeConfig.homePath = retiredCliHomePath("claude", id);
      }
    }
    if (retiredCliProfile) delete nativeConfig.shareProfile;
    // Current routing kept the native settings. Older materialized routes did not record a mode.
    if (retiredInferenceMode) {
      delete nativeConfig.setupMode;
      if (
        typeof nativeConfig.homePath === "string" &&
        nativeConfig.homePath.replaceAll("\\", "/").includes("/providers/inference/")
      ) {
        delete nativeConfig.homePath;
      }
      if (
        typeof nativeConfig.launchArgs === "string" &&
        nativeConfig.launchArgs.includes('model_provider="t3proxy"')
      ) {
        delete nativeConfig.launchArgs;
      }
    }
    if (
      retiredCliMode &&
      (instance.environment === undefined || Array.isArray(instance.environment))
    ) {
      const environment: unknown[] = instance.environment ?? [];
      const saved = new Set(
        environment.flatMap((variable) =>
          isSettingsRecord(variable) && typeof variable.name === "string"
            ? [variable.name.toUpperCase()]
            : [],
        ),
      );
      return [
        id,
        {
          ...instance,
          config: nativeConfig,
          environment: [
            ...environment,
            ...retiredCliHomeEnvironment[instance.driver === "codex" ? "codex" : "claudeAgent"]
              .filter((name) => !saved.has(name))
              .map((name) => ({ name, value: "", sensitive: false })),
          ],
        },
      ];
    }
    return [id, { ...instance, config: nativeConfig }];
  });
  return {
    settings:
      secretNames.length === 0 && !retiredCliConfig
        ? raw
        : { ...raw, providerInstances: Object.fromEntries(instances) },
    secretNames,
    retiredCliConfig,
  };
}
const decodePersistedServerSettingsExit = Schema.decodeUnknownExit(PersistedServerSettings);
const decodeProviderInstanceIdExit = Schema.decodeUnknownExit(ProviderInstanceId);

/**
 * The settings on disk with the managed policy laid over them, read without the service: no
 * database, no write, no legacy migration. Only a missing file is a first run and reads as the
 * defaults. A file that exists but cannot be read or decoded may hold an opt-out, so it reads with
 * opt-in behaviour off.
 */
export const readServerSettingsFromDisk = Effect.gen(function* () {
  const { settingsPath, stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { settings: managed } = yield* ManagedPolicy.ManagedPolicy;
  const raw = yield* readSettingsFile(fs, settingsPath).pipe(Effect.option);
  if (Option.isNone(raw)) return managed.applyLocks(rejectedFileSettings(managed));
  return managed.applyLocks(
    raw.value === undefined
      ? managed.defaults
      : decodeSettingsFile(raw.value, managed, retiredCliHomePath(path, stateDir)).settings,
  );
}).pipe(Effect.withSpan("ServerSettings.readServerSettingsFromDisk"));

type ServerSettingsFileReport =
  | { readonly _tag: "Unreadable"; readonly settingsPath: string; readonly reason: string }
  | { readonly _tag: "Rejected"; readonly settingsPath: string; readonly fault: SettingsFileFault }
  | {
      readonly _tag: "SkippedProviderInstances";
      readonly settingsPath: string;
      readonly skippedProviderInstanceIds: ReadonlyArray<string>;
    };

/** Report read errors, rejected settings and skipped provider instances. A missing file is normal. */
export const readServerSettingsFileReport = Effect.gen(function* () {
  const { settingsPath, stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { settings: managed } = yield* ManagedPolicy.ManagedPolicy;
  const raw = yield* Effect.result(readSettingsFile(fs, settingsPath));
  if (raw._tag === "Failure") {
    return Option.some<ServerSettingsFileReport>({
      _tag: "Unreadable",
      settingsPath,
      reason: raw.failure.reason._tag,
    });
  }
  if (raw.success === undefined) return Option.none<ServerSettingsFileReport>();
  const { failure: fault, skippedProviderInstances } = decodeSettingsFile(
    raw.success,
    managed,
    retiredCliHomePath(path, stateDir),
  );
  if (fault !== undefined) {
    return Option.some<ServerSettingsFileReport>({ _tag: "Rejected", settingsPath, fault });
  }
  if (skippedProviderInstances.ids.length > 0) {
    return Option.some<ServerSettingsFileReport>({
      _tag: "SkippedProviderInstances",
      settingsPath,
      skippedProviderInstanceIds: skippedProviderInstances.ids,
    });
  }
  return Option.none<ServerSettingsFileReport>();
}).pipe(Effect.withSpan("ServerSettings.readServerSettingsFileReport"));

const decodeThreadPolicyDefaultExit = Schema.decodeUnknownExit(ThreadPolicyDefaultSelection);

/**
 * The policy a rejected settings file chose for a project, judged by the values that decide it, so
 * a bad value anywhere else neither hides the choice nor blocks new threads.
 */
function readRejectedThreadPolicyDefault(
  raw: string,
  managed: ManagedPolicy.ManagedPolicy["Service"]["settings"],
  projectId: ProjectId | null,
): Effect.Effect<ThreadPolicyDefaultSelection, ThreadPolicyDefaultError> {
  const parsed = decodeSettingsFileJsonExit(raw);
  const file = Exit.isSuccess(parsed) ? managed.withDefaults(parsed.value) : undefined;
  if (!isSettingsRecord(file))
    return Effect.fail(new ThreadPolicyDefaultError({ problem: "not-an-object" }));
  const invalid = (setting: string) =>
    Effect.fail(new ThreadPolicyDefaultError({ problem: "invalid-setting", setting }));

  let chosen = file.defaultThreadPolicySelection;
  let setting = "defaultThreadPolicySelection";
  const projects = file.projectSettingsOverrides;
  if (projectId !== null && projects !== undefined) {
    if (!isSettingsRecord(projects)) return invalid("projectSettingsOverrides");
    // The settings schema trims project ids too.
    const saved = Object.entries(projects).findLast(([id]) => id.trim() === projectId);
    if (saved !== undefined) {
      const [, project] = saved;
      const path = `projectSettingsOverrides.${projectId}`;
      if (!isSettingsRecord(project)) return invalid(path);
      if (project.defaultThreadPolicySelection !== undefined) {
        chosen = project.defaultThreadPolicySelection;
        setting = `${path}.defaultThreadPolicySelection`;
      }
    }
  }
  const selection = decodeThreadPolicyDefaultExit(chosen ?? null);
  return Exit.isSuccess(selection) ? Effect.succeed(selection.value) : invalid(setting);
}

const LegacyProviderSettingsJson = fromLenientJson(
  Schema.Struct({
    providers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    retiredPoolRoutes: Schema.optionalKey(Schema.Unknown),
    providerPools: Schema.optionalKey(Schema.Unknown),
    bitbucket: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    github: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);
const decodeLegacyProviderSettingsJsonExit = Schema.decodeUnknownExit(LegacyProviderSettingsJson);
const settingsFileFault = makeSettingsFileFault([
  PersistedServerSettings,
  LegacyProviderSettingsJson,
]);

/** The file's text, or undefined when there is no file. */
const readSettingsFile = (fs: FileSystem.FileSystem, settingsPath: string) =>
  fs
    .exists(settingsPath)
    .pipe(
      Effect.flatMap((exists) => (exists ? fs.readFileString(settingsPath) : Effect.undefined)),
    );

/** A rejected file may hold choices we can no longer read, so opt-in behaviour stays off. */
const rejectedFileSettings = (
  managed: ManagedPolicy.ManagedPolicy["Service"]["settings"],
): ServerSettings => ({
  ...managed.defaults,
  continueThreadsAfterServerUpdate: false,
  usageHistoryRetentionDays: "unlimited",
  deleteOldToolCalls: false,
  worktreeCleanup: null,
  storageCleanup: {
    worktreeKeepWhen: "any-local-files",
    worktreeAfterDays: null,
    worktreeSettledAfterDays: null,
    worktreeOnMerge: false,
    worktreeOnDelete: false,
    worktreeUnchanged: false,
    browserArtifactsAfterDays: null,
    logsAfterDays: null,
  },
  requireConnectDeviceApproval: true,
  enablePreviewTunnel: false,
  enableAgentBrowserAccess: false,
  defaultRuntimeMode: "approval-required",
  sidebarAutoSettleAfterDays: null,
  sidebarAutoSettleOnMerge: false,
  promptSuggestionsEnabled: false,
  telemetryTier: "off",
});

/**
 * An MCP server written the way other agents' configs and server docs write one, as
 * `{command, args, env}` or `{url, headers, oauth}`, read as T3's shape. Headers (often a login)
 * and the OAuth client secret read as sensitive: clients see them redacted, and saving the
 * redacted entry moves the value to the secret store.
 */
function readMcpServerSnippet(entry: unknown): unknown {
  if (!Predicate.isObject(entry) || "transport" in entry) return entry;
  const variables = (values: unknown, sensitive?: true) =>
    Predicate.isObject(values)
      ? Object.entries(values).map(([name, value]) => ({
          name,
          value,
          ...(sensitive && { sensitive }),
        }))
      : values;
  // Other agents' configs write `disabled`; an explicit `enabled` still wins.
  const enabled =
    "enabled" in entry
      ? { enabled: entry.enabled }
      : entry.disabled === true
        ? { enabled: false }
        : {};
  if (typeof entry.command === "string") {
    const { args, env } = entry;
    const transport = { type: "stdio", command: entry.command, args, env: variables(env) };
    return { ...enabled, transport: withoutUndefined(transport) };
  }
  // Google's docs and some editors write `serverUrl`.
  const url = typeof entry.url === "string" ? entry.url : entry.serverUrl;
  if (typeof url === "string") {
    const { oauth } = entry;
    const transport = {
      type: "http",
      url,
      headers: variables(entry.headers, true),
      oauth:
        Predicate.isObject(oauth) && typeof oauth.clientSecret === "string"
          ? { ...oauth, clientSecret: { value: oauth.clientSecret, sensitive: true } }
          : oauth,
    };
    return { ...enabled, transport: withoutUndefined(transport) };
  }
  return entry;
}

const withoutUndefined = (value: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));

function readMcpServerSnippets(file: unknown): unknown {
  if (!Predicate.isObject(file)) return file;
  const servers = (value: unknown) =>
    Predicate.isObject(value)
      ? Object.fromEntries(
          Object.entries(value).map(([name, entry]) => [name, readMcpServerSnippet(entry)]),
        )
      : value;
  const projects = file.projectSettingsOverrides;
  return withoutUndefined({
    ...file,
    mcpServers: servers(file.mcpServers),
    projectSettingsOverrides: Predicate.isObject(projects)
      ? Object.fromEntries(
          Object.entries(projects).map(([id, overrides]) => [
            id,
            Predicate.isObject(overrides) && overrides.mcpServers !== undefined
              ? { ...overrides, mcpServers: servers(overrides.mcpServers) }
              : overrides,
          ]),
        )
      : projects,
  });
}

const PROVIDER_INSTANCE_MAP_KEYS = [
  "providerInstances",
  "providerModelPreferences",
  "textGenerators",
] as const;
type ProviderInstanceMapKey = (typeof PROVIDER_INSTANCE_MAP_KEYS)[number];
type SkippedRawEntries = ReadonlyArray<readonly [string, unknown]>;

interface SkippedProviderInstances {
  readonly ids: ReadonlyArray<string>;
  readonly topLevel: ReadonlyArray<readonly [ProviderInstanceMapKey, SkippedRawEntries]>;
  readonly projectProviderInstances: ReadonlyArray<readonly [string, SkippedRawEntries]>;
}

const EMPTY_SKIPPED_PROVIDER_INSTANCES: SkippedProviderInstances = {
  ids: [],
  topLevel: [],
  projectProviderInstances: [],
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  Predicate.isObject(value) && !Array.isArray(value);

function filterValidProviderInstanceKeys(
  record: unknown,
  skippedIds: Set<string>,
): { readonly value: unknown; readonly skipped: SkippedRawEntries } {
  if (!isPlainRecord(record)) return { value: record, skipped: [] };
  const kept: Array<readonly [string, unknown]> = [];
  const skipped: Array<readonly [string, unknown]> = [];
  for (const entry of Object.entries(record)) {
    if (Exit.isSuccess(decodeProviderInstanceIdExit(entry[0]))) {
      kept.push(entry);
    } else {
      skippedIds.add(entry[0]);
      skipped.push(entry);
    }
  }
  return skipped.length === 0
    ? { value: record, skipped: [] }
    : { value: Object.fromEntries(kept), skipped };
}

/** Drops invalid `ProviderInstanceId` keys so one bad entry does not discard the whole file. */
function skipInvalidProviderInstances(file: unknown): {
  readonly file: unknown;
  readonly skipped: SkippedProviderInstances;
} {
  if (!isPlainRecord(file)) return { file, skipped: EMPTY_SKIPPED_PROVIDER_INSTANCES };
  const skippedIds = new Set<string>();
  const topLevel: Array<readonly [ProviderInstanceMapKey, SkippedRawEntries]> = [];
  const nextFile: Record<string, unknown> = { ...file };
  for (const key of PROVIDER_INSTANCE_MAP_KEYS) {
    const filtered = filterValidProviderInstanceKeys(file[key], skippedIds);
    if (filtered.skipped.length > 0) {
      nextFile[key] = filtered.value;
      topLevel.push([key, filtered.skipped]);
    }
  }
  const projectProviderInstances: Array<readonly [string, SkippedRawEntries]> = [];
  if (isPlainRecord(file.projectSettingsOverrides)) {
    const nextProjects = Object.fromEntries(
      Object.entries(file.projectSettingsOverrides).map(([projectId, overrides]) => {
        if (!isPlainRecord(overrides)) return [projectId, overrides];
        const filtered = filterValidProviderInstanceKeys(overrides.providerInstances, skippedIds);
        if (filtered.skipped.length === 0) return [projectId, overrides];
        projectProviderInstances.push([projectId, filtered.skipped]);
        return [projectId, { ...overrides, providerInstances: filtered.value }];
      }),
    );
    if (projectProviderInstances.length > 0) nextFile.projectSettingsOverrides = nextProjects;
  }
  if (skippedIds.size === 0) return { file, skipped: EMPTY_SKIPPED_PROVIDER_INSTANCES };
  return {
    file: nextFile,
    skipped: { ids: [...skippedIds], topLevel, projectProviderInstances },
  };
}

function mergeSkippedEntries(
  existing: unknown,
  skipped: SkippedRawEntries,
): Record<string, unknown> {
  const base = isPlainRecord(existing) ? existing : {};
  return Object.fromEntries([
    ...Object.entries(base),
    ...skipped.filter(([id]) => !Object.hasOwn(base, id)),
  ]);
}

/** Re-attaches skipped raw entries on write so migrations and saves do not erase them. */
function restoreSkippedProviderInstances(
  encoded: unknown,
  skipped: SkippedProviderInstances,
): unknown {
  if (skipped.ids.length === 0 || !isPlainRecord(encoded)) return encoded;
  const next: Record<string, unknown> = { ...encoded };
  for (const [key, entries] of skipped.topLevel) {
    next[key] = mergeSkippedEntries(next[key], entries);
  }
  if (skipped.projectProviderInstances.length > 0) {
    const mergedProjects = new Map<string, unknown>(
      Object.entries(
        isPlainRecord(next.projectSettingsOverrides) ? next.projectSettingsOverrides : {},
      ),
    );
    for (const [projectId, entries] of skipped.projectProviderInstances) {
      const existing = mergedProjects.get(projectId);
      const overrides = isPlainRecord(existing) ? existing : {};
      mergedProjects.set(projectId, {
        ...overrides,
        providerInstances: mergeSkippedEntries(overrides.providerInstances, entries),
      });
    }
    next.projectSettingsOverrides = Object.fromEntries(mergedProjects);
  }
  return next;
}

/** Drivers read `config.binaryPath` only, so one written beside `driver` moves into `config`. */
function readInstanceBinaryPaths(file: unknown): unknown {
  if (!Predicate.isObject(file) || !Predicate.isObject(file.providerInstances)) return file;
  const providerInstances = Object.fromEntries(
    Object.entries(file.providerInstances).map(([id, instance]) => {
      if (!Predicate.isObject(instance) || typeof instance.binaryPath !== "string") {
        return [id, instance];
      }
      const { binaryPath, ...rest } = instance;
      const config = rest.config ?? {};
      if (!Predicate.isObject(config) || Array.isArray(config) || config.binaryPath !== undefined) {
        return [id, instance];
      }
      return [id, { ...rest, config: { ...config, binaryPath } }];
    }),
  );
  return { ...file, providerInstances };
}

/**
 * A settings file as the server reads it: its settings, or the defaults when the file or its
 * legacy fields are rejected, with the fault. Pure, so the CLI reads files as the server does.
 */
function decodeSettingsFile(
  raw: string,
  managed: ManagedPolicy.ManagedPolicy["Service"]["settings"],
  retiredCliHomePath: RetiredCliHomePath,
) {
  const parsed = decodeSettingsFileJsonExit(raw);
  const retiredInference = Exit.isSuccess(parsed)
    ? retireProviderConfig(parsed.value, retiredCliHomePath)
    : undefined;
  const sanitized = Exit.isFailure(parsed)
    ? parsed
    : Exit.succeed(skipInvalidProviderInstances(retiredInference?.settings));
  const decoded = Exit.isFailure(sanitized)
    ? sanitized
    : decodePersistedServerSettingsExit(
        managed.withDefaults(readInstanceBinaryPaths(readMcpServerSnippets(sanitized.value.file))),
      );
  const legacy = decodeLegacyProviderSettingsJsonExit(raw);
  const failure = Exit.isFailure(decoded)
    ? decoded.cause
    : Exit.isFailure(legacy)
      ? legacy.cause
      : undefined;
  const settings: ServerSettings =
    Exit.isSuccess(decoded) && failure === undefined
      ? decoded.value
      : rejectedFileSettings(managed);
  const source =
    Exit.isSuccess(parsed) && isSettingsRecord(parsed.value) ? parsed.value : undefined;
  return {
    settings,
    legacy: Exit.isSuccess(legacy) ? legacy.value : undefined,
    retiredInferenceSecrets: retiredInference?.secretNames ?? [],
    retiredCliConfig: retiredInference?.retiredCliConfig ?? false,
    retiredProxy: source?.cliProxy,
    retiredPstack: source?.pstackEnabled,
    skippedProviderInstances:
      failure === undefined && Exit.isSuccess(sanitized)
        ? sanitized.value.skipped
        : EMPTY_SKIPPED_PROVIDER_INSTANCES,
    failure: failure === undefined ? undefined : settingsFileFault(Cause.squash(failure)),
  };
}

const LEGACY_BITBUCKET_SECRET_NAMES: Readonly<Record<string, string>> = {
  accessToken: "bitbucket-access-token",
  apiToken: "bitbucket-api-token",
};
const legacyGitHubTokenSecretName = (host: string) =>
  `github-token-${Buffer.from(host.trim().toLowerCase(), "utf8").toString("base64url")}`;

function migrateLegacySourceControlSettings(
  settings: ServerSettings,
  legacy: {
    readonly bitbucket?: Readonly<Record<string, unknown>> | undefined;
    readonly github?: Readonly<Record<string, unknown>> | undefined;
  },
): {
  readonly settings: ServerSettings;
  readonly secretMoves: ReadonlyArray<{ readonly from: string; readonly to: string }>;
} {
  const sourceControlHosts = { ...settings.sourceControlHosts };
  const secretMoves: Array<{ readonly from: string; readonly to: string }> = [];
  if (legacy.bitbucket !== undefined && sourceControlHosts.bitbucket === undefined) {
    sourceControlHosts.bitbucket = legacy.bitbucket;
    for (const [field, from] of Object.entries(LEGACY_BITBUCKET_SECRET_NAMES)) {
      if (legacy.bitbucket[field] !== SECRET_REDACTED) continue;
      secretMoves.push({
        from,
        to: sourceControlHostSecretName({ kind: "bitbucket", field, serverHost: null }),
      });
    }
  }
  if (legacy.github !== undefined && sourceControlHosts.github === undefined) {
    sourceControlHosts.github = legacy.github;
    for (const [serverHost, value] of readSecretFieldValues(legacy.github.tokens)) {
      if (serverHost === null || value !== SECRET_REDACTED) continue;
      secretMoves.push({
        from: legacyGitHubTokenSecretName(serverHost),
        to: sourceControlHostSecretName({ kind: "github", field: "tokens", serverHost }),
      });
    }
  }
  return { settings: { ...settings, sourceControlHosts }, secretMoves };
}

const HISTORY_RESTORED_DRIVERS: ReadonlySet<ProviderDriverKind> = new Set(
  ["cursor", "opencode"].map((driver) => ProviderDriverKind.make(driver)),
);

function migrateLegacyProviderSettings(
  settings: ServerSettings,
  legacyProviders: Readonly<Record<string, unknown>>,
  providerHistory: ReadonlyArray<{
    readonly providerName: string;
    readonly providerInstanceId: string | null;
  }>,
): ServerSettings {
  const usedProviders = new Set<string>(providerHistory.map(({ providerName }) => providerName));
  const usedProviderInstances = new Set<string>(
    providerHistory.map(
      ({ providerName, providerInstanceId }) => providerInstanceId ?? providerName,
    ),
  );

  const providerInstances: Record<ProviderInstanceId, ProviderInstanceConfig> = {};
  for (const [instanceId, instance] of Object.entries(settings.providerInstances) as Array<
    [ProviderInstanceId, ProviderInstanceConfig]
  >) {
    providerInstances[instanceId] =
      instance.enabled === undefined &&
      HISTORY_RESTORED_DRIVERS.has(instance.driver) &&
      usedProviderInstances.has(instanceId)
        ? { ...instance, enabled: true }
        : instance;
  }

  const legacyEntries = new Map(Object.entries(legacyProviders));
  for (const driver of HISTORY_RESTORED_DRIVERS) {
    if (!legacyEntries.has(driver)) legacyEntries.set(driver, {});
  }
  for (const [kind, blob] of legacyEntries) {
    if (!isProviderDriverKind(kind) || blob === null || typeof blob !== "object") continue;
    if (Array.isArray(blob)) continue;
    const driver = kind;
    const instanceId = defaultInstanceIdForDriver(driver);
    const { enabled: rawEnabled, ...config } = blob as Record<string, unknown>;
    const existing = providerInstances[instanceId];
    if (existing !== undefined) {
      // Older builds saved enabled-only default instances and still read config from the legacy blob.
      if (
        existing.config === undefined &&
        existing.driver === driver &&
        Object.keys(config).length > 0
      ) {
        providerInstances[instanceId] = retireNativeRoute({ ...existing, config });
      }
      continue;
    }

    const explicitEnabled = typeof rawEnabled === "boolean" ? rawEnabled : undefined;
    const enabled =
      explicitEnabled ??
      (HISTORY_RESTORED_DRIVERS.has(driver) && usedProviders.has(driver) ? true : undefined);
    const driverDefault = resolveProviderInstanceEnabled({ driver, config: {} });
    if (Object.keys(config).length === 0 && (enabled === undefined || enabled === driverDefault)) {
      continue;
    }
    providerInstances[instanceId] = retireNativeRoute({
      driver,
      ...(enabled === undefined ? {} : { enabled }),
      config,
    } satisfies ProviderInstanceConfig);
  }

  return {
    ...settings,
    providerInstances,
  };
}

type DriverAllowed = (driver: ProviderDriverKind) => boolean;
const anyDriver: DriverAllowed = () => true;

function resolveTextGenerationProvider(
  settings: ServerSettings,
  isDriverAllowed: DriverAllowed = anyDriver,
): ServerSettings {
  const selection = settings.textGenerationModelSelection;
  return isModelSelectionProviderEnabled(settings, selection) &&
    isDriverAllowed(
      settings.providerInstances[selection.instanceId]?.driver ??
        ProviderDriverKind.make(selection.instanceId),
    )
    ? settings
    : fallbackTextGenerationProvider(settings, isDriverAllowed);
}

function fallbackTextGenerationProvider(
  settings: ServerSettings,
  isDriverAllowed: DriverAllowed,
): ServerSettings {
  const fallback = fallbackTextGenerationModelSelection(
    settings.providerInstances,
    (instanceId, driver) =>
      // A default instance id can be configured with another driver.
      isDriverAllowed(settings.providerInstances[instanceId]?.driver ?? driver) &&
      resolveProviderInstanceEnabled(
        settings.providerInstances[instanceId] ?? { driver, config: {} },
      ),
    { defaultModelSelection: settings.defaultModelSelection },
  );
  return fallback === null ? settings : { ...settings, textGenerationModelSelection: fallback };
}

const ATOMIC_SETTINGS_KEYS: ReadonlySet<string> = new Set([
  "backgroundActivity",
  "automaticGitFetchInterval",
  "providerHealthRefreshInterval",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "textGenerationModelSelection",
  "fallbackModelSelection",
  "pullRequestMergeMethod",
  // Empty by default, these hold one whole value, which a managed policy can default.
  ...Object.entries(DEFAULT_SERVER_SETTINGS).flatMap(([key, value]) =>
    value === null ? [key] : [],
  ),
]);

function stripDefaultServerSettings(current: unknown, defaults: unknown): unknown | undefined {
  if (Array.isArray(current) || Array.isArray(defaults)) {
    return Equal.equals(current, defaults) ? undefined : current;
  }

  if (
    current !== null &&
    defaults !== null &&
    typeof current === "object" &&
    typeof defaults === "object"
  ) {
    const currentRecord = current as Record<string, unknown>;
    const defaultsRecord = defaults as Record<string, unknown>;
    const next: Record<string, unknown> = {};

    for (const key of Object.keys(currentRecord)) {
      if (ATOMIC_SETTINGS_KEYS.has(key)) {
        if (!Equal.equals(currentRecord[key], defaultsRecord[key])) {
          next[key] = currentRecord[key];
        }
      } else {
        const stripped = stripDefaultServerSettings(currentRecord[key], defaultsRecord[key]);
        if (stripped !== undefined) {
          next[key] = stripped;
        }
      }
    }

    return Object.keys(next).length > 0 ? next : undefined;
  }

  return Object.is(current, defaults) ? undefined : current;
}

const decodeProjectScriptsJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(ProjectScript)),
);
const decodeModelSelectionJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.NullOr(ModelSelection)),
);

interface LegacyProjectSettingsRow {
  readonly projectId: string;
  readonly defaultModelSelection: string | null;
  readonly defaultThreadEnvMode: string | null;
  readonly autoPull: number;
  readonly scripts: string;
}

// projectSettingsFolded prevents restarts from undoing later UI resets.
function foldLegacyProjectSettings(
  settings: ServerSettings,
  rows: ReadonlyArray<LegacyProjectSettingsRow>,
): ServerSettings {
  if (settings.projectSettingsFolded) return settings;
  if (
    rows.length === 0 &&
    Object.keys(settings.projectAgentBrowserAccessOverrides).length === 0 &&
    Object.keys(settings.projectAutoPullOverrides).length === 0 &&
    Object.keys(settings.projectScriptOverrides).length === 0
  ) {
    return settings;
  }
  const entries: Record<string, ProjectSettingsOverrides> = {
    ...settings.projectSettingsOverrides,
  };
  const set = <K extends keyof ProjectSettingsOverrides>(
    projectId: string,
    key: K,
    value: ProjectSettingsOverrides[K] | undefined,
  ) => {
    if (value === undefined) return;
    const entry = entries[projectId] ?? {};
    if (Object.hasOwn(entry, key)) return;
    entries[projectId] = { ...entry, [key]: value };
  };
  for (const [projectId, value] of Object.entries(settings.projectAgentBrowserAccessOverrides)) {
    set(projectId, "enableAgentBrowserAccess", value);
  }
  for (const [projectId, value] of Object.entries(settings.projectAutoPullOverrides)) {
    set(projectId, "defaultAutoPull", value);
  }
  // A stored null resets to machine defaults, so the project's aggregate scripts must not resurface.
  const resetScripts = new Set<string>();
  for (const [projectId, value] of Object.entries(settings.projectScriptOverrides)) {
    if (value === null) resetScripts.add(projectId);
    else set(projectId, "defaultProjectScripts", value);
  }
  for (const row of rows) {
    const model = decodeModelSelectionJson(row.defaultModelSelection ?? "null");
    if (Option.isSome(model) && model.value !== null) {
      set(row.projectId, "defaultModelSelection", model.value);
    }
    if (row.defaultThreadEnvMode === "local" || row.defaultThreadEnvMode === "worktree") {
      set(row.projectId, "defaultThreadEnvMode", row.defaultThreadEnvMode);
    }
    if (row.autoPull === 1) set(row.projectId, "defaultAutoPull", true);
    const scripts = decodeProjectScriptsJson(row.scripts);
    if (Option.isSome(scripts) && scripts.value.length > 0 && !resetScripts.has(row.projectId)) {
      set(row.projectId, "defaultProjectScripts", scripts.value);
    }
  }
  const projectSettingsOverrides = Object.fromEntries(
    Object.entries(entries).filter(([, entry]) => Object.keys(entry).length > 0),
  );
  return {
    ...settings,
    projectSettingsOverrides,
    projectSettingsFolded: true,
    ...deriveLegacyProjectOverrides({ projectSettingsOverrides }),
  };
}

const make = Effect.gen(function* () {
  const { settingsPath, stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const secretProviders = yield* SecretProviderCatalog.SecretProviderCatalog;
  const sql = yield* SqlClient.SqlClient;
  const {
    settings: managed,
    providers: managedProviders,
    summary: managedPolicy,
  } = yield* ManagedPolicy.ManagedPolicy;
  // Locks are laid over every settings value that leaves this service, never persisted.
  const toEffective = (settings: ServerSettings) =>
    resolveTextGenerationProvider(
      managedProviders.applyLimits(managed.applyLocks(settings)),
      managedProviders.isDriverAllowed,
    );
  const writeSemaphore = yield* Semaphore.make(1);
  const cacheKey = "settings" as const;
  const { changes, emitChange } = yield* makeSettingsChanges;
  const secretUseRevisions = makeSecretUseRevisions();
  const startedRef = yield* Ref.make(false);
  const startedDeferred = yield* Deferred.make<void, ServerSettingsError>();
  const watcherScope = yield* Scope.make("sequential");
  yield* Effect.addFinalizer(() => Scope.close(watcherScope, Exit.void));

  const readConfigExists = fs.exists(settingsPath).pipe(
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "check-exists",
          cause,
        }),
    ),
  );

  const readRawConfig = fs.readFileString(settingsPath).pipe(
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "read-file",
          cause,
        }),
    ),
  );

  // The file before this write, parsed; only read when policy defaults need it.
  const readStoredSettings = Effect.gen(function* () {
    if (!(yield* readConfigExists)) return undefined;
    const parsed = decodeSettingsFileJsonExit(yield* readRawConfig);
    return Exit.isSuccess(parsed) ? parsed.value : undefined;
  });

  const writeSettingsAtomically = Effect.fnUntraced(
    function* (
      settings: ServerSettings,
      legacyOnDisk: Pick<typeof StoredServerSettings.Type, "cliProxy" | "pstackEnabled">,
      skippedProviderInstances: SkippedProviderInstances = EMPTY_SKIPPED_PROVIDER_INSTANCES,
    ) {
      const stripped = stripDefaultServerSettings(settings, managed.defaults) ?? {};
      const stored =
        managed.keepStored === undefined
          ? stripped
          : managed.keepStored(stripped, settings, yield* readStoredSettings, (key) =>
              ATOMIC_SETTINGS_KEYS.has(key),
            );
      const sparseSettings = isSettingsRecord(stored) ? { ...stored, ...legacyOnDisk } : stored;
      const sparseSettingsJson =
        skippedProviderInstances.ids.length === 0
          ? yield* encodeServerSettingsJson(sparseSettings)
          : yield* encodeUnknownJson(
              restoreSkippedProviderInstances(
                yield* encodeSparseServerSettings(sparseSettings),
                skippedProviderInstances,
              ),
            );

      return yield* writeFileStringAtomically({
        filePath: settingsPath,
        contents: `${sparseSettingsJson}\n`,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathService),
      );
    },
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "write-file",
          cause,
        }),
    ),
  );

  const moveInlineSettingsSecrets = Effect.fn("serverSettings.moveInlineSettingsSecrets")(
    function* (settings: ServerSettings) {
      const pending: SettingsSecret[] = [];
      mapSettingsSecrets(settings, (secret) => {
        if (secret.kind === "field" && !secret.redacted && secret.value.length > 0) {
          pending.push(secret);
        }
        return secret;
      });
      const moved = new Set<string>();
      for (const secret of pending) {
        const stored = yield* secretStore
          .set(secret.secretName, textEncoder.encode(secret.value))
          .pipe(
            Effect.as(true),
            Effect.catch(() =>
              Effect.logWarning("failed to move a settings secret into the secret store").pipe(
                Effect.as(false),
              ),
            ),
          );
        if (stored) moved.add(secret.secretName);
      }
      const withMoved =
        moved.size === 0
          ? settings
          : mapSettingsSecrets(settings, (secret) =>
              moved.has(secret.secretName) ? { value: "", redacted: true } : secret,
            );
      // MCP values written into the file stay as written: T3 Code never rewrites a value it was given.
      // A redacted value with nothing stored (a server renamed by hand) shows as empty, so the
      // file stops claiming a secret the server can't send. A failed read counts as stored.
      const stored = new Set<string>();
      for (const secretName of mcpServerSecretNames(withMoved)) {
        const value = yield* secretStore.get(secretName).pipe(Effect.option);
        if (Option.isNone(value) || Option.isSome(value.value)) stored.add(secretName);
      }
      const checked = forgetMissingMcpServerSecrets(withMoved, stored);
      if (checked.missing.length > 0) {
        yield* Effect.logWarning("MCP server secrets missing from the secret store", {
          variables: checked.missing,
        });
      }
      return checked.settings;
    },
  );

  // Read from disk: `getSettings` answers a rejected file with defaults and lags an outside edit,
  // so either could run a thread under ordinary chat when the user chose a policy.
  const getThreadPolicyDefault = Effect.fn("ServerSettings.getThreadPolicyDefault")(function* (
    projectId: ProjectId | null,
  ) {
    const policyIn = (settings: ServerSettings) =>
      resolveProjectSettings(managed.applyLocks(settings), projectId).settings
        .defaultThreadPolicySelection;
    // The administrator's choice stands whatever the file holds.
    if (managed.lockedPaths.includes("defaultThreadPolicySelection"))
      return policyIn(managed.defaults);
    const raw = yield* readConfigExists.pipe(
      Effect.flatMap((exists) => (exists ? readRawConfig : Effect.undefined)),
      Effect.tapError((cause) =>
        Effect.logWarning("Cannot read the thread policy default", { cause }),
      ),
      Effect.mapError(() => new ThreadPolicyDefaultError({ problem: "unreadable" })),
    );
    if (raw === undefined) return policyIn(managed.defaults);
    const file = decodeSettingsFile(raw, managed, retiredCliHomePath(pathService, stateDir));
    return file.failure === undefined
      ? policyIn(file.settings)
      : yield* readRejectedThreadPolicyDefault(raw, managed, projectId);
  });

  const loadSettingsFromDisk = Effect.gen(function* () {
    let settings = managed.defaults;
    let legacyProviders: Readonly<Record<string, unknown>> | undefined;
    let hasRetiredPoolKeys = false;
    let retiredCliConfig = false;
    let retiredProxy: unknown;
    let retiredPstack: unknown;
    let retiredInferenceSecrets: ReadonlyArray<string> = [];
    let legacySourceControl: Parameters<typeof migrateLegacySourceControlSettings>[1] = {};
    let fault: SettingsFileFault | undefined;
    let skippedProviderInstances = EMPTY_SKIPPED_PROVIDER_INSTANCES;

    const raw = yield* readSettingsFile(fs, settingsPath).pipe(Effect.exit);
    if (Exit.isFailure(raw)) {
      // A failed read says nothing about the contents, so keep the last settings read or saved.
      settings = lastGoodSettings ?? rejectedFileSettings(managed);
      fault = { reason: "unreadable" };
      yield* Effect.logWarning("failed to read settings.json", {
        path: settingsPath,
        cause: raw.cause,
      });
    } else if (raw.value !== undefined) {
      const file = decodeSettingsFile(
        raw.value,
        managed,
        retiredCliHomePath(pathService, stateDir),
      );
      if (file.legacy !== undefined) {
        legacyProviders = file.legacy.providers;
        hasRetiredPoolKeys =
          file.legacy.retiredPoolRoutes !== undefined || file.legacy.providerPools !== undefined;
        legacySourceControl = { bitbucket: file.legacy.bitbucket, github: file.legacy.github };
      }
      settings = file.settings;
      skippedProviderInstances = file.skippedProviderInstances;
      retiredInferenceSecrets = file.retiredInferenceSecrets;
      retiredCliConfig = file.retiredCliConfig;
      retiredProxy = file.retiredProxy;
      retiredPstack = file.retiredPstack;
      fault = file.failure;
      if (fault !== undefined) {
        yield* Effect.logWarning("settings.json was rejected, using defaults", {
          path: settingsPath,
          ...fault,
        });
      } else if (skippedProviderInstances.ids.length > 0) {
        yield* Effect.logWarning("skipped invalid provider instance keys in settings.json", {
          path: settingsPath,
          skippedCount: skippedProviderInstances.ids.length,
          instanceIds: skippedProviderInstances.ids
            .slice(0, 20)
            .map((id) => (id.length > 128 ? `${id.slice(0, 125)}...` : id)),
        });
      }
    }
    // Settings saved by a server that kept the mode in `compactIdleThreads` move
    // it to `idleCompaction`, so that switch goes to clients as a boolean. The
    // defaults gain the field too, which tells clients this server reads modes.
    settings = withIdleCompaction(settings, globalIdleCompaction(settings));

    // A file that failed to decode must stay on disk for the user to repair.
    const settingsFileTrusted = fault === undefined;
    const legacyProxyOnDisk =
      isSettingsRecord(retiredProxy) &&
      typeof retiredProxy.apiKey === "string" &&
      retiredProxy.apiKey.length > 0 &&
      retiredProxy.apiKey !== SECRET_REDACTED
        ? retiredProxy
        : undefined;
    const legacyOnDisk = {
      ...(legacyProxyOnDisk !== undefined && { cliProxy: legacyProxyOnDisk }),
      ...(typeof retiredPstack === "boolean" && { pstackEnabled: retiredPstack }),
    };
    const readProviderHistory = sql<{
      readonly providerName: string;
      readonly providerInstanceId: string | null;
    }>`
      SELECT DISTINCT
        provider_name AS "providerName",
        provider_instance_id AS "providerInstanceId"
      FROM projection_thread_sessions
      WHERE provider_name IN ('cursor', 'opencode')
      UNION
      SELECT DISTINCT
        provider_name AS "providerName",
        provider_instance_id AS "providerInstanceId"
      FROM provider_session_runtime
      WHERE provider_name IN ('cursor', 'opencode')
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        (cause) =>
          new ServerSettingsError({
            settingsPath,
            operation: "read-provider-history",
            cause,
          }),
      ),
    );

    const legacyProjectRows =
      settings.projectSettingsFolded || !settingsFileTrusted
        ? []
        : yield* sql<LegacyProjectSettingsRow>`
          SELECT
            project_id AS "projectId",
            default_model_selection_json AS "defaultModelSelection",
            default_thread_env_mode AS "defaultThreadEnvMode",
            auto_pull AS "autoPull",
            scripts_json AS "scripts"
          FROM projection_projects
          WHERE deleted_at IS NULL
        `.pipe(
            NodeSqliteClient.readOnly,
            Effect.mapError(
              (cause) =>
                new ServerSettingsError({
                  settingsPath,
                  operation: "read-project-settings",
                  cause,
                }),
            ),
          );

    const loaded = migrateProviderDisplayNames(
      normalizeProviderInstances(
        legacyProviders === undefined
          ? settings
          : migrateLegacyProviderSettings(settings, legacyProviders, yield* readProviderHistory),
      ),
    );
    const { settings: folded, dropped: retiredInstances } = settingsFileTrusted
      ? retireInferenceRouteInstances(foldLegacyProjectSettings(loaded, legacyProjectRows))
      : { settings: loaded, dropped: {} };
    const legacySecretsCopied = yield* Effect.forEach(
      settingsFileTrusted
        ? migrateLegacySourceControlSettings(folded, legacySourceControl).secretMoves
        : [],
      (move) =>
        secretStore.get(move.from).pipe(
          Effect.flatMap((secret) =>
            Option.isNone(secret) ? Effect.void : secretStore.set(move.to, secret.value),
          ),
          Effect.as(true),
          Effect.catch(() =>
            Effect.logWarning("failed to copy a source control secret to its new name", {
              secretName: move.to,
            }).pipe(Effect.as(false)),
          ),
        ),
    ).pipe(Effect.map((copied) => copied.every(Boolean)));
    const hasLegacySourceControl =
      settingsFileTrusted &&
      legacySecretsCopied &&
      (legacySourceControl.bitbucket !== undefined || legacySourceControl.github !== undefined);
    const sourceControlMigration = hasLegacySourceControl
      ? migrateLegacySourceControlSettings(folded, legacySourceControl)
      : { settings: folded, secretMoves: [] };
    const migrated = settingsFileTrusted
      ? yield* moveInlineSettingsSecrets(sourceControlMigration.settings)
      : folded;
    if (
      migrated !== loaded ||
      (settingsFileTrusted &&
        (legacyProviders !== undefined ||
          hasRetiredPoolKeys ||
          retiredCliConfig ||
          (retiredProxy !== undefined && legacyProxyOnDisk === undefined) ||
          retiredInferenceSecrets.length > 0)) ||
      hasLegacySourceControl
    ) {
      // Retired secrets are removed before the write. Their names come from keys the new file
      // drops, so a crash after the write could not rebuild them. A failed removal is not retried.
      const retiredSecretNames = [...retiredInferenceSecrets];
      mapSettingsSecrets(
        { ...DEFAULT_SERVER_SETTINGS, providerInstances: retiredInstances },
        (secret) => {
          if (secret.sensitive && secret.redacted) retiredSecretNames.push(secret.secretName);
          return secret;
        },
      );
      for (const name of retiredSecretNames) {
        yield* secretStore.remove(name).pipe(Effect.ignore);
      }
      yield* writeSettingsAtomically(migrated, legacyOnDisk, skippedProviderInstances);
      // Source control secrets move after the write, so a failed copy leaves the old name in use.
      for (const move of sourceControlMigration.secretMoves) {
        yield* secretStore.remove(move.from).pipe(Effect.ignore);
      }
    }
    if (settingsFileTrusted) lastGoodSettings = migrated;
    return {
      settings: migrated,
      fileIssue: yield* trackFileIssue(fault),
      legacyOnDisk,
      skippedProviderInstances,
    };
  });

  let lastGoodSettings: ServerSettings | undefined;
  let lastFileIssue: SettingsRejectedIssue | undefined;
  // A read error can pass without the file changing, so no watch event would follow.
  const recoverUnreadableFile: Effect.Effect<void> = Effect.suspend(() =>
    readSettingsFile(fs, settingsPath).pipe(
      Effect.andThen(revalidateAndEmit),
      Effect.ignore,
      Effect.delay("1 second"),
      Effect.repeat({ while: () => lastFileIssue?.reason === "unreadable" }),
      Effect.asVoid,
    ),
  );
  /** Rereading a file with the same fault keeps its start time, so clients see one episode. */
  const trackFileIssue = Effect.fn("serverSettings.trackFileIssue")(function* (
    fault: SettingsFileFault | undefined,
  ) {
    const same =
      fault?.reason === lastFileIssue?.reason && fault?.setting === lastFileIssue?.setting;
    if (!same) {
      const since = yield* Clock.currentTimeMillis;
      lastFileIssue =
        fault === undefined
          ? undefined
          : { kind: "settings.rejected", ...fault, since, path: settingsPath };
      if (fault?.reason === "unreadable") {
        yield* Effect.forkIn(recoverUnreadableFile, watcherScope);
      }
    }
    return lastFileIssue;
  });

  const settingsCache = yield* Cache.makeWith((_key: typeof cacheKey) => loadSettingsFromDisk, {
    capacity: 1,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
  });

  const getSettingsFromCache = Cache.get(settingsCache, cacheKey).pipe(
    Effect.map((loaded) => loaded.settings),
  );
  const reloadSettings = Cache.invalidate(settingsCache, cacheKey).pipe(
    Effect.andThen(Cache.get(settingsCache, cacheKey)),
  );
  const reloadDecodedSettings = reloadSettings.pipe(
    Effect.tap(({ fileIssue }) => {
      if (fileIssue === undefined) return Effect.void;
      const { reason, setting } = fileIssue;
      return Effect.fail(
        new ServerSettingsError({
          settingsPath,
          operation: "read-file",
          fault: { reason, ...(setting === undefined ? {} : { setting }) },
        }),
      );
    }),
  );

  const materializeSettingsSecrets = Effect.fn("serverSettings.materializeSettingsSecrets")(
    function* (settings: ServerSettings): Effect.fn.Return<ServerSettings, ServerSettingsError> {
      const storedSecrets = new Map<string, string>();
      const pending = new Map<string, SettingsSecret>();
      mapSettingsSecrets(settings, (secret) => {
        if (secret.sensitive && secret.redacted) pending.set(secret.secretName, secret);
        return secret;
      });
      for (const secret of pending.values()) {
        const value = yield* secretStore.get(secret.secretName).pipe(
          Effect.mapError(
            (cause) =>
              new ServerSettingsError({
                settingsPath,
                operation: "read-secret",
                providerInstanceId: secret.providerInstanceId,
                environmentVariable: secret.environmentVariable,
                cause,
              }),
          ),
        );
        storedSecrets.set(
          secret.secretName,
          Option.isSome(value) ? textDecoder.decode(value.value) : "",
        );
      }
      const mcpSecrets = new Map<string, string>();
      for (const secretName of mcpServerSecretNames(settings)) {
        const value = yield* secretStore
          .get(secretName)
          .pipe(
            Effect.mapError(
              (cause) => new ServerSettingsError({ settingsPath, operation: "read-secret", cause }),
            ),
          );
        if (Option.isSome(value)) mcpSecrets.set(secretName, textDecoder.decode(value.value));
      }
      return materializeMcpServerSecrets(
        mapSettingsSecrets(settings, (secret) => ({
          value:
            secret.sensitive && secret.redacted
              ? (storedSecrets.get(secret.secretName) ?? "")
              : secret.value,
          redacted: secret.sensitive && secret.kind === "environment" && secret.redacted,
        })),
        mcpSecrets,
      );
    },
  );

  // Background sweeps read settings every few seconds; reading secret files each time is wasted.
  // Every secret write rewrites the settings file, so a new cached object implies fresh secrets.
  let materialized: { readonly source: ServerSettings; readonly value: ServerSettings } | null =
    null;
  // Odd while a save changes secrets. A read overlapping one may pair the old settings with the
  // new secrets, so it returns the last whole snapshot instead, or waits when there is none.
  let secretWriteGeneration = 0;
  const bumpSecretWriteGeneration = Effect.sync(() => {
    secretWriteGeneration++;
  });
  const getMaterializedSettings: Effect.Effect<ServerSettings, ServerSettingsError> =
    Effect.suspend(() => {
      const generation = secretWriteGeneration;
      return getSettingsFromCache.pipe(
        Effect.flatMap((source) => {
          if (materialized?.source === source) return Effect.succeed(materialized.value);
          return materializeSettingsSecrets(source).pipe(
            Effect.flatMap((settings) => {
              if (generation % 2 === 0 && generation === secretWriteGeneration) {
                materialized = { source, value: toEffective(settings) };
                secretUseRevisions.observe(materialized.value);
                return Effect.succeed(materialized.value);
              }
              return materialized === null
                ? writeSemaphore.withPermits(1)(getMaterializedSettings)
                : Effect.succeed(materialized.value);
            }),
          );
        }),
      );
    });

  type SecretChange = {
    readonly secretName: string;
    readonly providerInstanceId?: string;
    readonly environmentVariable?: string;
  } & (
    | { readonly kind: "write"; readonly value: Uint8Array }
    // A renamed MCP server or variable: the value moves to the new name.
    | { readonly kind: "copy"; readonly from: string }
    | { readonly kind: "remove"; readonly operation: "remove-secret" | "remove-stale-secret" }
  );

  const persistSettingsSecrets = (current: ServerSettings, next: ServerSettings) =>
    Effect.sync(() => {
      // Only sensitive rows own a stored secret; a plain duplicate must not hide one from cleanup.
      const previous = new Map<string, SettingsSecret>();
      const inlineValues = new Map<string, string>();
      mapSettingsSecrets(current, (secret) => {
        if (!secret.sensitive) return secret;
        previous.set(secret.secretName, secret);
        if (!secret.redacted && secret.value.length > 0) {
          inlineValues.set(secret.secretName, secret.value);
        }
        return secret;
      });
      const changes: SecretChange[] = [];
      const nextSecretNames = new Set<string>();
      const keptSecretNames = new Set<string>();
      const writtenSecretNames = new Set<string>();
      const inlineWrites = new Map<string, SecretChange>();
      const settings = mapSettingsSecrets(withEchoedSecretReferences(current, next), (secret) => {
        const metadata = {
          secretName: secret.secretName,
          ...(secret.providerInstanceId !== undefined
            ? { providerInstanceId: secret.providerInstanceId }
            : {}),
          ...(secret.environmentVariable !== undefined
            ? { environmentVariable: secret.environmentVariable }
            : {}),
        };
        if (!secret.sensitive) {
          changes.push({ ...metadata, kind: "remove", operation: "remove-secret" });
          return { value: secret.value, redacted: false };
        }
        if (secret.redacted) {
          keptSecretNames.add(secret.secretName);
          nextSecretNames.add(secret.secretName);
          const inlineValue = inlineValues.get(secret.secretName);
          if (inlineValue !== undefined) {
            inlineWrites.set(secret.secretName, {
              ...metadata,
              kind: "write",
              value: textEncoder.encode(inlineValue),
            });
          }
          return { value: "", redacted: true };
        }
        if (secret.value.length === 0) {
          changes.push({ ...metadata, kind: "remove", operation: "remove-secret" });
          return { value: "", redacted: false };
        }
        nextSecretNames.add(secret.secretName);
        writtenSecretNames.add(secret.secretName);
        changes.push({ ...metadata, kind: "write", value: textEncoder.encode(secret.value) });
        return { value: "", redacted: true };
      });
      // A legacy inline value only moves to the store when no row in this save replaces it.
      for (const [secretName, change] of inlineWrites) {
        if (!writtenSecretNames.has(secretName)) changes.push(change);
      }
      for (const secret of previous.values()) {
        if (nextSecretNames.has(secret.secretName)) continue;
        if (changes.some((change) => change.secretName === secret.secretName)) continue;
        changes.push({
          kind: "remove",
          secretName: secret.secretName,
          operation: "remove-stale-secret",
          ...(secret.providerInstanceId !== undefined
            ? { providerInstanceId: secret.providerInstanceId }
            : {}),
          ...(secret.environmentVariable !== undefined
            ? { environmentVariable: secret.environmentVariable }
            : {}),
        });
      }
      // A redacted row still claims its stored secret, so a duplicate row must not remove it.
      const kept = changes.filter(
        (change) => change.kind === "write" || !keptSecretNames.has(change.secretName),
      );
      // MCP server variables keep their own secret names, which follow a rename.
      const mcp = planMcpServerSecrets(current, settings);
      for (const change of mcp.changes) {
        kept.push(
          change.kind === "write"
            ? {
                kind: "write",
                secretName: change.secretName,
                value: textEncoder.encode(change.value),
              }
            : change.kind === "copy"
              ? { kind: "copy", secretName: change.secretName, from: change.from }
              : { kind: "remove", secretName: change.secretName, operation: "remove-secret" },
        );
      }
      return { settings: mcp.settings, changes: kept };
    });

  const rollbackSettingsSecretWrites = (
    writes: ReadonlyArray<{
      readonly secretName: string;
      readonly previousValue: Option.Option<Uint8Array>;
      readonly providerInstanceId?: string;
      readonly environmentVariable?: string;
    }>,
  ) =>
    Effect.forEach(
      writes.toReversed(),
      (write) =>
        (Option.isSome(write.previousValue)
          ? secretStore.set(write.secretName, write.previousValue.value)
          : secretStore.remove(write.secretName)
        ).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("failed to roll back settings secret", {
              providerInstanceId: write.providerInstanceId,
              environmentVariable: write.environmentVariable,
              cause,
            }),
          ),
        ),
      { discard: true },
    );

  const applySettingsSecretChanges = (changes: ReadonlyArray<SecretChange>) => {
    const applied: Array<{
      readonly secretName: string;
      readonly previousValue: Option.Option<Uint8Array>;
      readonly providerInstanceId?: string;
      readonly environmentVariable?: string;
    }> = [];
    const rollback = Effect.suspend(() => rollbackSettingsSecretWrites(applied));
    const readSecret = (change: SecretChange, secretName: string) =>
      secretStore.get(secretName).pipe(
        Effect.mapError(
          (cause) =>
            new ServerSettingsError({
              settingsPath,
              operation: "read-secret",
              providerInstanceId: change.providerInstanceId,
              environmentVariable: change.environmentVariable,
              cause,
            }),
        ),
      );
    const apply = (copied: ReadonlyMap<string, Option.Option<Uint8Array>>) =>
      Effect.forEach(
        changes,
        (change) =>
          Effect.gen(function* () {
            let value: Uint8Array | undefined;
            if (change.kind === "write") value = change.value;
            if (change.kind === "copy") {
              const source = copied.get(change.secretName) ?? Option.none();
              // With nothing to copy, the target is removed: its value belongs to the replaced config.
              if (Option.isSome(source)) value = source.value;
            }
            const previousValue = yield* readSecret(change, change.secretName);
            // A store operation may mutate before reporting an error (for example chmod after rename).
            applied.push({ ...change, previousValue });
            yield* (
              value !== undefined
                ? secretStore.set(change.secretName, value)
                : secretStore.remove(change.secretName)
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new ServerSettingsError({
                    settingsPath,
                    operation:
                      change.kind === "remove"
                        ? change.operation
                        : value === undefined
                          ? "remove-secret"
                          : "write-secret",
                    providerInstanceId: change.providerInstanceId,
                    environmentVariable: change.environmentVariable,
                    cause,
                  }),
              ),
            );
          }),
        { discard: true },
      );
    // Every copy reads its source before anything is written or removed, so a
    // rename that swaps two names, or drops the old one, still moves both values.
    return Effect.forEach(
      changes.filter((change) => change.kind === "copy"),
      (change) =>
        readSecret(change, change.from).pipe(
          Effect.map((source) => [change.secretName, source] as const),
        ),
    ).pipe(
      Effect.flatMap((sources) => apply(new Map(sources))),
      Effect.tapError(() => rollback),
      Effect.as(rollback),
    );
  };

  const updateAndPersistSettings = (
    patch: ServerSettingsPatch,
    update: (current: ServerSettings) => Effect.Effect<ServerSettings, ServerSettingsError>,
    options?: {
      readonly allowThreadPolicyDefaultChanges?: boolean;
      readonly guard?: (current: ServerSettings) => boolean;
    },
    mutation?: ProviderInstanceMutation,
  ): Effect.Effect<ServerSettings, ServerSettingsError> =>
    writeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const {
          settings: current,
          legacyOnDisk,
          skippedProviderInstances,
        } = yield* reloadDecodedSettings;
        if (options?.guard) {
          // Stored settings contain redaction markers in place of the credentials being compared.
          const snapshot = yield* getMaterializedSettings;
          if (!options.guard(snapshot)) return snapshot;
        }
        // An older client echoes a reference as the redacted marker; restore it before vetting so
        // a removed provider's reference is cleared below rather than restored by persistence.
        const changed = yield* update(current);
        const updated = withoutRedirectedSecrets(
          current,
          withEchoedObservabilityUrls(current, withEchoedSecretReferences(current, changed)),
        );
        // Vet before secrets: a variable the policy hides from clients is not one they removed.
        const vetted = managed.vetWrite(current, yield* normalizeServerSettings(updated), patch);
        if (vetted._tag === "Locked") {
          return yield* new ServerSettingsError({
            settingsPath,
            operation: "write-managed-setting",
            managedSetting: vetted.path,
            managedBy: managedPolicy?.organization,
          });
        }
        const vettedProviders = managedProviders.vetWrite(current, vetted.settings);
        if (vettedProviders._tag === "Locked") {
          return yield* new ServerSettingsError({
            settingsPath,
            operation: "write-managed-setting",
            managedSetting: vettedProviders.path,
            managedBy: managedPolicy?.organization,
          });
        }
        if (vettedProviders._tag === "Disallowed") {
          return yield* new ServerSettingsError({
            settingsPath,
            operation: "use-disallowed-provider",
            providerInstanceId: vettedProviders.instanceId,
            providerLabel: vettedProviders.label,
            managedBy: managedPolicy?.organization,
          });
        }
        yield* refuseThreadPolicyDefaultChange(
          current,
          vettedProviders.settings,
          settingsPath,
          options,
        );
        // After vetting, which can keep stored variables a policy hides from clients.
        const persisted = yield* persistSettingsSecrets(
          current,
          withoutRemovedSecretProviderReferences(current, vettedProviders.settings),
        );
        const next = yield* normalizeServerSettings(persisted.settings);
        return yield* Effect.uninterruptibleMask(() =>
          Effect.gen(function* () {
            yield* bumpSecretWriteGeneration;
            const rollbackSecretChanges = yield* applySettingsSecretChanges(persisted.changes);
            const materializedExit = yield* Effect.exit(materializeSettingsSecrets(next));
            if (Exit.isFailure(materializedExit)) {
              yield* rollbackSecretChanges;
              return yield* Effect.failCause(materializedExit.cause);
            }
            const writeExit = yield* Effect.exit(
              writeSettingsAtomically(next, legacyOnDisk, skippedProviderInstances),
            );
            if (Exit.isFailure(writeExit)) {
              yield* rollbackSecretChanges;
              return yield* Effect.failCause(writeExit.cause);
            }
            yield* Cache.set(settingsCache, cacheKey, {
              settings: next,
              fileIssue: undefined,
              legacyOnDisk,
              skippedProviderInstances,
            });
            lastGoodSettings = next;
            materialized = { source: next, value: toEffective(materializedExit.value) };
            secretUseRevisions.observe(materialized.value, { patch, mutation });
            return materialized.value;
          }).pipe(Effect.ensuring(bumpSecretWriteGeneration), Effect.tap(emitChange)),
        );
      }),
    );

  const withSettingsSnapshot: ServerSettingsService["Service"]["withSettingsSnapshot"] = (
    use,
    options,
  ) =>
    writeSemaphore.withPermits(1)(
      (options?.requireDecoded
        ? reloadDecodedSettings.pipe(
            Effect.filterOrFail(
              ({ skippedProviderInstances }) => skippedProviderInstances.ids.length === 0,
              () =>
                new ServerSettingsError({
                  settingsPath,
                  operation: "read-file",
                  cause: "Invalid provider instance keys",
                }),
            ),
          )
        : Effect.void
      ).pipe(Effect.andThen(getMaterializedSettings), Effect.flatMap(use)),
    );

  // Changes carry secrets read under the lock, so a late consumer can't pair them with a later save.
  const revalidateAndEmit = writeSemaphore.withPermits(1)(
    Effect.gen(function* () {
      const { settings } = yield* reloadSettings;
      const value = yield* getMaterializedSettings.pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to materialize settings secrets", {
            operation: error.operation,
            providerInstanceId: error.providerInstanceId,
            environmentVariable: error.environmentVariable,
            cause: error.cause,
          }).pipe(Effect.as(toEffective(settings))),
        ),
      );
      yield* emitChange(value);
    }),
  );

  // `ready` completes once the watch is registered, or once it fails to be.
  const watchFileChanges = (filePath: string, ready: Deferred.Deferred<void>) => {
    const directory = pathService.dirname(filePath);
    const fileName = pathService.basename(filePath);
    const resolvedFilePath = pathService.resolve(filePath);
    const markReady = () => Deferred.doneUnsafe(ready, Exit.void);
    return fs.watch(directory, { onReady: markReady }).pipe(
      Stream.filter(
        (event) =>
          event.path === fileName ||
          event.path === filePath ||
          pathService.resolve(directory, event.path) === resolvedFilePath,
      ),
      Stream.as(undefined),
      Stream.ensuring(Effect.sync(markReady)),
    );
  };

  // A directory watch follows the directory's inode, so when the target's
  // directory is renamed away and another takes its path, watch the new one.
  const watchLinkTargetChanges = (linkTargetPath: string, ready: Deferred.Deferred<void>) =>
    watchDirectoryReplacements(
      (parentReady) => watchFileChanges(pathService.dirname(linkTargetPath), parentReady),
      Stream.unwrap(
        Effect.gen(function* () {
          const registered = yield* Deferred.make<void>();
          return Stream.merge(
            watchFileChanges(linkTargetPath, registered).pipe(Stream.ignoreCause({ log: true })),
            // Startup reloads once ready. Later watches trigger their own reload.
            Stream.fromEffect(
              Deferred.await(registered).pipe(Effect.andThen(Deferred.succeed(ready, undefined))),
            ).pipe(
              Stream.filter((completedStartup) => !completedStartup),
              Stream.as(undefined),
            ),
          );
        }),
      ),
    );

  const startWatcher = Effect.gen(function* () {
    const settingsDir = pathService.dirname(settingsPath);

    yield* fs.makeDirectory(settingsDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new ServerSettingsError({
            settingsPath,
            operation: "prepare-directory",
            cause,
          }),
      ),
    );

    const revalidateAndEmitSafely = revalidateAndEmit.pipe(Effect.ignoreCause({ log: true }));

    // Watch symlink targets' directories for rewrites; re-resolve link changes to follow repointing.
    const watchLinkTarget = Effect.gen(function* () {
      const linkTargetPath = yield* resolveSymlinkTarget(settingsPath).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathService),
      );
      if (linkTargetPath === pathService.resolve(settingsPath)) {
        return Option.none<string>();
      }
      yield* fs
        .makeDirectory(pathService.dirname(linkTargetPath), { recursive: true })
        .pipe(Effect.ignore({ log: true }));
      return Option.some(linkTargetPath);
    }).pipe(Effect.orElseSucceed(() => Option.none<string>()));

    const settingsReady = yield* Deferred.make<void>();
    const linkTargetReady = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const [settingsEvents, resolveEvents] = yield* watchFileChanges(
        settingsPath,
        settingsReady,
      ).pipe(
        Stream.ignoreCause({ log: true }),
        Stream.broadcastN({ n: 2, capacity: 1, strategy: "sliding" }),
      );
      // Buffer settings path changes while resolving the first target.
      const linkTargetEvents = Stream.fromEffect(
        Deferred.await(settingsReady).pipe(Effect.andThen(watchLinkTarget)),
      ).pipe(
        Stream.concat(resolveEvents.pipe(Stream.mapEffect(() => watchLinkTarget))),
        Stream.changes,
        Stream.switchMap(
          Option.match({
            onNone: () =>
              Stream.fromEffect(Deferred.succeed(linkTargetReady, undefined)).pipe(Stream.drain),
            onSome: (linkTargetPath) => watchLinkTargetChanges(linkTargetPath, linkTargetReady),
          }),
        ),
      );

      // Saves emit multiple events; fs.watch may fire before content is flushed.
      yield* Stream.merge(settingsEvents, linkTargetEvents).pipe(
        Stream.debounce(Duration.millis(100)),
        Stream.runForEach(() => revalidateAndEmitSafely),
      );
    }).pipe(
      Effect.scoped,
      Effect.ignoreCause({ log: true }),
      Effect.ensuring(Deferred.succeed(linkTargetReady, undefined)),
      Effect.forkIn(watcherScope),
    );
    // Edits made once `start` returns must reach a registered watch.
    yield* Deferred.await(linkTargetReady);
  });

  const start = Effect.gen(function* () {
    const shouldStart = yield* Ref.modify(startedRef, (started) => [!started, true]);
    if (!shouldStart) {
      return yield* Deferred.await(startedDeferred);
    }

    const startup = Effect.gen(function* () {
      yield* startWatcher;
      yield* reloadSettings;
    });

    const startupExit = yield* Effect.exit(startup);
    if (startupExit._tag === "Failure") {
      yield* Deferred.failCause(startedDeferred, startupExit.cause).pipe(Effect.orDie);
      return yield* Effect.failCause(startupExit.cause);
    }

    yield* Deferred.succeed(startedDeferred, undefined).pipe(Effect.orDie);
  });

  return {
    managedPolicy,
    start,
    ready: Deferred.await(startedDeferred),
    getSettings: getMaterializedSettings,
    currentSettings: () => {
      if (!materialized || secretWriteGeneration % 2 !== 0) return undefined;
      // Successful entries never expire. Invalidation can precede the next materialization.
      const entry = MutableHashMap.get(settingsCache.map, cacheKey);
      const loaded = Option.isSome(entry) ? entry.value.fiber.pollUnsafe() : undefined;
      return loaded && Exit.isSuccess(loaded) && loaded.value.settings === materialized.source
        ? materialized.value
        : undefined;
    },
    getThreadPolicyDefault,
    getSecretUseSnapshot: (selection) =>
      writeSemaphore.withPermits(1)(
        getMaterializedSettings.pipe(
          Effect.map((settings) => ({
            settings,
            revision: secretUseRevisions.revision(selection),
          })),
        ),
      ),
    updateSettings: (patch, options) =>
      updateAndPersistSettings(
        patch,
        (current) =>
          Effect.try({
            try: () =>
              applyServerSettingsPatch(
                current,
                prepareSecretProviderPatch(current, patch, secretProviders),
              ),
            catch: (cause) =>
              new ServerSettingsError({ settingsPath, operation: "write-secret-provider", cause }),
          }),
        options,
      ),
    updateProviderInstance: (mutation, patch = {}, options) =>
      updateAndPersistSettings(
        patch,
        (current) =>
          Effect.gen(function* () {
            const secretPatch = yield* Effect.try({
              try: () => prepareSecretProviderPatch(current, patch, secretProviders),
              catch: (cause) =>
                new ServerSettingsError({
                  settingsPath,
                  operation: "write-secret-provider",
                  cause,
                }),
            });
            yield* ensureProviderInstanceMutationAllowed(current, mutation, settingsPath);
            const patched = applyServerSettingsPatch(current, secretPatch);
            return applyProviderInstanceMutation(patched, mutation);
          }),
        options,
        mutation,
      ),
    updateProjectMcpServer: (projectId, name, server) =>
      updateAndPersistSettings({}, (current) =>
        Effect.succeed(setProjectMcpServer(current, projectId, name, server)),
      ),
    getFileIssue: Cache.get(settingsCache, cacheKey).pipe(
      Effect.map((loaded) => loaded.fileIssue),
      Effect.orElseSucceed(() => undefined),
    ),
    withSettingsSnapshot,
    ...changes,
  } satisfies ServerSettingsService["Service"];
});

export const layer = Layer.effect(ServerSettingsService, make);

/**
 * Whether the user turned off `server`'s MCP sign-in notice on this environment, or turned the
 * agent's own server of that name off.
 */
export const mcpSignInNoticeDismissed = (
  settings: Option.Option<ServerSettingsService["Service"]>,
  server: string,
) =>
  Option.isNone(settings)
    ? Effect.succeed(false)
    : settings.value.getSettings.pipe(
        Effect.map(
          (current) =>
            current.dismissedMcpSignIns.includes(server) || isAgentMcpServerOff(current, server),
        ),
        Effect.orElseSucceed(() => false),
      );
