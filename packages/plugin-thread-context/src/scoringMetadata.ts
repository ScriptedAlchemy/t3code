import { CheckpointId, ProviderInstanceId, RunId } from "@t3tools/contracts";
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
  releaseId: "scoring-v2",
  hostApiVersion: "1",
} as const;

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
  outputTokenBudget: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16_384 })),
});

export const scoringStateMigration = {
  id: "scoring-output-budget-v2",
  checksum: "808a1ced7a9d1e7f433acb3be23d56a1c47ce1b4a2ac3384cecbe613a77721f6",
  fromVersion: 1,
  toVersion: 2,
} as const;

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
  version: 2,
  lane: "maintenance",
  resourceClass: "generation",
  recovery: "replay-safe",
  maxAttempts: 3,
  timeoutMs: 30_000,
  retryDelayMs: 0,
} as const;

export const scoringDomain = {
  localId: "scores",
  stateVersion: 2,
  migrations: [scoringStateMigration],
  commands: [{ localId: scoringClear.localId, version: scoringClear.version }],
  events: [
    { localId: "scored", version: 1 },
    { localId: "cleared", version: 1 },
  ],
  tasks: [scoringTask],
} as const satisfies FeatureDomainDeclaration;

const scoringFinalization = {
  localId: "score-completed",
  version: 2,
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
): FeaturePluginRelease {
  return {
    format: 22,
    evidence: { version: "1" },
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
          "Read the latest completed result score for this thread. Returns null until checkpoint scoring finishes.",
        access: "read",
      },
    ],
    contributions: [{ localId: "score", kind: "toolbar", order: 50 }],
    artifacts: {
      node: { entry: nodeEntry, expose: "./scoring" },
      web: { entry: webEntry, expose: "./scoring" },
    },
  };
}
