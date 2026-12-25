import {
  FeatureTaskContext,
  defineFeatureTask,
  implementFeatureDomainCommand,
  implementFeatureProjectCommand,
  type FeatureDomainImplementation,
} from "@t3tools/plugin-api/feature-domain";
import { FeatureProjectEvidence } from "@t3tools/plugin-api/feature-evidence";
import {
  FeatureProjectStorage,
  FeatureProjectStorageError,
  FeatureProjectStorageWriter,
} from "@t3tools/plugin-api/feature-project-storage";
import {
  FeatureInvocation,
  implementFeatureOperation,
  type ServerFeaturePlugin,
} from "@t3tools/plugin-api/feature-server";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  TransactionState,
  transactionCommand,
  transactionDomain,
  transactionFindMessage,
  transactionForgetNote,
  transactionIdentity,
  transactionNoteRead,
  transactionNotes,
  transactionProjectNoteRead,
  transactionRead,
  transactionRemember,
  transactionSaveNote,
  transactionSettled,
  transactionSettledRead,
  transactionTask,
} from "./transactionMetadata.ts";

const decodeState = Schema.decodeUnknownSync(TransactionState);
const decodeStateEffect = Schema.decodeUnknownEffect(TransactionState);
const SettledRecord = Schema.Struct({ count: Schema.Int, threadId: Schema.String });
const NoteRecord = Schema.Struct({ note: Schema.String });
const decodeNote = Schema.decodeUnknownEffect(NoteRecord);
const isNote = Schema.is(NoteRecord);
const NOTE_KEY = "current";
const readNote = Effect.fn("TransactionFixture.readNote")(function* () {
  const storage = yield* FeatureProjectStorage;
  const { revision, record } = yield* storage.read(transactionNotes.localId, NOTE_KEY);
  if (record === null) return { revision, note: null };
  const { note } = yield* decodeNote(record.value).pipe(Effect.orDie);
  return { revision, note };
});

const domain: FeatureDomainImplementation = {
  declaration: transactionDomain,
  state: TransactionState,
  initialState: { count: 0, completed: 0 },
  commands: [
    implementFeatureDomainCommand(transactionCommand, ({ command, snapshot }) => {
      const state = decodeState(snapshot.state);
      const count = state.count + 1;
      return Result.succeed({
        state: { ...state, count },
        events: [{ localId: "changed", version: 1, payload: { count, phase: "accepted" } }],
        intents: [
          { type: "notice.publish", text: `Transaction ${count} committed` },
          ...(command.targetThreadId === undefined
            ? []
            : [
                {
                  type: "relation.put" as const,
                  localId: "companion",
                  targetThreadId: command.targetThreadId,
                },
              ]),
          { type: "work.cancel" },
        ],
        jobs: [
          {
            localId: transactionTask.localId,
            version: transactionTask.version,
            key: `settle-${count}`,
            serializationKey: "transaction",
            payload: { count },
          },
        ],
        result: { count },
      });
    }),
    implementFeatureDomainCommand(transactionRemember, ({ command, snapshot }) =>
      Result.succeed({
        state: snapshot.state,
        events: [],
        intents: [],
        jobs: [],
        projectWrites: [
          {
            collectionId: transactionNotes.localId,
            mutationId: "remember",
            expectedRevision: command.projectRevision,
            changes: [{ type: "put", key: NOTE_KEY, value: { note: command.note } }],
          },
        ],
        result: { note: command.note },
      }),
    ),
    implementFeatureProjectCommand(transactionSaveNote, ({ command }) =>
      Result.succeed({
        projectWrites: [
          {
            collectionId: transactionNotes.localId,
            mutationId: "save-note",
            expectedRevision: command.projectRevision,
            changes: [{ type: "put", key: NOTE_KEY, value: { note: command.note } }],
          },
        ],
        result: { note: command.note },
      }),
    ),
    implementFeatureProjectCommand(
      transactionForgetNote,
      ({ records }) => {
        const stored = records?.[0];
        if (!isNote(stored?.record?.value))
          return Result.fail("There is no note to forget." as const);
        return Result.succeed({
          intents: [{ type: "context-source.erase", sourceId: `note/${NOTE_KEY}` }],
          projectWrites: [
            {
              collectionId: transactionNotes.localId,
              mutationId: "forget-note",
              expectedRevision: stored!.revision,
              changes: [{ type: "delete", key: NOTE_KEY }],
            },
          ],
          result: { forgotten: stored!.record!.value.note },
        });
      },
      undefined,
      { reads: () => [{ collectionId: transactionNotes.localId, key: NOTE_KEY }] },
    ),
  ],
  events: [
    {
      localId: "changed",
      version: 1,
      payload: Schema.Struct({
        count: Schema.Int,
        phase: Schema.Literals(["accepted", "completed"]),
        taskId: Schema.optionalKey(Schema.String),
      }),
    },
  ],
  tasks: [
    defineFeatureTask({
      ...transactionTask,
      payload: Schema.Struct({ count: Schema.Int.check(Schema.isGreaterThan(0)) }),
      error: FeatureProjectStorageError,
      run: Effect.fn("TransactionFixture.settle")(function* (payload) {
        const context = yield* FeatureTaskContext;
        const state = yield* decodeStateEffect(context.snapshot.state).pipe(Effect.orDie);
        const reader = yield* FeatureProjectStorage;
        const writer = yield* FeatureProjectStorageWriter;
        const { taskId, scope } = context.claim;
        const { revision } = yield* reader.read(transactionSettled.localId, taskId);
        // This commits before the task settles. A retried attempt reuses the mutation ID and
        // identical changes, so the host returns the first receipt instead of writing again.
        yield* writer.commit(transactionSettled.localId, {
          mutationId: "settled",
          expectedRevision: revision,
          changes: [
            { type: "put", key: taskId, value: { count: payload.count, threadId: scope.threadId } },
          ],
        });
        return {
          state: { ...state, completed: state.completed + 1 },
          events: [
            {
              localId: "changed",
              version: 1,
              payload: {
                count: payload.count,
                phase: "completed",
                taskId: context.claim.taskId,
              },
            },
          ],
          intents: [
            { type: "notice.publish", text: `Transaction ${payload.count} completed` },
            { type: "work.cancel" },
          ],
          jobs: [],
          result: { count: payload.count, completed: true },
        };
      }),
    }),
  ],
};

export const featurePlugin = {
  ...transactionIdentity,
  target: "node",
  domains: [domain],
  projectStorage: [
    { declaration: transactionSettled, schema: SettledRecord, migrations: [] },
    { declaration: transactionNotes, schema: NoteRecord, migrations: [] },
  ],
  activate: Effect.succeed([
    implementFeatureOperation(
      transactionRead,
      Effect.fn("TransactionFixture.context")(function* () {
        const invocation = yield* FeatureInvocation;
        const context = yield* invocation.readThreadContext;
        return { threadTitle: context.threadTitle };
      }),
    ),
    implementFeatureOperation(
      transactionSettledRead,
      Effect.fn("TransactionFixture.readSettled")(function* () {
        const storage = yield* FeatureProjectStorage;
        const { revision, records } = yield* storage.list(transactionSettled.localId, {});
        return { revision, records };
      }),
    ),
    implementFeatureOperation(transactionNoteRead, readNote),
    implementFeatureOperation(transactionProjectNoteRead, readNote),
    implementFeatureOperation(
      transactionFindMessage,
      Effect.fn("TransactionFixture.findMessage")(function* ({ threadId, text }) {
        const project = yield* FeatureProjectEvidence;
        const thread = yield* project.thread(threadId);
        const { revision, items } = yield* thread.query({ kind: "message", limit: 100 });
        for (const { id } of items) {
          const record = yield* thread.readRecord({
            kind: "message",
            id,
            revision,
            offset: 0,
            limit: 8_192,
          });
          if (record.json.includes(text)) return { messageId: id };
        }
        return { messageId: null };
      }),
    ),
  ]),
} satisfies ServerFeaturePlugin;
