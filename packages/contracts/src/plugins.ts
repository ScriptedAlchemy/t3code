import * as Schema from "effect/Schema";

import { CommandId, EnvironmentId, ProjectId, ThreadId } from "./baseSchemas.ts";
import {
  PluginCommandConfirmation,
  PluginScreenDeclaration,
  PluginSettingsPageFields,
} from "./pluginScreens.ts";
import { ThreadKindDeclaration } from "./threadPolicy.ts";

const Identifier = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isTrimmed(),
  Schema.isMaxLength(128),
);

export const PLUGIN_OPERATION_MAX_BYTES = 65_536;
export const PLUGIN_OPERATION_MAX_DEADLINE_MS = 30_000;
export const PLUGIN_OPERATION_DEFAULT_DEADLINE_MS = 10_000;
/** How long a host waits for one plugin to start, without its dependencies, before it goes on without it. */
export const FEATURE_PLUGIN_STARTUP_TIMEOUT_MS = 10_000;
/** How long that same attempt may go on in the background, counted from its start, before it is stopped. */
export const FEATURE_PLUGIN_START_LIMIT_MS = 120_000;

export const fitsPluginOperation = (value: Schema.Json) =>
  new TextEncoder().encode(JSON.stringify(value)).byteLength <= PLUGIN_OPERATION_MAX_BYTES;

export const PluginOperationJson = Schema.Json.check(
  Schema.makeFilter(fitsPluginOperation, {
    message: "Plugin operation payload exceeds the size limit.",
  }),
);

export const PluginOperationScope = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  threadId: ThreadId,
});
export type PluginOperationScope = typeof PluginOperationScope.Type;

/** A project read or command names no thread. Hosted legacy operations stay thread-scoped. */
export const PluginProjectScope = Schema.Struct({
  type: Schema.Literal("project"),
  environmentId: EnvironmentId,
  projectId: ProjectId,
  threadId: Schema.optionalKey(Schema.Never),
});
export type PluginProjectScope = typeof PluginProjectScope.Type;

export const PluginReadScope = Schema.Union([
  Schema.Struct({
    ...PluginOperationScope.fields,
    type: Schema.optionalKey(Schema.Literal("thread")),
  }),
  PluginProjectScope,
]);
export type PluginReadScope = typeof PluginReadScope.Type;

/** What belongs to the whole environment. It names no project and no thread. */
export const PluginEnvironmentScope = Schema.Struct({
  type: Schema.Literal("environment"),
  environmentId: EnvironmentId,
  projectId: Schema.optionalKey(Schema.Never),
  threadId: Schema.optionalKey(Schema.Never),
});
export type PluginEnvironmentScope = typeof PluginEnvironmentScope.Type;

/** What an operation or a command can run in. It must match what the plugin declared. */
export const PluginInvocationScope = Schema.Union([
  ...PluginReadScope.members,
  PluginEnvironmentScope,
]);
export type PluginInvocationScope = typeof PluginInvocationScope.Type;

export const PluginOperationDeclaration = Schema.Struct({
  localId: Identifier.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9._-]*$/)),
  version: Identifier,
  scope: Schema.Literal("thread"),
  access: Schema.Literal("read"),
});
export type PluginOperationDeclaration = typeof PluginOperationDeclaration.Type;

export const FeatureOperationDeclaration = Schema.Struct({
  ...PluginOperationDeclaration.fields,
  scope: Schema.Literals(["thread", "project", "environment"]),
});
export type FeatureOperationDeclaration = typeof FeatureOperationDeclaration.Type;

export const PluginSubscriptionDeclaration = Schema.Struct({
  localId: PluginOperationDeclaration.fields.localId,
  version: Identifier,
  domainId: Identifier,
});
export type PluginSubscriptionDeclaration = typeof PluginSubscriptionDeclaration.Type;

export const PluginOperationInput = Schema.Struct({
  pluginId: Identifier,
  releaseId: Identifier,
  generation: Identifier,
  operationId: PluginOperationDeclaration.fields.localId,
  operationVersion: PluginOperationDeclaration.fields.version,
  requestId: Identifier,
  scope: PluginInvocationScope,
  input: PluginOperationJson,
  deadlineMs: Schema.optionalKey(
    Schema.Int.check(
      Schema.isGreaterThan(0),
      Schema.isLessThanOrEqualTo(PLUGIN_OPERATION_MAX_DEADLINE_MS),
    ),
  ),
});
export type PluginOperationInput = typeof PluginOperationInput.Type;

export const PluginOperationResult = Schema.Struct({
  requestId: Identifier,
  value: PluginOperationJson,
});
export type PluginOperationResult = typeof PluginOperationResult.Type;

export class PluginOperationError extends Schema.TaggedError<PluginOperationError>()(
  "PluginOperationError",
  {
    requestId: Identifier,
    code: Schema.Literals([
      "unavailable",
      "incompatible",
      "invalid-input",
      "forbidden",
      "invalid-scope",
      "deadline",
      "cancelled",
      "internal",
      "plugin-error",
    ]),
    retryable: Schema.Boolean,
    pluginError: Schema.optionalKey(PluginOperationJson),
    // Beside `internal`, not a new code: older clients reject codes they do not know.
    resultTooLarge: Schema.optionalKey(Schema.Boolean),
  },
) {}

export const PluginCommandInput = Schema.Struct({
  pluginId: Identifier,
  releaseId: Identifier,
  /** Null only looks up a prior receipt. A new mutation must name a live generation. */
  generation: Schema.NullOr(Identifier),
  domainId: Identifier,
  commandName: Identifier,
  commandVersion: Identifier,
  requestId: Identifier,
  commandId: CommandId,
  /** Must match the command's declared scope. */
  scope: PluginInvocationScope,
  input: PluginOperationJson,
  /** The caller confirmed what the command declares. Refused without it, except for a saved result. */
  confirmed: Schema.optionalKey(Schema.Literal(true)),
  /** Thread commands only. No other command has a domain revision. */
  expectedRevision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  deadlineMs: PluginOperationInput.fields.deadlineMs,
});
export type PluginCommandInput = typeof PluginCommandInput.Type;

export const PluginCommandResult = Schema.Struct({
  requestId: Identifier,
  commandId: CommandId,
  value: PluginOperationJson,
  /** The thread's domain revision, or 0 for a project or environment command. */
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  replayed: Schema.Boolean,
});
export type PluginCommandResult = typeof PluginCommandResult.Type;

export class PluginCommandError extends Schema.TaggedError<
  PluginCommandError,
  { readonly brand: unique symbol }
>()("PluginCommandError", {
  requestId: Identifier,
  commandId: CommandId,
  code: Schema.Literals([
    "unavailable",
    "incompatible",
    "invalid-input",
    "forbidden",
    "invalid-scope",
    "deadline",
    "cancelled",
    "internal",
    "plugin-error",
    "conflict",
    "command-conflict",
    "refused",
    "erased",
  ]),
  retryable: Schema.Boolean,
  pluginError: Schema.optionalKey(PluginOperationJson),
  // Beside `forbidden`, not a new code: older clients reject codes they do not know.
  confirmationRequired: Schema.optionalKey(Schema.Literal(true)),
}) {}

export const ServerFeatureDomain = Schema.Struct({
  localId: Identifier,
  stateVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  commands: Schema.Array(
    Schema.Struct({
      localId: Identifier,
      version: Identifier,
      /** Absent for a thread command. */
      scope: Schema.optionalKey(Schema.Literals(["project", "environment"])),
      confirm: Schema.optionalKey(PluginCommandConfirmation),
    }),
  ),
});
export type ServerFeatureDomain = typeof ServerFeatureDomain.Type;

export const PLUGIN_SUBSCRIPTION_MAX_EVENTS = 64;
export const PLUGIN_SUBSCRIPTION_MAX_BYTES = 1_048_576;
const PLUGIN_SUBSCRIPTION_MAX_STATE_BYTES = 262_144;

const SubscriptionCursor = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2048));
const utf8Bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

export const PluginSubscriptionInput = Schema.Struct({
  pluginId: Identifier,
  releaseId: Identifier,
  generation: Identifier,
  subscriptionId: PluginSubscriptionDeclaration.fields.localId,
  subscriptionVersion: Identifier,
  requestId: Identifier,
  scope: PluginOperationScope,
  cursor: Schema.optionalKey(SubscriptionCursor),
});
export type PluginSubscriptionInput = typeof PluginSubscriptionInput.Type;

const PluginProjectCollectionId = PluginOperationDeclaration.fields.localId;
export const PluginProjectCollectionWatchInput = Schema.Struct({
  pluginId: Identifier,
  releaseId: Identifier,
  generation: Identifier,
  collectionId: PluginProjectCollectionId,
  requestId: Identifier,
  scope: PluginReadScope,
  cursor: Schema.optionalKey(SubscriptionCursor),
});
export type PluginProjectCollectionWatchInput = typeof PluginProjectCollectionWatchInput.Type;

const SubscriptionResync = Schema.Struct({
  type: Schema.Literal("resync"),
  requestId: Identifier,
  reason: Schema.Literals(["expired", "overflow", "invalid-cursor"]),
});

export const PluginProjectCollectionWatchFrame = Schema.Union([
  Schema.Struct({
    type: Schema.Literals(["snapshot", "resume", "update"]),
    requestId: Identifier,
    cursor: SubscriptionCursor,
    revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  SubscriptionResync,
]);
export type PluginProjectCollectionWatchFrame = typeof PluginProjectCollectionWatchFrame.Type;

export const PluginSubscriptionSnapshot = Schema.Struct({
  pluginId: Identifier,
  domainId: Identifier,
  scope: PluginOperationScope,
  stateVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  state: Schema.Json.check(
    Schema.makeFilter((value) => utf8Bytes(value) <= PLUGIN_SUBSCRIPTION_MAX_STATE_BYTES, {
      message: "Feature state exceeds the size limit.",
    }),
  ),
  relations: Schema.Array(Schema.Struct({ localId: Identifier, targetThreadId: ThreadId })),
});
export type PluginSubscriptionSnapshot = typeof PluginSubscriptionSnapshot.Type;

export const PluginSubscriptionObservation = Schema.Struct({
  pluginId: Identifier,
  domainId: Identifier,
  scope: PluginOperationScope,
  cursor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  eventId: Schema.String,
  commandId: CommandId,
  revision: Schema.Int.check(Schema.isGreaterThan(0)),
  coreSequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  occurredAt: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
  event: Schema.Struct({
    localId: Identifier,
    version: Schema.Int.check(Schema.isGreaterThan(0)),
    payload: PluginOperationJson,
  }),
});
export type PluginSubscriptionObservation = typeof PluginSubscriptionObservation.Type;

/** A `resync` ends the stream and can be its only frame if the cursor is invalid or expired. */
export const PluginSubscriptionFrame = Schema.Union([
  Schema.Struct({
    type: Schema.Literals(["snapshot", "resume", "update"]),
    requestId: Identifier,
    cursor: SubscriptionCursor,
    snapshot: PluginSubscriptionSnapshot,
    events: Schema.Array(PluginSubscriptionObservation).check(
      Schema.isMaxLength(PLUGIN_SUBSCRIPTION_MAX_EVENTS),
    ),
  }),
  SubscriptionResync,
]).check(
  Schema.makeFilter((frame) => utf8Bytes(frame) <= PLUGIN_SUBSCRIPTION_MAX_BYTES, {
    message: "Feature subscription frame exceeds the size limit.",
  }),
);
export type PluginSubscriptionFrame = typeof PluginSubscriptionFrame.Type;

export class PluginSubscriptionError extends Schema.TaggedError<
  PluginSubscriptionError,
  { readonly brand: unique symbol }
>()("PluginSubscriptionError", {
  requestId: Identifier,
  code: Schema.Literals([
    "unavailable",
    "incompatible",
    "invalid-input",
    "invalid-scope",
    "forbidden",
    /** The snapshot alone exceeds one frame; shrink the domain and resubscribe. */
    "oversized",
    "internal",
  ]),
  retryable: Schema.Boolean,
}) {}

export const PLUGIN_NAVIGATION_SEARCH_PAGE_LIMIT = 64;

const isNavigationPageId = Schema.is(
  Schema.String.check(
    Schema.isMaxLength(257),
    Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9._-]*(?:\/[a-zA-Z][a-zA-Z0-9._-]*){2,}$/),
  ),
);
const NavigationPageSearchTerms = Schema.Record(
  Schema.String,
  Schema.Array(
    Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty(), Schema.isMaxLength(100)),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(24)),
).check(
  Schema.isMaxProperties(PLUGIN_NAVIGATION_SEARCH_PAGE_LIMIT),
  Schema.makeFilter((pages) => Object.keys(pages).every(isNavigationPageId)),
);

/**
 * What a role runs on until the user chooses. An effort is a target: the host uses the nearest one a
 * model offers. `auto` names no model, so it follows the providers and models the user has now. Each
 * further `auto` seat takes another maker, and is left out when there is none.
 */
export const PluginModelRoleDefault = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("inherit") }),
  Schema.Struct({
    kind: Schema.Literal("auto"),
    effort: Schema.optionalKey(Schema.Literals(["low", "medium", "high", "xhigh", "max"])),
  }),
  Schema.Struct({
    kind: Schema.Literal("model"),
    model: Schema.String.check(Schema.isNonEmpty(), Schema.isPattern(/^[^\s,#]+$/)),
    effort: Schema.optionalKey(Schema.Literals(["low", "medium", "high", "xhigh", "max"])),
  }),
]);
export type PluginModelRoleDefault = typeof PluginModelRoleDefault.Type;

/** A job that a plugin's agents delegate. The user picks its models; the host resolves them per task. */
export const PluginModelRole = Schema.Struct({
  localId: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/), Schema.isMaxLength(64)),
  title: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(80)),
  description: Schema.optionalKey(
    Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(300)),
  ),
  /** A panel runs every seat. A pool runs one seat per task. */
  kind: Schema.Literals(["panel", "pool"]),
  defaults: Schema.NonEmptyArray(PluginModelRoleDefault).check(Schema.isMaxLength(8)),
});
export type PluginModelRole = typeof PluginModelRole.Type;

/**
 * Skills a plugin supplies to every provider. The operation returns the pack's index and bytes; the
 * host writes the files, so the plugin never chooses where they go.
 */
export const PluginSkillPack = Schema.Struct({
  /** Skills appear as `<prefix>:<name>`. A message naming the prefix also points agents at the pack. */
  prefix: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/), Schema.isMaxLength(32)),
  operationId: PluginOperationDeclaration.fields.localId,
  /** Only replaces a native plugin with the same name as this pack's prefix. */
  replacesNative: Schema.optionalKey(
    Schema.NonEmptyArray(Schema.Literals(["codex", "claude"])).check(Schema.isMaxLength(2)),
  ),
});
export type PluginSkillPack = typeof PluginSkillPack.Type;

/** The name an agent passes as `target.role`, and the key of the user's saved choice. */
export const pluginModelRoleId = (pluginId: string, localId: string) => `${pluginId}/${localId}`;

export const ServerFeaturePlugin = Schema.Struct({
  pluginId: Identifier,
  /** What the plugin calls its main page or panel. */
  title: Schema.optionalKey(Schema.NonEmptyString),
  releaseId: Identifier,
  hostApiVersion: Identifier,
  /** This release requires per-folder decisions for project data. */
  projectFolder: Schema.optionalKey(Schema.Literal(true)),
  /** An active project worker can supply canonical owners of pending requests. */
  projectExecutionEvidence: Schema.optionalKey(Schema.Struct({ includeArchived: Schema.Boolean })),
  available: Schema.Boolean,
  /** Why an enabled plugin is not available yet. Absent once it is, or when it is off. */
  startup: Schema.optionalKey(
    Schema.Struct({
      /** `changed`: the saved selection no longer holds this release, so a restart decides. */
      status: Schema.Literals(["starting", "waiting", "failed", "changed"]),
      phase: Schema.Literals(["load", "activate"]),
      /** False for a `failed` plugin that only a restart can start again. */
      canRetry: Schema.Boolean,
    }),
  ),
  generation: Schema.optionalKey(Identifier),
  operations: Schema.Array(FeatureOperationDeclaration),
  navigationPageSearchTerms: Schema.optionalKey(NavigationPageSearchTerms),
  domains: Schema.optionalKey(Schema.Array(ServerFeatureDomain)),
  subscriptions: Schema.optionalKey(Schema.Array(PluginSubscriptionDeclaration)),
  projectStorageWatch: Schema.optionalKey(
    Schema.NonEmptyArray(PluginProjectCollectionId).check(Schema.isMaxLength(16)),
  ),
  /** Declares background work that can call a model. Its servers also answer `plugins.generationUsage`. */
  usesModels: Schema.optionalKey(Schema.Boolean),
  threadKinds: Schema.optionalKey(Schema.Array(ThreadKindDeclaration)),
  modelRoles: Schema.optionalKey(Schema.Array(PluginModelRole)),
  skillPack: Schema.optionalKey(PluginSkillPack),
  /** This release declares native input, so the host keeps this Mac's access for it. */
  nativeInput: Schema.optionalKey(Schema.Literal(true)),
  /** Drawn by the host even where the plugin's UI cannot run. */
  settingsPages: Schema.optionalKey(Schema.Array(PluginSettingsPageFields)),
  screens: Schema.optionalKey(Schema.Array(PluginScreenDeclaration)),
  /** The running release's installed web inventory. Never a plugin-provided address. */
  webInventory: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))),
});
export type ServerFeaturePlugin = typeof ServerFeaturePlugin.Type;

/** Model calls since midnight on the server. Plugins that made none are absent. */
export const PluginGenerationUsage = Schema.Struct({
  plugins: Schema.Array(
    Schema.Struct({
      pluginId: Identifier,
      calls: Schema.Int,
      /** Input and output tokens from the calls whose provider reported them; null when none did. */
      tokens: Schema.NullOr(Schema.Int),
    }),
  ),
});
export type PluginGenerationUsage = typeof PluginGenerationUsage.Type;

export class PluginGenerationUsageError extends Schema.TaggedError<PluginGenerationUsageError>()(
  "PluginGenerationUsageError",
  { cause: Schema.optionalKey(Schema.Defect()) },
) {
  override get message(): string {
    return "Could not read plugin model use.";
  }
}
