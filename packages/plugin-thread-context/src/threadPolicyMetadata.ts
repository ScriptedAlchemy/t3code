import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import type { FeatureThreadKindDeclaration } from "@t3tools/plugin-api/feature-thread-policy";
import * as Schema from "effect/Schema";

export const threadPolicyIdentity = {
  pluginId: "t3/thread-policy-fixture",
  releaseId: "thread-policy-v1",
  hostApiVersion: "1",
} as const;

export const ThreadPolicyConfig = Schema.Struct({
  label: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(128)),
});

export const threadPolicyDeclaration = {
  localId: "review",
  contractVersion: "1",
  configVersion: 1,
  routing: { type: "builtin", localId: "chat", contractVersion: "1" },
  continuation: { type: "builtin", localId: "chat", contractVersion: "1" },
} as const satisfies FeatureThreadKindDeclaration;

export function threadPolicyRelease(nodeEntry: string, webEntry?: string): FeaturePluginRelease {
  return {
    format: 7,
    ...threadPolicyIdentity,
    ...featureHostCompatibility,
    threadKinds: [threadPolicyDeclaration],
    operations: [],
    contributions:
      webEntry === undefined ? [] : [{ localId: "thread-policy", kind: "toolbar", order: 46 }],
    artifacts: {
      node: { entry: nodeEntry, expose: "./thread-policy" },
      ...(webEntry === undefined ? {} : { web: { entry: webEntry, expose: "./thread-policy" } }),
    },
  };
}
