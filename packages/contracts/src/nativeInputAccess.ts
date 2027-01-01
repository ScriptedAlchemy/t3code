import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime } from "./baseSchemas.ts";
import { NativePreviewFailure, NativePreviewPermission } from "./pluginPreview.ts";
import { PluginOperationInput } from "./plugins.ts";

/** Full access observes and clicks. Observe keeps capture and drops input. */
export const NativeInputAccessLevel = Schema.Literals(["full", "observe"]);
export type NativeInputAccessLevel = typeof NativeInputAccessLevel.Type;

/** Digest of the execution Mac and OS user that holds a grant. Never the raw hardware ID. */
export const NativeInputExecutionHostId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));

const GrantId = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(64));

/**
 * The grant belongs to the Mac and covers every plugin that declares native input. `pluginId` names
 * the plugin whose page sent this, so the answer reports that plugin's state and macOS permissions.
 */
const target = { pluginId: PluginOperationInput.fields.pluginId };

export const NativeInputAccessInput = Schema.Union([
  Schema.Struct({ ...target, action: Schema.Literal("status") }),
  // Names the Mac the user saw, so a stale dialog cannot grant a different host.
  Schema.Struct({
    ...target,
    action: Schema.Literal("enable"),
    environmentId: EnvironmentId,
    executionHost: NativeInputExecutionHostId,
  }),
  Schema.Struct({
    ...target,
    action: Schema.Literal("set-level"),
    level: Schema.Literal("observe"),
  }),
  Schema.Struct({
    ...target,
    action: Schema.Literal("set-level"),
    level: Schema.Literal("full"),
    environmentId: EnvironmentId,
    executionHost: NativeInputExecutionHostId,
    grantId: GrantId,
  }),
  Schema.Struct({ ...target, action: Schema.Literal("revoke") }),
]);
export type NativeInputAccessInput = typeof NativeInputAccessInput.Type;
/** A change as a control states it, before the page adds the plugin it belongs to. */
export type NativeInputAccessAction = NativeInputAccessInput extends infer Input
  ? Input extends unknown
    ? Omit<Input, "pluginId">
    : never
  : never;

export const NativeInputAccessStatus = Schema.Struct({
  /** Null where this server cannot identify a Mac and OS user, so it cannot hold a grant. */
  executionHost: Schema.NullOr(
    Schema.Struct({
      environmentId: EnvironmentId,
      id: NativeInputExecutionHostId,
      name: Schema.String,
    }),
  ),
  companion: Schema.Literals(["installed", "unavailable", "absent", "disabled"]),
  pendingRestriction: Schema.optionalKey(Schema.Literals(["observe", "revoke"])),
  access: Schema.NullOr(
    Schema.Struct({ id: GrantId, level: NativeInputAccessLevel, grantedAt: IsoDateTime }),
  ),
  os: Schema.Union([
    Schema.Struct({ state: Schema.Literal("ready") }),
    Schema.Struct({
      state: Schema.Literal("missing"),
      permissions: Schema.Array(NativePreviewPermission),
    }),
    Schema.Struct({ state: Schema.Literal("unknown"), reason: NativePreviewFailure }),
  ]),
});
export type NativeInputAccessStatus = typeof NativeInputAccessStatus.Type;

export class NativeInputAccessError extends Schema.TaggedError<NativeInputAccessError>()(
  "NativeInputAccessError",
  { message: Schema.String },
) {}
