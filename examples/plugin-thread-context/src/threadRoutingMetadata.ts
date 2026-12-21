import type { FeatureDomainDeclaration } from "@t3tools/plugin-api/feature-domain";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { FeatureThreadKindDeclaration } from "@t3tools/plugin-api/feature-thread-policy";

export const routingPluginId = "t3/thread-routing-fixture";
export const routingDomain = {
  localId: "reviews",
  stateVersion: 1,
  commands: [],
  events: [{ localId: "routed", version: 1 }],
  tasks: [],
} as const satisfies FeatureDomainDeclaration;

export const reviewPolicy = {
  localId: "review",
  contractVersion: "1",
  configVersion: 1,
  routing: {
    type: "plugin",
    localId: "review",
    contractVersion: "1",
    domainId: routingDomain.localId,
  },
  continuation: { type: "builtin", localId: "chat", contractVersion: "1" },
} as const satisfies FeatureThreadKindDeclaration;

export function threadRoutingRelease(entry: string, version: 1 | 2 = 1) {
  return {
    format: 29,
    pluginId: routingPluginId,
    releaseId: `thread-routing-v${version}`,
    ...featureHostCompatibility,
    threadKinds: [reviewPolicy],
    domains: [routingDomain],
    operations: [],
    contributions: [],
    artifacts: { node: { entry, expose: version === 1 ? "./review" : "./review-v2" } },
  } as const satisfies FeaturePluginRelease;
}
