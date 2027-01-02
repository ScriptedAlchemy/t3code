import {
  CommandId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ThreadPolicyOperationError,
  ThreadPolicyRebindRequest,
  ThreadPolicyRecoveryResult,
  type ThreadPolicyScope,
} from "@t3tools/contracts/threadPolicy";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  toPersistenceSqlError,
  type OrchestrationCommandReceiptRepositoryError,
} from "./Errors.ts";

export const OrchestrationCommandReceipt = Schema.Struct({
  commandId: CommandId,
  aggregateKind: Schema.Literals(["project", "thread"]),
  aggregateId: Schema.Union([ProjectId, ThreadId]),
  commandType: Schema.String,
  acceptedAt: IsoDateTime,
  resultSequence: NonNegativeInt,
  status: Schema.Literals(["accepted", "rejected"]),
  error: Schema.NullOr(Schema.String),
});
export type OrchestrationCommandReceipt = typeof OrchestrationCommandReceipt.Type;

export const GetByCommandIdInput = Schema.Struct({
  commandId: CommandId,
});
export type GetByCommandIdInput = typeof GetByCommandIdInput.Type;

export class OrchestrationCommandReceiptRepository extends Context.Service<
  OrchestrationCommandReceiptRepository,
  {
    /** The thread still exists, in whichever project it is now. */
    readonly assertPolicyThread: (
      threadId: ThreadPolicyScope["threadId"],
    ) => Effect.Effect<void, ThreadPolicyOperationError>;
    readonly assertPolicyScope: (
      scope: ThreadPolicyScope,
    ) => Effect.Effect<void, ThreadPolicyOperationError>;
    readonly getPolicyRequest: (
      commandId: CommandId,
    ) => Effect.Effect<Option.Option<ThreadPolicyRebindRequest>, ThreadPolicyOperationError>;
    readonly recoverPolicyCommand: (
      request: ThreadPolicyRebindRequest,
    ) => Effect.Effect<ThreadPolicyRecoveryResult, ThreadPolicyOperationError>;
    readonly recordPolicyCommand: (
      request: ThreadPolicyRebindRequest,
      outcome: Exclude<ThreadPolicyRecoveryResult, { status: "missing" }>,
    ) => Effect.Effect<void, ThreadPolicyOperationError>;
    readonly insertIfAbsent: (
      receipt: OrchestrationCommandReceipt,
    ) => Effect.Effect<boolean, OrchestrationCommandReceiptRepositoryError>;

    readonly upsert: (
      receipt: OrchestrationCommandReceipt,
    ) => Effect.Effect<void, OrchestrationCommandReceiptRepositoryError>;

    readonly prepareUpsert: (receipt: OrchestrationCommandReceipt) => Statement.Statement<unknown>;

    /**
     * Statements around a command's writes, sent as one transaction: `reserve` fails with a
     * constraint error when the id is taken, `settle` stores the newest event's sequence.
     */
    readonly prepareCommit: (receipt: OrchestrationCommandReceipt) => {
      readonly reserve: Statement.Statement<unknown>;
      readonly settle: Statement.Statement<unknown>;
    };

    readonly getByCommandId: (
      input: GetByCommandIdInput,
    ) => Effect.Effect<
      Option.Option<OrchestrationCommandReceipt>,
      OrchestrationCommandReceiptRepositoryError
    >;
  }
>()("t3/persistence/OrchestrationCommandReceipts/OrchestrationCommandReceiptRepository") {}

const policyRequestCodec = Schema.fromJsonString(ThreadPolicyRebindRequest);
const encodePolicyRequest = Schema.encodeSync(policyRequestCodec);
const decodePolicyRequest = Schema.decodeUnknownEffect(policyRequestCodec);
const policyOutcomeCodec = Schema.fromJsonString(ThreadPolicyRecoveryResult);
const encodePolicyOutcome = Schema.encodeSync(policyOutcomeCodec);
const decodePolicyOutcome = Schema.decodeUnknownEffect(policyOutcomeCodec);
const samePolicyRequest = Schema.toEquivalence(ThreadPolicyRebindRequest);
const isPolicyError = Schema.is(ThreadPolicyOperationError);

const makeOrchestrationCommandReceiptRepository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const insertReceipt = (receipt: typeof OrchestrationCommandReceipt.Encoded) => sql`
    INSERT INTO orchestration_command_receipts (
      command_id,
      aggregate_kind,
      aggregate_id,
      command_type,
      accepted_at,
      result_sequence,
      status,
      error
    )
    VALUES (
      ${receipt.commandId},
      ${receipt.aggregateKind},
      ${receipt.aggregateId},
      ${receipt.commandType},
      ${receipt.acceptedAt},
      ${receipt.resultSequence},
      ${receipt.status},
      ${receipt.error}
    )
  `;
  const prepareUpsert = (receipt: typeof OrchestrationCommandReceipt.Encoded) => sql`
    ${insertReceipt(receipt)}
    ON CONFLICT (command_id)
    DO UPDATE SET
      aggregate_kind = excluded.aggregate_kind,
      aggregate_id = excluded.aggregate_id,
      command_type = excluded.command_type,
      accepted_at = excluded.accepted_at,
      result_sequence = excluded.result_sequence,
      status = excluded.status,
      error = excluded.error
  `;
  const upsertReceiptRow = SqlSchema.void({
    Request: OrchestrationCommandReceipt,
    execute: prepareUpsert,
  });

  const findReceiptByCommandId = SqlSchema.findOneOption({
    Request: GetByCommandIdInput,
    Result: OrchestrationCommandReceipt,
    execute: ({ commandId }) =>
      sql`
        SELECT
          command_id AS "commandId",
          aggregate_kind AS "aggregateKind",
          aggregate_id AS "aggregateId",
          command_type AS "commandType",
          accepted_at AS "acceptedAt",
          result_sequence AS "resultSequence",
          status,
          error
        FROM orchestration_command_receipts
        WHERE command_id = ${commandId}
      `,
  });

  const upsert: OrchestrationCommandReceiptRepository["Service"]["upsert"] = (receipt) =>
    upsertReceiptRow(receipt).pipe(
      Effect.mapError(toPersistenceSqlError("OrchestrationCommandReceiptRepository.upsert:query")),
    );

  const insertIfAbsent: OrchestrationCommandReceiptRepository["Service"]["insertIfAbsent"] = (
    receipt,
  ) =>
    sql<{ readonly command_id: string }>`
      ${insertReceipt(receipt)}
      ON CONFLICT(command_id) DO NOTHING
      RETURNING command_id
    `.pipe(
      Effect.map((rows) => rows.length === 1),
      Effect.mapError(
        toPersistenceSqlError("OrchestrationCommandReceiptRepository.insertIfAbsent:query"),
      ),
    );

  const getByCommandId: OrchestrationCommandReceiptRepository["Service"]["getByCommandId"] = (
    input,
  ) =>
    findReceiptByCommandId(input).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        toPersistenceSqlError("OrchestrationCommandReceiptRepository.getByCommandId:query"),
      ),
    );

  const assertLivePolicyThread = Effect.fn("OrchestrationCommandReceipts.assertLivePolicyThread")(
    function* (
      threadId: ThreadPolicyScope["threadId"],
      projectId: ThreadPolicyScope["projectId"] | null,
    ) {
      const matches = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_threads AS thread
      JOIN projection_projects AS project ON project.project_id = thread.project_id
      WHERE thread.thread_id = ${threadId}
        AND (${projectId} IS NULL OR thread.project_id = ${projectId})
        AND thread.deleted_at IS NULL AND project.deleted_at IS NULL
      LIMIT 1
    `.pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Thread policy receipt read failed", { errorTag: error._tag }),
        ),
        Effect.mapError(() => new ThreadPolicyOperationError({ code: "internal" })),
      );
      if (matches.length !== 1)
        return yield* new ThreadPolicyOperationError({ code: "invalid-scope" });
    },
  );
  const assertPolicyScope = (scope: ThreadPolicyScope) =>
    assertLivePolicyThread(scope.threadId, scope.projectId);
  const assertPolicyThread = (threadId: ThreadPolicyScope["threadId"]) =>
    assertLivePolicyThread(threadId, null);

  const recoverPolicyCommand = Effect.fn("OrchestrationCommandReceipts.recoverPolicyCommand")(
    function* (request: ThreadPolicyRebindRequest) {
      yield* assertPolicyScope(request.scope);
      const rows = yield* sql<{
        readonly command_type: string;
        readonly aggregate_kind: string;
        readonly aggregate_id: string;
        readonly request_json: string | null;
        readonly outcome_json: string | null;
      }>`
        SELECT receipt.command_type, receipt.aggregate_kind, receipt.aggregate_id,
          policy.request_json, policy.outcome_json
        FROM orchestration_command_receipts AS receipt
        LEFT JOIN orchestration_v2_thread_policy_commands AS policy USING (command_id)
        WHERE receipt.command_id = ${request.commandId}
        LIMIT 1
      `;
      const row = rows[0];
      if (row === undefined) return { status: "missing" as const, commandId: request.commandId };
      if (
        row.command_type !== "thread.policy.rebind" ||
        row.aggregate_kind !== "thread" ||
        row.aggregate_id !== request.scope.threadId ||
        row.request_json === null ||
        row.outcome_json === null
      )
        return yield* new ThreadPolicyOperationError({ code: "command-conflict" });
      const storedRequest = yield* decodePolicyRequest(row.request_json);
      if (!samePolicyRequest(storedRequest, request))
        return yield* new ThreadPolicyOperationError({ code: "command-conflict" });
      const outcome = yield* decodePolicyOutcome(row.outcome_json);
      if (outcome.status === "missing" || outcome.commandId !== request.commandId)
        return yield* new ThreadPolicyOperationError({ code: "internal" });
      return outcome;
    },
    (effect) =>
      sql.withTransaction(effect).pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) =>
          isPolicyError(cause) ? cause : new ThreadPolicyOperationError({ code: "internal" }),
        ),
      ),
  );

  const getPolicyRequest = Effect.fn("OrchestrationCommandReceipts.getPolicyRequest")(
    function* (commandId: CommandId) {
      const rows = yield* sql<{ readonly request_json: string }>`
        SELECT request_json FROM orchestration_v2_thread_policy_commands WHERE command_id = ${commandId}
      `;
      const row = rows[0];
      return row === undefined
        ? Option.none()
        : Option.some(yield* decodePolicyRequest(row.request_json));
    },
    (effect) =>
      effect.pipe(
        NodeSqliteClient.readOnly,
        Effect.tapError((error) =>
          Effect.logWarning("Thread policy receipt read failed", { errorTag: error._tag }),
        ),
        Effect.mapError(() => new ThreadPolicyOperationError({ code: "internal" })),
      ),
  );

  const recordPolicyCommand = Effect.fn("OrchestrationCommandReceipts.recordPolicyCommand")(
    function* (
      request: ThreadPolicyRebindRequest,
      outcome: Exclude<ThreadPolicyRecoveryResult, { status: "missing" }>,
    ) {
      yield* assertPolicyScope(request.scope);
      yield* sql`
        INSERT INTO orchestration_v2_thread_policy_commands (command_id, thread_id, request_json, outcome_json)
        VALUES (${request.commandId}, ${request.scope.threadId}, ${encodePolicyRequest(request)}, ${encodePolicyOutcome(outcome)})
      `;
    },
    (effect) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isPolicyError(cause) ? cause : new ThreadPolicyOperationError({ code: "internal" }),
        ),
      ),
  );

  const prepareCommit: OrchestrationCommandReceiptRepository["Service"]["prepareCommit"] = (
    receipt,
  ) => ({
    reserve: insertReceipt(receipt),
    settle: sql`
      UPDATE orchestration_command_receipts
      SET result_sequence = (SELECT MAX(sequence) FROM orchestration_events)
      WHERE command_id = ${receipt.commandId}
    `,
  });

  return {
    assertPolicyScope,
    assertPolicyThread,
    getPolicyRequest,
    recoverPolicyCommand,
    recordPolicyCommand,
    insertIfAbsent,
    upsert,
    prepareUpsert,
    prepareCommit,
    getByCommandId,
  } satisfies OrchestrationCommandReceiptRepository["Service"];
});

export const layer = Layer.effect(
  OrchestrationCommandReceiptRepository,
  makeOrchestrationCommandReceiptRepository,
);
