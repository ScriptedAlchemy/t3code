import type { PluginSubscriptionDeclaration } from "@t3tools/contracts/plugins";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import {
  defineFeatureCommand,
  type FeatureDomainDeclaration,
} from "@t3tools/plugin-api/feature-domain";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import type { FeatureResourceDeclaration } from "@t3tools/plugin-api/feature-resources";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as Schema from "effect/Schema";

export const indexIdentity = {
  pluginId: "t3/index-progress",
  releaseId: "index-v1",
  hostApiVersion: "1",
} as const;

export const IndexState = Schema.Struct({
  epoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  status: Schema.Literals(["idle", "running", "completed", "cancelled", "failed"]),
  completed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  total: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  symbols: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  failureCode: Schema.optionalKey(
    Schema.Literals([
      "invalid-input",
      "unavailable",
      "incompatible",
      "integrity",
      "stale",
      "deadline",
      "output-limit",
      "process",
      "invalid-output",
      "internal",
    ]),
  ),
});
export type IndexState = typeof IndexState.Type;

export const indexStart = defineFeatureCommand({
  localId: "start",
  version: "1",
  input: Schema.Struct({}),
  output: Schema.Struct({ epoch: Schema.Int }),
  error: Schema.Never,
});
export const indexCancel = defineFeatureCommand({
  localId: "cancel",
  version: "1",
  input: Schema.Struct({}),
  output: Schema.Struct({ epoch: Schema.Int }),
  error: Schema.Never,
});
export const indexRead = defineFeatureOperation({
  localId: "status",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({}),
  output: IndexState,
  error: Schema.Never,
});
export const indexTask = {
  localId: "index-chunk",
  version: 1,
  lane: "maintenance",
  recovery: "replay-safe",
  maxAttempts: 3,
  timeoutMs: 10_000,
  retryDelayMs: 0,
} as const;
export const indexDomain = {
  localId: "index",
  stateVersion: 1,
  commands: [
    { localId: indexStart.localId, version: indexStart.version },
    { localId: indexCancel.localId, version: indexCancel.version },
  ],
  events: [{ localId: "progress", version: 1 }],
  tasks: [indexTask],
} as const satisfies FeatureDomainDeclaration;
export const indexSubscription = {
  localId: "progress",
  version: "1",
  domainId: indexDomain.localId,
} as const satisfies PluginSubscriptionDeclaration;
export const indexHelper = {
  localId: "index-source",
  kind: "node-script",
  path: "index.mjs",
  sha256: "6eb2bad4808445622c216fe0b8f7952b8f512460f6149dde6905e87784ab3036",
  platforms: ["linux", "darwin", "win32"],
  architectures: ["x64", "arm64"],
  maxInputBytes: 8_192,
  maxOutputBytes: 1_024,
  timeoutMs: 5_000,
} as const satisfies FeatureResourceDeclaration;

export function indexRelease(
  nodeEntry: string,
  webEntry = "/federation/index-progress/mf-manifest.json",
): FeaturePluginRelease {
  return {
    format: 29,
    ...indexIdentity,
    ...featureHostCompatibility,
    domains: [indexDomain],
    resources: [indexHelper],
    subscriptions: [indexSubscription],
    operations: [
      { localId: indexRead.localId, version: indexRead.version, scope: "thread", access: "read" },
    ],
    contributions: [{ localId: "index", kind: "decorator", order: 55 }],
    artifacts: {
      node: { entry: nodeEntry, expose: "./index" },
      web: { entry: webEntry, expose: "./index" },
    },
  };
}
