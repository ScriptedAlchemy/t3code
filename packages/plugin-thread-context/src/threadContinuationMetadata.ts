import type { FeatureDomainDeclaration } from "@t3tools/plugin-api/feature-domain";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { FeatureThreadKindDeclaration } from "@t3tools/plugin-api/feature-thread-policy";
import * as Schema from "effect/Schema";

export const threadContinuationIdentity = {
  pluginId: "t3/thread-continuation-fixture",
  releaseId: "thread-continuation-v2",
  hostApiVersion: "1",
} as const;

export const ThreadContinuationConfig = Schema.Struct({
  followups: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 32 })),
  requireApproval: Schema.optionalKey(Schema.Boolean),
});
export const ThreadContinuationState = Schema.Struct({
  routed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  continued: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  completed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export const ThreadContinuationEvent = Schema.Struct({
  observationId: Schema.String,
  sourceRunId: Schema.String,
  depth: Schema.Int,
  action: Schema.Literals(["continue", "complete"]),
});
export const ThreadContinuationRoutedEvent = Schema.Struct({ commandId: Schema.String });

export const threadContinuationDomain = {
  localId: "continuation",
  stateVersion: 1,
  commands: [],
  events: [
    { localId: "observed", version: 1 },
    { localId: "routed", version: 1 },
  ],
  tasks: [],
} as const satisfies FeatureDomainDeclaration;

export const threadContinuationDeclaration = {
  localId: "follow-up",
  contractVersion: "1",
  configVersion: 1,
  routing: {
    type: "plugin",
    localId: "record-message",
    contractVersion: "1",
    domainId: "continuation",
  },
  continuation: {
    type: "plugin",
    localId: "follow-up",
    contractVersion: "1",
    domainId: "continuation",
    maxContinuations: 2,
  },
} as const satisfies FeatureThreadKindDeclaration;

export function threadContinuationRelease(nodeEntry: string): FeaturePluginRelease {
  return {
    format: 14,
    ...threadContinuationIdentity,
    ...featureHostCompatibility,
    threadKinds: [threadContinuationDeclaration],
    domains: [threadContinuationDomain],
    operations: [],
    contributions: [],
    artifacts: { node: { entry: nodeEntry, expose: "./thread-continuation" } },
  };
}
