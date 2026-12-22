import { ThreadId } from "@t3tools/contracts";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import {
  defineFeatureCommand,
  type FeatureDomainDeclaration,
} from "@t3tools/plugin-api/feature-domain";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as Schema from "effect/Schema";

export const transactionIdentity = {
  pluginId: "t3/transaction-fixture",
  releaseId: "transaction-v1",
  hostApiVersion: "1",
} as const;

export const transactionCommand = defineFeatureCommand({
  localId: "record",
  version: "1",
  input: Schema.Struct({ targetThreadId: Schema.optionalKey(ThreadId) }),
  output: Schema.Struct({ count: Schema.Int.check(Schema.isGreaterThan(0)) }),
  error: Schema.Never,
});

export const transactionRead = defineFeatureOperation({
  localId: "context",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({}),
  output: Schema.Struct({ threadTitle: Schema.String }),
  error: Schema.Never,
});

export const transactionTask = {
  localId: "settle",
  version: 1,
  lane: "maintenance",
  recovery: "replay-safe",
  maxAttempts: 3,
  timeoutMs: 10_000,
  retryDelayMs: 50,
} as const;

export const transactionDomain = {
  localId: "work",
  stateVersion: 1,
  commands: [{ localId: transactionCommand.localId, version: transactionCommand.version }],
  events: [{ localId: "changed", version: 1 }],
  tasks: [transactionTask],
} as const satisfies FeatureDomainDeclaration;

export const TransactionState = Schema.Struct({
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  completed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export function transactionRelease(
  nodeEntry: string,
  webEntry = "/federation/transaction-fixture/mf-manifest.json",
) {
  return {
    format: 29,
    ...transactionIdentity,
    ...featureHostCompatibility,
    domains: [transactionDomain],
    operations: [
      {
        localId: transactionRead.localId,
        version: transactionRead.version,
        scope: "thread",
        access: "read",
      },
    ],
    contributions: [{ localId: "transaction", kind: "toolbar", order: 45 }],
    artifacts: {
      node: { entry: nodeEntry, expose: "./transaction" },
      web: { entry: webEntry, expose: "./transaction" },
    },
  } as const satisfies FeaturePluginRelease;
}
