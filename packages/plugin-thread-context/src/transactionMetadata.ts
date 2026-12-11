import { ThreadId } from "@t3tools/contracts";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import {
  defineFeatureCommand,
  type FeatureDomainDeclaration,
} from "@t3tools/plugin-api/feature-domain";
import {
  FeatureProjectStorageRecord,
  FeatureProjectStorageError,
  FeatureProjectStorageCommit,
  type FeatureProjectCollectionDeclaration,
} from "@t3tools/plugin-api/feature-project-storage";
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

export const transactionRememberCommand = defineFeatureCommand({
  localId: "remember",
  version: "1",
  input: Schema.Struct({
    note: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(1024)),
    projectRevision: FeatureProjectStorageCommit.fields.expectedRevision.annotate({
      description: "The revision returned by reading project notes. Read again after a conflict.",
    }),
  }),
  output: Schema.Struct({ note: Schema.String, actor: Schema.String }),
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

export const transactionProjectCollection = {
  localId: "project-records",
  schemaVersion: 1,
  minimumReaderVersion: 1,
  migrations: [],
} as const satisfies FeatureProjectCollectionDeclaration;

export const transactionNotesCollection = {
  localId: "project-notes",
  schemaVersion: 1,
  minimumReaderVersion: 1,
  migrations: [],
} as const satisfies FeatureProjectCollectionDeclaration;

export const transactionNotesRead = defineFeatureOperation({
  localId: "read-notes",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({}),
  output: Schema.Struct({
    revision: FeatureProjectStorageCommit.fields.expectedRevision,
    record: Schema.NullOr(FeatureProjectStorageRecord),
  }),
  error: FeatureProjectStorageError,
});

export const transactionProjectRead = defineFeatureOperation({
  localId: "project-records",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({}),
  output: Schema.Struct({
    revision: Schema.Int,
    records: Schema.Array(FeatureProjectStorageRecord),
    complete: Schema.Boolean,
  }),
  error: FeatureProjectStorageError,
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
  commands: [transactionCommand, transactionRememberCommand].map(({ localId, version }) => ({
    localId,
    version,
  })),
  events: [{ localId: "changed", version: 1 }],
  tasks: [transactionTask],
} as const satisfies FeatureDomainDeclaration;

export const TransactionState = Schema.Struct({
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  completed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  note: Schema.optionalKey(Schema.String),
  recordedBy: Schema.optionalKey(Schema.String),
});

export function transactionRelease(
  nodeEntry: string,
  webEntry = "/federation/transaction-fixture/mf-manifest.json",
): FeaturePluginRelease {
  return {
    format: 24,
    ...transactionIdentity,
    ...featureHostCompatibility,
    domains: [transactionDomain],
    projectStorage: [transactionProjectCollection, transactionNotesCollection],
    tools: [
      {
        localId: "remember",
        access: "command",
        domainId: transactionDomain.localId,
        commandId: transactionRememberCommand.localId,
        commandVersion: transactionRememberCommand.version,
        effects: "data",
        title: "Remember note",
        description:
          "Save the current project note shared by this project's threads. Read project notes first to obtain projectRevision. Supply a commandId and reuse it only when retrying the same note and revision.",
      },
      {
        localId: "read-notes",
        access: "read",
        operationId: transactionNotesRead.localId,
        title: "Read project notes",
        description:
          "Read the current shared project note and its collection revision. Use that revision as projectRevision when saving a note; a null record means no note has been saved.",
      },
    ],
    operations: [
      {
        localId: transactionNotesRead.localId,
        version: transactionNotesRead.version,
        scope: "thread",
        access: "read",
      },
      {
        localId: transactionProjectRead.localId,
        version: transactionProjectRead.version,
        scope: "thread",
        access: "read",
      },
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
  };
}
