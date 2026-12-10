import type { FeatureDomainDeclaration } from "@t3tools/plugin-api/feature-domain";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { FeatureThreadKindDeclaration } from "@t3tools/plugin-api/feature-thread-policy";
import * as Schema from "effect/Schema";

export const threadRoutingIdentity = {
  pluginId: "t3/thread-routing-fixture",
  releaseId: "thread-routing-v7",
  hostApiVersion: "1",
} as const;

export const ThreadRoutingConfig = Schema.Struct({ delegate: Schema.Boolean });
export const ThreadRoutingState = Schema.Struct({
  routed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export const ThreadRoutedEvent = Schema.Struct({
  commandId: Schema.String,
  parentRunId: Schema.String,
  count: Schema.Int.check(Schema.isGreaterThan(0)),
});

export const threadRoutingDomain = {
  localId: "routing",
  stateVersion: 1,
  commands: [],
  events: [{ localId: "routed", version: 1 }],
  tasks: [],
} as const satisfies FeatureDomainDeclaration;

export const threadRoutingDeclaration = {
  localId: "review",
  contractVersion: "1",
  configVersion: 1,
  routing: { type: "plugin", localId: "review", contractVersion: "1", domainId: "routing" },
  continuation: { type: "builtin", localId: "chat", contractVersion: "1" },
} as const satisfies FeatureThreadKindDeclaration;

export function threadRoutingRelease(nodeEntry: string): FeaturePluginRelease {
  return {
    format: 21,
    ...threadRoutingIdentity,
    ...featureHostCompatibility,
    threadKinds: [threadRoutingDeclaration],
    domains: [threadRoutingDomain],
    operations: [],
    contributions: [],
    artifacts: { node: { entry: nodeEntry, expose: "./thread-routing" } },
  };
}
