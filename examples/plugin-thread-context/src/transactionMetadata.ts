import { ThreadId } from "@t3tools/contracts";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import {
  defineFeatureCommand,
  type FeatureDomainDeclaration,
} from "@t3tools/plugin-api/feature-domain";
import {
  FeatureProjectStorageCommit,
  FeatureProjectStorageError,
  FeatureProjectStorageRecord,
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

const CollectionRevision = FeatureProjectStorageCommit.fields.expectedRevision;

export const transactionRemember = defineFeatureCommand({
  localId: "remember",
  version: "1",
  input: Schema.Struct({
    note: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(1024)),
    projectRevision: CollectionRevision.annotate({
      description: "The revision returned by Read project note. Read again after a conflict.",
    }),
  }),
  output: Schema.Struct({ note: Schema.String }),
  error: Schema.Never,
});

/** Written directly by the settle task, under its lease. */
export const transactionSettled = {
  localId: "settled",
  schemaVersion: 1,
  minimumReaderVersion: 1,
  migrations: [],
} as const satisfies FeatureProjectCollectionDeclaration;

/** Written only by the remember command, in the same commit as its receipt. */
export const transactionNotes = {
  localId: "notes",
  schemaVersion: 1,
  minimumReaderVersion: 1,
  migrations: [],
} as const satisfies FeatureProjectCollectionDeclaration;

export const transactionSettledRead = defineFeatureOperation({
  localId: "read-settled",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({}),
  output: Schema.Struct({
    revision: CollectionRevision,
    records: Schema.Array(FeatureProjectStorageRecord),
  }),
  error: FeatureProjectStorageError,
});

export const transactionNoteRead = defineFeatureOperation({
  localId: "read-note",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({}),
  output: Schema.Struct({
    revision: CollectionRevision,
    note: Schema.NullOr(Schema.String),
  }),
  error: FeatureProjectStorageError,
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
  commands: [
    { localId: transactionCommand.localId, version: transactionCommand.version },
    { localId: transactionRemember.localId, version: transactionRemember.version },
  ],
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
    projectStorage: [transactionSettled, transactionNotes],
    operations: [
      {
        localId: transactionRead.localId,
        version: transactionRead.version,
        scope: "thread",
        access: "read",
      },
      {
        localId: transactionSettledRead.localId,
        version: transactionSettledRead.version,
        scope: "thread",
        access: "read",
      },
      {
        localId: transactionNoteRead.localId,
        version: transactionNoteRead.version,
        scope: "thread",
        access: "read",
      },
    ],
    tools: [
      {
        localId: "read-note",
        access: "read",
        operationId: transactionNoteRead.localId,
        title: "Read project note",
        description:
          "Read the note shared by every thread in this project, with the revision that saving a new note requires. A null note means none has been saved.",
      },
      {
        localId: "remember",
        access: "command",
        domainId: transactionDomain.localId,
        commandId: transactionRemember.localId,
        commandVersion: transactionRemember.version,
        effects: "data",
        title: "Save project note",
        description:
          "Replace the note shared by every thread in this project. Read the project note first and pass its revision as projectRevision.",
      },
    ],
    contributions: [{ localId: "transaction", kind: "toolbar", order: 45 }],
    artifacts: {
      node: { entry: nodeEntry, expose: "./transaction" },
      web: { entry: webEntry, expose: "./transaction" },
    },
  } as const satisfies FeaturePluginRelease;
}
