import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime } from "./baseSchemas.ts";
import { NativePreviewFailure, NativePreviewPermission } from "./pluginPreview.ts";

/** Full access observes and clicks. Observe keeps capture and drops input. */
export const PeekabooAccessLevel = Schema.Literals(["full", "observe"]);
export type PeekabooAccessLevel = typeof PeekabooAccessLevel.Type;

/** Digest of the execution Mac and OS user that holds a grant. Never the raw hardware ID. */
export const PeekabooExecutionHostId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));

export const PeekabooAccessInput = Schema.Union([
  Schema.Struct({ action: Schema.Literal("status") }),
  // Names the Mac the user saw, so a stale dialog cannot grant a different host.
  Schema.Struct({
    action: Schema.Literal("enable"),
    environmentId: EnvironmentId,
    executionHost: PeekabooExecutionHostId,
  }),
  Schema.Struct({ action: Schema.Literal("set-level"), level: PeekabooAccessLevel }),
  Schema.Struct({ action: Schema.Literal("revoke") }),
]);
export type PeekabooAccessInput = typeof PeekabooAccessInput.Type;

export const PeekabooAccessStatus = Schema.Struct({
  /** Null where this server cannot identify a Mac and OS user, so it cannot hold a grant. */
  executionHost: Schema.NullOr(
    Schema.Struct({
      environmentId: EnvironmentId,
      id: PeekabooExecutionHostId,
      name: Schema.String,
    }),
  ),
  companion: Schema.Literals(["installed", "unavailable", "absent"]),
  access: Schema.NullOr(Schema.Struct({ level: PeekabooAccessLevel, grantedAt: IsoDateTime })),
  os: Schema.Union([
    Schema.Struct({ state: Schema.Literal("ready") }),
    Schema.Struct({
      state: Schema.Literal("missing"),
      permissions: Schema.Array(NativePreviewPermission),
    }),
    Schema.Struct({ state: Schema.Literal("unknown"), reason: NativePreviewFailure }),
  ]),
});
export type PeekabooAccessStatus = typeof PeekabooAccessStatus.Type;

export class PeekabooAccessError extends Schema.TaggedError<PeekabooAccessError>()(
  "PeekabooAccessError",
  { message: Schema.String },
) {}
