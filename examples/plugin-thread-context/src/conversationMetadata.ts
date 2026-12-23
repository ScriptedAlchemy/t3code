import type { FeatureDomainDeclaration } from "@t3tools/plugin-api/feature-domain";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { FeatureThreadKindDeclaration } from "@t3tools/plugin-api/feature-thread-policy";

export const conversationIdentity = {
  pluginId: "t3/conversation-fixture",
  releaseId: "conversation-v1",
  hostApiVersion: "1",
} as const;
export const conversationDomain = {
  localId: "decisions",
  stateVersion: 1,
  commands: [],
  events: [],
  tasks: [],
} as const satisfies FeatureDomainDeclaration;
const hook = {
  type: "plugin",
  localId: "decide",
  contractVersion: "1",
  domainId: conversationDomain.localId,
} as const;
export const conversationKind = {
  localId: "guided",
  contractVersion: "1",
  configVersion: 1,
  routing: hook,
  continuation: { ...hook, maxContinuations: 2 },
} as const satisfies FeatureThreadKindDeclaration;

/** The messages the hooks act on; every other message is ordinary chat. */
export const conversationPrompts = {
  followUp: "Finish this and propose a follow-up",
  delegate: "Delegate one review",
} as const;
export const conversationSummary = "Send the proposed follow-up.";
export const conversationFollowUp = "Check the finished work.";
export const conversationTask = "Review the finished work.";

export const conversationRelease = (entry: string): FeaturePluginRelease => ({
  format: 29,
  ...conversationIdentity,
  ...featureHostCompatibility,
  operations: [],
  contributions: [],
  domains: [conversationDomain],
  threadKinds: [conversationKind],
  artifacts: { node: { entry, expose: "./feature" } },
});
