import type { FeatureDomainDeclaration } from "@t3tools/plugin-api/feature-domain";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { FeatureThreadKindDeclaration } from "@t3tools/plugin-api/feature-thread-policy";

export const policyRecoveryIdentity = {
  pluginId: "t3/policy-recovery-fixture",
  releaseId: "policy-recovery-v1",
  hostApiVersion: "1",
} as const;

export const policyRecoveryDomain = {
  localId: "reviews",
  stateVersion: 1,
  commands: [],
  events: [],
  tasks: [],
} as const satisfies FeatureDomainDeclaration;

export const policyRecoveryKind = {
  localId: "review",
  contractVersion: "1",
  configVersion: 1,
  routing: {
    type: "plugin",
    localId: "review",
    contractVersion: "1",
    domainId: policyRecoveryDomain.localId,
  },
  continuation: { type: "builtin", localId: "chat", contractVersion: "1" },
} as const satisfies FeatureThreadKindDeclaration;

/** The messages the routing hook acts on; it leaves every other message as ordinary chat. */
export const policyRecoveryPrompts = {
  delegate: "Start a held review [fixture:hold]",
  enqueue: "Queue a follow-up review",
  propose: "Propose a review for approval",
} as const;
export const policyRecoverySummary = "Create a review child for this request.";
export const policyRecoveryFollowUp = "Review the follow-up in the same child.";
export const policyRecoveryTask = (text: string) => `Review the parent request: ${text}`;

export function policyRecoveryRelease(nodeEntry: string) {
  return {
    format: 29,
    ...policyRecoveryIdentity,
    ...featureHostCompatibility,
    threadKinds: [policyRecoveryKind],
    domains: [policyRecoveryDomain],
    operations: [],
    contributions: [],
    artifacts: { node: { entry: nodeEntry, expose: "./review" } },
  } as const satisfies FeaturePluginRelease;
}
