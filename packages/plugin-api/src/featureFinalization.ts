import { CheckpointId, RunId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { FeatureDomainIdentifier } from "./featureDomain.ts";

export const FeatureFinalizationPhase = Schema.Literals(["terminal", "checkpoint-ready"]);
export const FeatureFinalizationStatus = Schema.Literals([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
]);

export const FeatureFinalizationDeclaration = Schema.Struct({
  localId: FeatureDomainIdentifier,
  version: Schema.Int.check(Schema.isGreaterThan(0)),
  phase: FeatureFinalizationPhase,
  domainId: FeatureDomainIdentifier,
  taskId: FeatureDomainIdentifier,
  taskVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  statuses: Schema.NonEmptyArray(FeatureFinalizationStatus).check(Schema.isMaxLength(4)),
  /** Omit the committed assistant answer. Existing declarations include it by default. */
  includeResultText: Schema.optionalKey(Schema.Literal(false)),
});
export type FeatureFinalizationDeclaration = typeof FeatureFinalizationDeclaration.Type;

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
