import type { FeatureContextDeclaration } from "@t3tools/plugin-api/feature-context";
import {
  defineFeatureCommand,
  type FeatureDomainDeclaration,
} from "@t3tools/plugin-api/feature-domain";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as Schema from "effect/Schema";

export const contextPolicyIdentity = {
  pluginId: "t3/context-policy-fixture",
  releaseId: "context-policy-v1",
  hostApiVersion: "1",
} as const;

export const ContextPolicyState = Schema.Struct({
  instruction: Schema.NullOr(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(1_024))),
  restartSummary: Schema.optionalKey(
    Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4_096)),
  ),
});

export const setContextPolicy = defineFeatureCommand({
  localId: "set-policy",
  version: "1",
  input: ContextPolicyState,
  output: Schema.Struct({ present: Schema.Boolean }),
  error: Schema.Never,
});

export const contextPolicyDomain = {
  localId: "policy",
  stateVersion: 1,
  commands: [{ localId: setContextPolicy.localId, version: setContextPolicy.version }],
  events: [],
  tasks: [],
} as const satisfies FeatureDomainDeclaration;

export const contextPolicyDeclaration = {
  localId: "policy",
  version: 1,
  order: 10,
  policy: "required",
  maxTokens: 64,
  phases: ["start", "steer"],
  sessionTransition: "1",
} as const satisfies FeatureContextDeclaration;

export function contextPolicyRelease(nodeEntry: string): FeaturePluginRelease {
  return {
    format: 25,
    evidence: { version: "1" },
    ...contextPolicyIdentity,
    ...featureHostCompatibility,
    domains: [contextPolicyDomain],
    contexts: [contextPolicyDeclaration],
    operations: [],
    contributions: [],
    artifacts: { node: { entry: nodeEntry, expose: "./context-policy" } },
  };
}
