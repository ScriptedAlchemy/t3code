import * as Schema from "effect/Schema";

import { CommandId, EnvironmentId, ProjectId, ThreadId } from "./baseSchemas.ts";
import { ThreadKindDeclaration } from "./threadPolicy.ts";

const Identifier = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isTrimmed(),
  Schema.isMaxLength(128),
);

export const PLUGIN_OPERATION_MAX_BYTES = 65_536;
export const PLUGIN_OPERATION_MAX_DEADLINE_MS = 30_000;
export const PLUGIN_OPERATION_DEFAULT_DEADLINE_MS = 10_000;

export const PluginOperationJson = Schema.Json.check(
  Schema.makeFilter(
    (value) =>
      new TextEncoder().encode(JSON.stringify(value)).byteLength <= PLUGIN_OPERATION_MAX_BYTES,
    { message: "Plugin operation payload exceeds the size limit." },
  ),
);

export const PluginOperationScope = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  threadId: ThreadId,
});
export type PluginOperationScope = typeof PluginOperationScope.Type;

export const PluginReadScope = Schema.Union([
  Schema.Struct({
    ...PluginOperationScope.fields,
    type: Schema.optionalKey(Schema.Literal("thread")),
  }),
  Schema.Struct({
    type: Schema.Literal("project"),
    environmentId: EnvironmentId,
    projectId: ProjectId,
    threadId: Schema.optionalKey(Schema.Never),
  }),
]);

export const PluginOperationDeclaration = Schema.Struct({
  localId: Identifier.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9._-]*$/)),
  version: Identifier,
  scope: Schema.Literals(["thread", "project"]),
  access: Schema.Literal("read"),
});
export type PluginOperationDeclaration = typeof PluginOperationDeclaration.Type;

export const PluginOperationInput = Schema.Struct({
  pluginId: Identifier,
  releaseId: Identifier,
  generation: Identifier,
  operationId: PluginOperationDeclaration.fields.localId,
  operationVersion: PluginOperationDeclaration.fields.version,
  requestId: Identifier,
  scope: PluginReadScope,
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
  },
) {}

export const PluginCommandInput = Schema.Struct({
  pluginId: Identifier,
  releaseId: Identifier,
  generation: Identifier,
  domainId: Identifier,
  commandName: Identifier,
  commandVersion: Identifier,
  requestId: Identifier,
  commandId: CommandId,
  scope: PluginOperationScope,
  input: PluginOperationJson,
  expectedRevision: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  deadlineMs: PluginOperationInput.fields.deadlineMs,
});
export type PluginCommandInput = typeof PluginCommandInput.Type;

export const PluginCommandResult = Schema.Struct({
  requestId: Identifier,
  commandId: CommandId,
  value: PluginOperationJson,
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
}) {}

export const ServerFeatureDomain = Schema.Struct({
  localId: Identifier,
  stateVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  commands: Schema.Array(Schema.Struct({ localId: Identifier, version: Identifier })),
});
export type ServerFeatureDomain = typeof ServerFeatureDomain.Type;

export const PLUGIN_SUBSCRIPTION_MAX_EVENTS = 64;
export const PLUGIN_SUBSCRIPTION_MAX_BYTES = 1_048_576;

export const PluginSubscriptionDeclaration = Schema.Struct({
  localId: PluginOperationDeclaration.fields.localId,
  version: Identifier,
  domainId: Identifier,
});
export type PluginSubscriptionDeclaration = typeof PluginSubscriptionDeclaration.Type;

export const PluginSubscriptionInput = Schema.Struct({
  pluginId: Identifier,
  releaseId: Identifier,
  generation: Identifier,
  subscriptionId: PluginSubscriptionDeclaration.fields.localId,
  subscriptionVersion: Identifier,
  requestId: Identifier,
  scope: PluginOperationScope,
  cursor: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2048))),
});
export type PluginSubscriptionInput = typeof PluginSubscriptionInput.Type;

export const PluginSubscriptionSnapshot = Schema.Struct({
  pluginId: Identifier,
  domainId: Identifier,
  scope: PluginOperationScope,
  stateVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  state: Schema.Json.check(
    Schema.makeFilter(
      (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 262_144,
      { message: "Feature state exceeds the size limit." },
    ),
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

export const PluginSubscriptionFrame = Schema.Union([
  Schema.Struct({
    type: Schema.Literals(["snapshot", "resume", "update"]),
    requestId: Identifier,
    cursor: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2048)),
    snapshot: PluginSubscriptionSnapshot,
    events: Schema.Array(PluginSubscriptionObservation).check(
      Schema.isMaxLength(PLUGIN_SUBSCRIPTION_MAX_EVENTS),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("resync"),
    requestId: Identifier,
    reason: Schema.Literals(["expired", "overflow", "invalid-cursor"]),
  }),
]).check(
  Schema.makeFilter(
    (frame) =>
      new TextEncoder().encode(JSON.stringify(frame)).byteLength <= PLUGIN_SUBSCRIPTION_MAX_BYTES,
    { message: "Feature subscription frame exceeds the size limit." },
  ),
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

export const ServerFeaturePlugin = Schema.Struct({
  pluginId: Identifier,
  releaseId: Identifier,
  hostApiVersion: Identifier,
  available: Schema.Boolean,
  generation: Schema.optionalKey(Identifier),
  operations: Schema.Array(
    Schema.Struct({ ...PluginOperationDeclaration.fields, scope: Schema.Literal("thread") }),
  ),
  projectOperations: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ ...PluginOperationDeclaration.fields, scope: Schema.Literal("project") }),
    ),
  ),
  domains: Schema.optionalKey(Schema.Array(ServerFeatureDomain)),
  subscriptions: Schema.optionalKey(Schema.Array(PluginSubscriptionDeclaration)),
  threadKinds: Schema.optionalKey(Schema.Array(ThreadKindDeclaration)),
});
export type ServerFeaturePlugin = typeof ServerFeaturePlugin.Type;

const RegistryRelease = {
  pluginId: Identifier,
  releaseId: Identifier,
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
};

export const PluginSetEnabledInput = Schema.Struct({
  ...RegistryRelease,
  enabled: Schema.Boolean,
});
export type PluginSetEnabledInput = typeof PluginSetEnabledInput.Type;

export const PluginRegistryItem = Schema.Struct({
  ...RegistryRelease,
  name: Schema.String,
  description: Schema.String,
  source: Schema.String.check(
    Schema.makeFilter((source) => {
      try {
        return new URL(`https://${source}`).hostname === source.toLowerCase();
      } catch {
        return false;
      }
    }),
  ),
  enabledByDefault: Schema.Boolean,
  status: Schema.Literals([
    "disabled",
    "pending-enable",
    "pending-disable",
    "active",
    "unavailable",
  ]),
});
export type PluginRegistryItem = typeof PluginRegistryItem.Type;

export const PluginRegistryList = Schema.Struct({
  plugins: Schema.Array(PluginRegistryItem),
});
export type PluginRegistryList = typeof PluginRegistryList.Type;

export class PluginRegistryError extends Schema.TaggedError<
  PluginRegistryError,
  { readonly brand: unique symbol }
>()("PluginRegistryError", {
  reason: Schema.Literals(["unavailable", "invalid", "unsupported", "conflict"]),
}) {}
