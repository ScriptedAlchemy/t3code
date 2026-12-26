import { CheckpointId, RunId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

import {
  FeatureFinalizationDeclaration,
  FeatureTaskDeclaration,
} from "./featureReleaseDeclarations.ts";

export { FeatureFinalizationDeclaration };
export type FeatureFinalizationDeclaration = typeof FeatureFinalizationDeclaration.Type;

export const FeatureFinalizationPhase = FeatureFinalizationDeclaration.fields.phase;
export type FeatureFinalizationPhase = typeof FeatureFinalizationPhase.Type;

export const FeatureFinalizationStatus = Schema.Literals([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
]);
export type FeatureFinalizationStatus = typeof FeatureFinalizationStatus.Type;

/** The domain task policy a finalization schedules, as declared by its domain. */
export const FeatureFinalizationTaskPolicy = FeatureTaskDeclaration;
export type FeatureFinalizationTaskPolicy = typeof FeatureFinalizationTaskPolicy.Type;

export const FEATURE_FINALIZATION_RESULT_MAX_LENGTH = 32_768;

export const FeatureFinalizationInput = Schema.Struct({
  phase: FeatureFinalizationPhase,
  runId: RunId,
  checkpointId: Schema.NullOr(CheckpointId),
  status: FeatureFinalizationStatus,
  completedAt: Schema.String,
  resultText: Schema.String.check(Schema.isMaxLength(FEATURE_FINALIZATION_RESULT_MAX_LENGTH)),
  resultTruncated: Schema.Boolean,
  /** Present for metadata-only subscriptions, with empty resultText. */
  resultOmitted: Schema.optionalKey(Schema.Literal(true)),
});
export type FeatureFinalizationInput = typeof FeatureFinalizationInput.Type;
