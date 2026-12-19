import * as Schema from "effect/Schema";

import { CommandId, EnvironmentId, ProjectId, ThreadId } from "./baseSchemas.ts";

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

/** A project read names no thread. Commands, evidence and hosted legacy operations stay thread-scoped. */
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

export const PluginOperationDeclaration = Schema.Struct({
  localId: Identifier.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9._-]*$/)),
  version: Identifier,
  scope: Schema.Literal("thread"),
  access: Schema.Literal("read"),
});
export type PluginOperationDeclaration = typeof PluginOperationDeclaration.Type;

export const FeatureOperationDeclaration = Schema.Struct({
  ...PluginOperationDeclaration.fields,
  scope: Schema.Literals(["thread", "project"]),
});
export type FeatureOperationDeclaration = typeof FeatureOperationDeclaration.Type;

export const PluginSubscriptionDeclaration = Schema.Struct({
  localId: PluginOperationDeclaration.fields.localId,
  version: Identifier,
  domainId: Identifier,
});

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
  /** Null only looks up a prior receipt. A new mutation must name a live generation. */
  generation: Schema.NullOr(Identifier),
  domainId: Identifier,
  commandName: Identifier,
  commandVersion: Identifier,
  requestId: Identifier,
  commandId: CommandId,
  scope: Schema.Struct({
    ...PluginOperationScope.fields,
    type: Schema.optionalKey(Schema.Literal("thread")),
  }),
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

export const ServerFeaturePlugin = Schema.Struct({
  pluginId: Identifier,
  releaseId: Identifier,
  hostApiVersion: Identifier,
  available: Schema.Boolean,
  generation: Schema.optionalKey(Identifier),
  operations: Schema.Array(FeatureOperationDeclaration),
  domains: Schema.optionalKey(Schema.Array(ServerFeatureDomain)),
});
export type ServerFeaturePlugin = typeof ServerFeaturePlugin.Type;
