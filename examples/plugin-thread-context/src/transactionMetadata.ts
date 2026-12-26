import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import { FeatureEvidenceError } from "@t3tools/plugin-api/feature-evidence";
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
  // T3 keeps results in command receipts, which forgetting a note does not erase.
  output: Schema.Struct({ saved: Schema.Literal(true) }),
  error: Schema.Never,
});

/** The same note, saved in the project itself: a project page or an outside client has no thread. */
export const transactionSaveNote = defineFeatureCommand({
  ...transactionRemember,
  localId: "save-note",
  scope: "project",
});

export const transactionForgetNote = defineFeatureCommand({
  localId: "forget-note",
  version: "1",
  scope: "project",
  input: Schema.Struct({}),
  output: Schema.Struct({ forgotten: Schema.Literal(true) }),
  error: Schema.Literal("There is no note to forget."),
});

/** Written directly by the settle task, under its lease. */
export const transactionSettled = {
  localId: "settled",
  schemaVersion: 1,
  minimumReaderVersion: 1,
  migrations: [],
} as const satisfies FeatureProjectCollectionDeclaration;

/** Written only by the note commands, in the same commit as their receipts. */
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

export const transactionProjectNoteRead = defineFeatureOperation({
  ...transactionNoteRead,
  localId: "project-note",
  scope: "project",
});

/** Finds text in a message of any thread in the project. */
export const transactionFindMessage = defineFeatureOperation({
  localId: "find-message",
  version: "1",
  scope: "project",
  access: "read",
  input: Schema.Struct({ threadId: ThreadId, text: Schema.String }),
  output: Schema.Struct({ messageId: Schema.NullOr(Schema.String) }),
  error: FeatureEvidenceError,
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
    {
      localId: transactionSaveNote.localId,
      version: transactionSaveNote.version,
      scope: "project",
    },
    {
      localId: transactionForgetNote.localId,
      version: transactionForgetNote.version,
      scope: "project",
    },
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
    evidence: { version: "3", projectThreads: true },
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
      {
        localId: transactionProjectNoteRead.localId,
        version: transactionProjectNoteRead.version,
        scope: "project",
        access: "read",
      },
      {
        localId: transactionFindMessage.localId,
        version: transactionFindMessage.version,
        scope: "project",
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
      {
        localId: "project-note",
        access: "read",
        operationId: transactionProjectNoteRead.localId,
        title: "Read a project's note",
        description:
          "Read a project's note without a thread, with the revision that saving a new note requires.",
      },
      {
        localId: "save-note",
        access: "command",
        domainId: transactionDomain.localId,
        commandId: transactionSaveNote.localId,
        commandVersion: transactionSaveNote.version,
        effects: "data",
        title: "Save a project's note",
        description:
          "Replace a project's note without a thread. Read it first and pass its revision as projectRevision.",
      },
      {
        localId: "forget-note",
        access: "command",
        domainId: transactionDomain.localId,
        commandId: transactionForgetNote.localId,
        commandVersion: transactionForgetNote.version,
        effects: "data",
        title: "Forget a project's note",
        description: "Delete a project's note, also from context already given to its threads.",
      },
    ],
    contributions: [{ localId: "transaction", kind: "toolbar", order: 45 }],
    artifacts: {
      node: { entry: nodeEntry, expose: "./transaction" },
      web: { entry: webEntry, expose: "./transaction" },
    },
  } as const satisfies FeaturePluginRelease;
}
