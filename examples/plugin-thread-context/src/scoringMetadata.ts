import { CheckpointId, RunId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import {
  defineFeatureCommand,
  type FeatureDomainDeclaration,
} from "@t3tools/plugin-api/feature-domain";
import {
  FeatureFinalizationInput,
  type FeatureFinalizationDeclaration,
} from "@t3tools/plugin-api/feature-finalization";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as Schema from "effect/Schema";

export const scoringIdentity = {
  pluginId: "t3/result-scoring-fixture",
  releaseId: "scoring-v1",
  hostApiVersion: featureHostCompatibility.hostApiVersion,
} as const;

/** A configured HTTP text generator the operator adds in Settings. Never a provider session. */
export const scoringModelSelection = {
  instanceId: ProviderInstanceId.make("scoring-fixture-http"),
  model: "scoring-fixture",
};

export const GeneratedScore = Schema.Struct({
  score: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  summary: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
});

export const ScoringResult = Schema.Struct({
  runId: RunId,
  checkpointId: CheckpointId,
  evidenceTruncated: Schema.Boolean,
  ...GeneratedScore.fields,
});

export const ScoringState = Schema.Struct({
  epoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  latest: Schema.NullOr(ScoringResult),
});

export const scoringRead = defineFeatureOperation({
  localId: "result",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({}),
  output: Schema.Struct({ result: Schema.NullOr(ScoringResult) }),
  error: Schema.Never,
});

export const scoringClear = defineFeatureCommand({
  localId: "clear",
  version: "1",
  input: Schema.Struct({}),
  output: Schema.Struct({ cleared: Schema.Literal(true) }),
  error: Schema.Never,
});

export const scoringTask = {
  localId: "score-result",
  version: 1,
  lane: "maintenance",
  resourceClass: "generation",
  recovery: "replay-safe",
  maxAttempts: 3,
  timeoutMs: 30_000,
  retryDelayMs: 0,
} as const;

export const scoringDomain = {
  localId: "scores",
  stateVersion: 1,
  commands: [{ localId: scoringClear.localId, version: scoringClear.version }],
  events: [
    { localId: "scored", version: 1 },
    { localId: "cleared", version: 1 },
  ],
  tasks: [scoringTask],
} as const satisfies FeatureDomainDeclaration;

const scoringFinalization = {
  localId: "score-completed",
  version: 1,
  phase: "checkpoint-ready",
  domainId: scoringDomain.localId,
  taskId: scoringTask.localId,
  taskVersion: scoringTask.version,
  statuses: ["completed"],
} as const satisfies FeatureFinalizationDeclaration;

export const ScoringEvidence = Schema.Struct({
  ...FeatureFinalizationInput.fields,
  phase: Schema.Literal("checkpoint-ready"),
  checkpointId: CheckpointId,
  status: Schema.Literal("completed"),
});

export function scoringRelease(
  nodeEntry: string,
  webEntry = "/federation/result-scoring-fixture/mf-manifest.json",
) {
  return {
    format: 29,
    ...scoringIdentity,
    ...featureHostCompatibility,
    domains: [scoringDomain],
    finalizations: [scoringFinalization],
    operations: [
      {
        localId: scoringRead.localId,
        version: scoringRead.version,
        scope: "thread",
        access: "read",
      },
    ],
    tools: [
      {
        localId: "result",
        operationId: scoringRead.localId,
        title: "Read result score",
        description:
          "Read the latest completed result score for this thread. Returns null until a result is scored. Nothing is scored while plugin model use is off, paused or at its daily limit.",
        access: "read",
      },
    ],
    contributions: [{ localId: "score", kind: "toolbar", order: 50 }],
    artifacts: {
      node: { entry: nodeEntry, expose: "./scoring" },
      web: { entry: webEntry, expose: "./scoring-ui" },
    },
  } as const satisfies FeaturePluginRelease;
}
