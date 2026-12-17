import {
  FeatureTaskContext,
  defineFeatureTask,
  implementFeatureDomainCommand,
  type FeatureDomainImplementation,
} from "@t3tools/plugin-api/feature-domain";
import {
  FeatureInvocation,
  implementFeatureOperation,
  type ServerFeaturePlugin,
} from "@t3tools/plugin-api/feature-server";
import {
  FeatureProjectStorage,
  FeatureProjectStorageWriter,
  FeatureProjectStorageError,
} from "@t3tools/plugin-api/feature-project-storage";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  TransactionState,
  transactionCommand,
  transactionDomain,
  transactionIdentity,
  transactionRead,
  transactionRememberCommand,
  transactionTask,
  transactionProjectCollection,
  transactionProjectRead,
  transactionNotesCollection,
  transactionNotesRead,
} from "./transactionMetadata.ts";

const decodeState = Schema.decodeUnknownSync(TransactionState);
const decodeStateEffect = Schema.decodeUnknownEffect(TransactionState);
let activations = 0;
let finalizations = 0;
let decisions = 0;
let executions = 0;

const domain: FeatureDomainImplementation = {
  declaration: transactionDomain,
  state: TransactionState,
  initialState: { count: 0, completed: 0 },
  commands: [
    implementFeatureDomainCommand(
      transactionRememberCommand,
      ({ command, snapshot, principal }) => {
        const state = decodeState(snapshot.state);
        const actor = principal!.sessionId;
        return Result.succeed({
          state: { ...state, note: command.note, recordedBy: actor },
          events: [],
          intents: [],
          jobs: [],
          result: { note: command.note, actor },
          projectWrites: [
            {
              collectionId: transactionNotesCollection.localId,
              mutationId: "remember",
              expectedRevision: command.projectRevision,
              changes: [{ type: "put", key: "current", value: { note: command.note, actor } }],
            },
          ],
        });
      },
    ),
    implementFeatureDomainCommand(transactionCommand, ({ command, snapshot }) => {
      decisions += 1;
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
        const previous = yield* reader.read(
          transactionProjectCollection.localId,
          context.claim.taskId,
        );
        yield* writer.commit(transactionProjectCollection.localId, {
          mutationId: "settled",
          expectedRevision: previous.revision,
          changes: [
            {
              type: "put",
              key: context.claim.taskId,
              value: { count: payload.count, threadId: context.claim.scope.threadId },
            },
          ],
        });
        yield* Effect.sync(() => {
          executions += 1;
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
    {
      declaration: transactionProjectCollection,
      schema: Schema.Struct({ count: Schema.Int, threadId: Schema.String }),
      migrations: [],
    },
    {
      declaration: transactionNotesCollection,
      schema: Schema.Struct({ note: Schema.String, actor: Schema.String }),
      migrations: [],
    },
  ],
  activate: Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        activations += 1;
      }),
      () =>
        Effect.sync(() => {
          finalizations += 1;
        }),
    );
    return [
      implementFeatureOperation(
        transactionNotesRead,
        Effect.fn("TransactionFixture.projectNotes")(function* () {
          const storage = yield* FeatureProjectStorage;
          return yield* storage.read(transactionNotesCollection.localId, "current");
        }),
      ),
      implementFeatureOperation(
        transactionProjectRead,
        Effect.fn("TransactionFixture.projectRecords")(function* () {
          const storage = yield* FeatureProjectStorage;
          return yield* storage.list(transactionProjectCollection.localId, {});
        }),
      ),
      implementFeatureOperation(
        transactionRead,
        Effect.fn("TransactionFixture.context")(function* () {
          const invocation = yield* FeatureInvocation;
          const context = yield* invocation.readThreadContext;
          return { threadTitle: context.threadTitle };
        }),
      ),
    ];
  }),
} satisfies ServerFeaturePlugin;

export const runtimeIdentity = {
  FeatureInvocation,
  FeatureTaskContext,
  FeatureProjectStorage,
  FeatureProjectStorageWriter,
  effectGen: Effect.gen,
  contextService: Context.Service,
  counts: () => ({ activations, finalizations, decisions, executions }),
};
