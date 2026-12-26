import { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import {
  PLUGIN_PREVIEW_MAX_FRAME_BYTES,
  PluginPreviewDeclaration,
  PluginPreviewError,
  PluginPreviewHandle,
  PluginPreviewObservation,
  PluginPreviewTarget,
} from "@t3tools/contracts/pluginPreview";
import type { PluginOperationScope } from "@t3tools/contracts/plugins";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

export const FeaturePreviewGeometry = Schema.Struct({
  coordinateSystem: Schema.Literals(["screen", "window", "viewport"]),
  origin: Schema.Struct({ x: Schema.Finite, y: Schema.Finite }),
  logicalSize: Schema.Struct({
    width: Schema.Finite.check(Schema.isGreaterThan(0)),
    height: Schema.Finite.check(Schema.isGreaterThan(0)),
  }),
  pixelScale: Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(16)),
  rotation: Schema.Literals([0, 90, 180, 270]),
});

export const FeaturePreviewCapture = Schema.Struct({
  bytes: Schema.Uint8Array.check(
    Schema.makeFilter(
      (value) => value.byteLength > 0 && value.byteLength <= PLUGIN_PREVIEW_MAX_FRAME_BYTES,
    ),
  ),
  contentType: Schema.Literals(["image/png", "image/jpeg"]),
  width: PluginPreviewObservation.fields.width,
  height: PluginPreviewObservation.fields.height,
  capturedAt: IsoDateTime,
  // The receipt belongs to the adapter. Viewer frames do not grant input authority.
  geometry: Schema.optionalKey(FeaturePreviewGeometry),
  receipt: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4096))),
});
export type FeaturePreviewCapture = typeof FeaturePreviewCapture.Type;

export const FeaturePreviewAgentObservation = Schema.Struct({
  observation: PluginPreviewObservation,
  image: FeaturePreviewCapture,
});
export type FeaturePreviewAgentObservation = typeof FeaturePreviewAgentObservation.Type;

export interface FeaturePreviewImplementation {
  readonly declaration: PluginPreviewDeclaration;
  /** Window-local logical points bound to one private agent-observation receipt. */
  readonly click?: (input: {
    readonly target: PluginPreviewTarget;
    readonly receipt: string;
    /** Recheck host authority after asynchronous native preflight, immediately before dispatch. */
    readonly authorize: Effect.Effect<void, PluginPreviewError>;
    readonly x: number;
    readonly y: number;
  }) => Effect.Effect<void, unknown, Scope.Scope>;
  readonly capture: (input: {
    readonly scope: PluginOperationScope;
    readonly target: PluginPreviewTarget;
    readonly purpose: "agent" | "viewer";
    /** Native adapters recheck after target resolution, immediately before taking the image. */
    readonly authorize: Effect.Effect<void, PluginPreviewError>;
  }) => Effect.Effect<FeaturePreviewCapture, unknown, Scope.Scope>;
  /** Report the execution host's privacy grants without requesting or changing any. */
  readonly readiness?: Effect.Effect<unknown, unknown>;
}

export class FeaturePreviews extends Context.Service<
  FeaturePreviews,
  {
    /** Opaque host lifetime for transient choices. Never serialize it or accept it as tool input. */
    readonly selectionScope?: object;
    readonly open: (
      previewId: string,
      target: PluginPreviewTarget,
    ) => Effect.Effect<PluginPreviewHandle, PluginPreviewError>;
    readonly observe: (
      handle: PluginPreviewHandle,
    ) => Effect.Effect<FeaturePreviewAgentObservation, PluginPreviewError>;
    readonly end: (handle: PluginPreviewHandle) => Effect.Effect<void, PluginPreviewError>;
  }
>()("@t3tools/plugin-api/featurePreview/FeaturePreviews") {}

const Implementation = Schema.Struct({
  declaration: PluginPreviewDeclaration,
  click: Schema.optionalKey(
    Schema.declare((value): value is NonNullable<FeaturePreviewImplementation["click"]> =>
      Predicate.isFunction(value),
    ),
  ),
  capture: Schema.declare((value): value is FeaturePreviewImplementation["capture"] =>
    Predicate.isFunction(value),
  ),
  readiness: Schema.optionalKey(
    Schema.declare((value): value is NonNullable<FeaturePreviewImplementation["readiness"]> =>
      Effect.isEffect(value),
    ),
  ),
});
const decodeImplementation = Schema.decodeUnknownSync(Implementation);

export function validateFeaturePreviewImplementation(
  value: unknown,
  declaration: PluginPreviewDeclaration,
): FeaturePreviewImplementation {
  const implementation = decodeImplementation(value);
  if (
    implementation.declaration.localId !== declaration.localId ||
    implementation.declaration.version !== declaration.version ||
    implementation.declaration.title !== declaration.title
  )
    throw new Error("A feature exported a different preview declaration.");
  return implementation;
}
