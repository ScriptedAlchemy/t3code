import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, ThreadId } from "./baseSchemas.ts";
import { PluginOperationDeclaration, PluginOperationScope } from "./plugins.ts";

const Identifier = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isTrimmed(),
  Schema.isMaxLength(128),
);
const Label = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256));
const Dimension = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(8192));

export const PLUGIN_PREVIEW_MEDIA_PATH = "/api/plugin-preview";
export const PLUGIN_PREVIEW_OBSERVATION_HEADER = "x-t3-preview-observation";
export const PLUGIN_PREVIEW_MAX_FRAME_BYTES = 4_194_304;

export const PluginPreviewDeclaration = Schema.Struct({
  localId: PluginOperationDeclaration.fields.localId,
  version: PluginOperationDeclaration.fields.version,
  title: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
});
export type PluginPreviewDeclaration = typeof PluginPreviewDeclaration.Type;

/** One live source on one execution host. Distinct targets never share a session. */
export const PluginPreviewTarget = Schema.Struct({
  executionHostId: Identifier,
  sourceSessionId: Identifier,
  targetId: Identifier,
  title: Label,
});
export type PluginPreviewTarget = typeof PluginPreviewTarget.Type;

/** The incarnation changes when the host restarts, so a stale handle cannot name a new session. */
export const PluginPreviewHandle = Schema.Struct({
  sessionId: Identifier,
  incarnation: Identifier,
});
export type PluginPreviewHandle = typeof PluginPreviewHandle.Type;

export const PluginPreviewObservation = Schema.Struct({
  mediaId: Identifier,
  sequence: Schema.Int.check(Schema.isGreaterThan(0)),
  capturedAt: IsoDateTime,
  width: Dimension,
  height: Dimension,
  purpose: Schema.Literals(["agent", "viewer"]),
  operationId: Schema.optionalKey(Identifier),
});
export type PluginPreviewObservation = typeof PluginPreviewObservation.Type;

const Fraction = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

/** Metadata only. Image bytes, geometry and adapter receipts never enter this snapshot. */
export const PluginPreviewSession = Schema.Struct({
  ...PluginPreviewHandle.fields,
  scope: PluginOperationScope,
  pluginId: Identifier,
  releaseId: Identifier,
  generation: Identifier,
  previewId: Identifier,
  previewTitle: Label,
  target: PluginPreviewTarget,
  status: Schema.Literals(["active", "unavailable", "ended"]),
  observation: Schema.NullOr(PluginPreviewObservation),
  /** Mirrors the agent's frame. A requested point is relative to that image, not proof of input. */
  agentView: Schema.optionalKey(
    Schema.Struct({
      click: Schema.NullOr(Schema.Struct({ x: Fraction, y: Fraction })),
    }),
  ),
});
export type PluginPreviewSession = typeof PluginPreviewSession.Type;

export const PluginPreviewWatchInput = Schema.Struct({ environmentId: EnvironmentId });
export const PluginPreviewSnapshot = Schema.Struct({
  sessions: Schema.Array(PluginPreviewSession).check(Schema.isMaxLength(128)),
});
export type PluginPreviewSnapshot = typeof PluginPreviewSnapshot.Type;

export const PluginPreviewSessionInput = Schema.Struct({
  ...PluginPreviewHandle.fields,
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type PluginPreviewSessionInput = typeof PluginPreviewSessionInput.Type;

/** Window-local logical points, valid only against the fresh agent observation named by mediaId. */
export const PluginPreviewClickInput = Schema.Struct({
  ...PluginPreviewSessionInput.fields,
  mediaId: Identifier,
  x: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8191 })),
  y: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8191 })),
});
export type PluginPreviewClickInput = typeof PluginPreviewClickInput.Type;

export const NativePreviewFailure = Schema.Literals([
  "unsupported-host",
  "peekaboo-companion-unavailable",
  "peekaboo-not-installed",
  "peekaboo-incompatible",
  "peekaboo-bridge-unavailable",
  "screen-locked",
  "capture-failed",
  "background-click-refused",
  "input-dispatched-unverified",
  "input-timeout",
  "input-unconfirmed",
  "screen-recording-denied",
  "accessibility-denied",
  "event-synthesizing-denied",
  "window-lost",
  "window-changed",
  "invalid-image",
  "invalid-point",
  "stale-observation",
  "access-off",
  "observe-only",
]);

/** macOS privacy grants a native preview needs on its execution host. */
export const NativePreviewPermission = Schema.Literals([
  "screen-recording",
  "accessibility",
  "event-synthesizing",
]);
export type NativePreviewPermission = typeof NativePreviewPermission.Type;

/** A native preview's read-only report of its host grants. Reading it never requests a grant. */
export const PluginPreviewReadiness = Schema.Array(
  Schema.Struct({ permission: NativePreviewPermission, granted: Schema.Boolean }),
).check(Schema.isMaxLength(8));
export type PluginPreviewReadiness = typeof PluginPreviewReadiness.Type;

export class PluginPreviewError extends Schema.TaggedError<PluginPreviewError>()(
  "PluginPreviewError",
  {
    reason: Schema.optionalKey(NativePreviewFailure),
    code: Schema.Literals([
      "unavailable",
      "invalid-input",
      "invalid-scope",
      "forbidden",
      "ended",
      "limit",
      "capture",
      "input-uncertain",
      "internal",
    ]),
  },
) {}
