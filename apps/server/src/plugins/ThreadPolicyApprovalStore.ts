import { CommandId, NonNegativeInt, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import {
  ThreadPolicyApproval,
  ThreadPolicyBinding,
  ThreadPolicyApprovalListInput,
  ThreadPolicyApprovalRespondRequest,
  ThreadPolicyApprovalRespondResult,
  ThreadPolicyScope,
} from "@t3tools/contracts/threadPolicy";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { canonicalJson } from "./DomainPlanner.ts";

const Principal = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isTrimmed(),
  Schema.isMaxLength(128),
);
const ApprovalPayload = Schema.Json.check(
  Schema.makeFilter(
    (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 2_097_152,
    { message: "The approval payload exceeds its size limit." },
  ),
);

export const StoredApproval = Schema.Struct({
  ...ThreadPolicyApproval.fields,
  binding: ThreadPolicyBinding,
  payload: ApprovalPayload,
  requestingPrincipal: Principal,
});
export type StoredApproval = typeof StoredApproval.Type;

const Finalization = Schema.Struct({
  proposalId: ThreadPolicyApproval.fields.id,
  scope: ThreadPolicyScope,
  digest: ThreadPolicyApproval.fields.digest,
  status: Schema.Literals(["approved", "declined", "expired", "cancelled", "stale"]),
  resolvedAt: ThreadPolicyApproval.fields.requestedAt,
  resultSequence: NonNegativeInt,
});

export class ApprovalStoreError extends Schema.TaggedError<
  ApprovalStoreError,
  { readonly brand: unique symbol }
>()("ApprovalStoreError", {
  operation: Schema.String,
  reason: Schema.Literals(["invalid-input", "conflict", "stale", "storage"]),
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

/** Mutations join the caller's SQL transaction, including receipt writes and thread erasure. */
export class ThreadPolicyApprovalStore extends Context.Service<
  ThreadPolicyApprovalStore,
  {
    readonly insert: (record: StoredApproval) => Effect.Effect<boolean, ApprovalStoreError>;
    readonly get: (
      proposalId: string,
      scope: ThreadPolicyScope,
    ) => Effect.Effect<StoredApproval | null, ApprovalStoreError>;
    readonly getBySourceCommandId: (
      commandId: CommandId,
    ) => Effect.Effect<StoredApproval | null, ApprovalStoreError>;
    readonly getThreadAttachmentIds: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ChatAttachmentId>, ApprovalStoreError>;
    /** Whether the thread holds a proposal the user can still answer. */
    readonly hasPending: (
      threadId: ThreadId,
      now: string,
    ) => Effect.Effect<boolean, ApprovalStoreError>;
    /** Whether an approval has a message the user neither got sent nor chose to drop. */
    readonly holdsMessage: (threadId: ThreadId) => Effect.Effect<boolean, ApprovalStoreError>;
    readonly list: (
      input: ThreadPolicyApprovalListInput,
    ) => Effect.Effect<ReadonlyArray<ThreadPolicyApproval>, ApprovalStoreError>;
    readonly finalize: (
      input: typeof Finalization.Type,
    ) => Effect.Effect<ThreadPolicyApproval | null, ApprovalStoreError>;
    readonly expire: (
      scope: ThreadPolicyScope,
      now: string,
    ) => Effect.Effect<ReadonlyArray<ThreadPolicyApproval>, ApprovalStoreError>;
    readonly cancelThread: (
      threadId: ThreadId,
      now: string,
      resultSequence?: number,
    ) => Effect.Effect<ReadonlyArray<ThreadPolicyApproval>, ApprovalStoreError>;
    /** Every pending proposal of a live thread, overdue ones and those from its earlier project included. */
    readonly listPending: Effect.Effect<
      ReadonlyArray<Pick<ThreadPolicyApproval, "id" | "scope" | "expiresAt">>,
      ApprovalStoreError
    >;
    readonly purgeThread: (threadId: ThreadId) => Effect.Effect<void, ApprovalStoreError>;
    readonly recordResponse: (
      request: ThreadPolicyApprovalRespondRequest,
      principal: string,
      result: ThreadPolicyApprovalRespondResult,
    ) => Effect.Effect<boolean, ApprovalStoreError>;
    readonly recoverResponse: (
      request: ThreadPolicyApprovalRespondRequest,
      principal: string,
    ) => Effect.Effect<ThreadPolicyApprovalRespondResult | null, ApprovalStoreError>;
  }
>()("t3/plugins/ThreadPolicyApprovalStore") {}

interface ApprovalRow {
  readonly record_json: string;
  readonly status: ThreadPolicyApproval["status"];
  readonly resolved_at: string | null;
  readonly result_sequence: number | null;
}

const decodeStored = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredApproval));
const decodeScope = Schema.decodeUnknownEffect(ThreadPolicyScope);
const decodeAttachmentIds = Schema.decodeUnknownEffect(Schema.Array(ChatAttachmentId));
const decodeResult = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ThreadPolicyApprovalRespondResult),
);
const publicApproval = Schema.decodeUnknownSync(ThreadPolicyApproval);
const isStoreError = Schema.is(ApprovalStoreError);
const sameScope = Schema.toEquivalence(ThreadPolicyScope);

export function toPublicApproval(record: StoredApproval): ThreadPolicyApproval {
  return publicApproval(record);
}

const storageError = (operation: string) => (cause: unknown) =>
  isStoreError(cause) ? cause : new ApprovalStoreError({ operation, reason: "storage", cause });

const capture = <Value>(
  schema: Schema.Codec<Value, unknown>,
  input: unknown,
  operation: string,
) => {
  const codec = Schema.fromJsonString(schema);
  return Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(input).pipe(
    Effect.flatMap(Schema.encodeEffect(codec)),
    Effect.flatMap(Schema.decodeEffect(codec)),
    Effect.mapError(
      (cause) => new ApprovalStoreError({ operation, reason: "invalid-input", cause }),
    ),
  );
};

function validInstant(value: string): boolean {
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) && DateTime.formatIso(parsed.value) === value;
}

const decodeRecord = Effect.fn("ThreadPolicyApprovalStore.decodeRecord")(function* (
  row: ApprovalRow,
) {
  const record = yield* decodeStored(row.record_json);
  return {
    ...record,
    status: row.status,
    ...(row.resolved_at === null ? {} : { resolvedAt: row.resolved_at }),
    ...(row.result_sequence === null ? {} : { resultSequence: row.result_sequence }),
  } satisfies StoredApproval;
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const scoped = (scope: ThreadPolicyScope) => sql`
    environment_id = ${scope.environmentId} AND project_id = ${scope.projectId}
    AND thread_id = ${scope.threadId}
  `;

  const get = Effect.fn("ThreadPolicyApprovalStore.get")(
    function* (proposalId: string, scope: ThreadPolicyScope) {
      const currentScope = yield* capture(ThreadPolicyScope, scope, "get");
      const id = yield* capture(ThreadPolicyApproval.fields.id, proposalId, "get");
      const rows = yield* sql<ApprovalRow>`
        SELECT record_json, status, resolved_at, result_sequence
        FROM plugin_thread_policy_approvals WHERE proposal_id = ${id} AND ${scoped(currentScope)}
      `;
      return rows[0] === undefined ? null : yield* decodeRecord(rows[0]);
    },
    Effect.mapError(storageError("get")),
  );

  const insert = Effect.fn("ThreadPolicyApprovalStore.insert")(
    function* (input: StoredApproval) {
      const record = yield* capture(StoredApproval, input, "insert");
      if (
        record.status !== "pending" ||
        record.resolvedAt !== undefined ||
        record.resultSequence !== undefined ||
        !validInstant(record.requestedAt) ||
        !validInstant(record.expiresAt) ||
        record.expiresAt <= record.requestedAt
      )
        return yield* new ApprovalStoreError({ operation: "insert", reason: "invalid-input" });
      const encoded = canonicalJson(record);
      const rows = yield* sql<{ readonly proposal_id: string }>`
        INSERT INTO plugin_thread_policy_approvals (
          proposal_id, environment_id, project_id, thread_id, source_command_id,
          digest, record_json, status, requested_at, expires_at
        ) VALUES (
          ${record.id}, ${record.scope.environmentId}, ${record.scope.projectId},
          ${record.scope.threadId}, ${record.sourceCommandId}, ${record.digest},
          ${encoded}, 'pending', ${record.requestedAt}, ${record.expiresAt}
        ) ON CONFLICT DO NOTHING RETURNING proposal_id
      `;
      if (rows.length === 1) return true;
      const existing = yield* sql<{ readonly record_json: string }>`
        SELECT record_json FROM plugin_thread_policy_approvals
        WHERE proposal_id = ${record.id}
          OR (${scoped(record.scope)} AND source_command_id = ${record.sourceCommandId})
      `;
      if (existing.length !== 1 || existing[0]?.record_json !== encoded)
        return yield* new ApprovalStoreError({ operation: "insert", reason: "conflict" });
      return false;
    },
    Effect.mapError(storageError("insert")),
  );

  const getBySourceCommandId = Effect.fn("ThreadPolicyApprovalStore.getBySourceCommandId")(
    function* (commandId: CommandId) {
      const sourceCommandId = yield* capture(CommandId, commandId, "get-by-source-command-id");
      const rows = yield* sql<ApprovalRow>`
        SELECT record_json, status, resolved_at, result_sequence
        FROM plugin_thread_policy_approvals WHERE source_command_id = ${sourceCommandId} LIMIT 2
      `;
      if (rows.length > 1)
        return yield* new ApprovalStoreError({
          operation: "get-by-source-command-id",
          reason: "conflict",
        });
      return rows[0] === undefined ? null : yield* decodeRecord(rows[0]);
    },
    Effect.mapError(storageError("get-by-source-command-id")),
  );

  const list = Effect.fn("ThreadPolicyApprovalStore.list")(
    function* (input: ThreadPolicyApprovalListInput) {
      const request = yield* capture(ThreadPolicyApprovalListInput, input, "list");
      const rows = yield* sql<ApprovalRow>`
        SELECT record_json, status, resolved_at, result_sequence
        FROM plugin_thread_policy_approvals WHERE ${scoped(request.scope)}
        ORDER BY requested_at DESC, proposal_id ASC LIMIT ${request.limit ?? 100}
      `;
      return yield* Effect.forEach(rows, (row) =>
        decodeRecord(row).pipe(Effect.map(toPublicApproval)),
      );
    },
    Effect.mapError(storageError("list")),
  );

  const getThreadAttachmentIds = Effect.fn("ThreadPolicyApprovalStore.getThreadAttachmentIds")(
    function* (threadId: ThreadId) {
      const id = yield* capture(ThreadId, threadId, "get-thread-attachment-ids");
      const rows = yield* sql<{ readonly id: unknown }>`
        SELECT DISTINCT json_extract(attachment.value, '$.id') AS id
        FROM plugin_thread_policy_approvals AS approval,
          json_each(approval.record_json, '$.payload.command.attachments') AS attachment
        WHERE approval.thread_id = ${id}
          AND json_extract(approval.record_json, '$.payload.command.type') = 'message.dispatch'
      `;
      return yield* decodeAttachmentIds(rows.map((row) => row.id));
    },
    Effect.mapError(storageError("get-thread-attachment-ids")),
  );

  const hasPending = Effect.fn("ThreadPolicyApprovalStore.hasPending")(
    function* (threadId: ThreadId, now: string) {
      const id = yield* capture(ThreadId, threadId, "has-pending");
      const rows = yield* sql<{ readonly proposal_id: string }>`
        SELECT approval.proposal_id FROM plugin_thread_policy_approvals AS approval
        JOIN orchestration_v2_projection_threads AS thread
          ON thread.thread_id = approval.thread_id AND thread.project_id = approval.project_id
        WHERE approval.thread_id = ${id} AND approval.status = 'pending'
          AND approval.expires_at > ${now} LIMIT 1
      `;
      return rows.length > 0;
    },
    Effect.mapError(storageError("has-pending")),
  );

  const holdsMessage = Effect.fn("ThreadPolicyApprovalStore.holdsMessage")(
    function* (threadId: ThreadId) {
      const id = yield* capture(ThreadId, threadId, "holds-message");
      const rows = yield* sql<{ readonly proposal_id: string }>`
        SELECT proposal_id FROM plugin_thread_policy_approvals
        WHERE thread_id = ${id} AND status IN ('pending', 'expired', 'stale') LIMIT 1
      `;
      return rows.length > 0;
    },
    Effect.mapError(storageError("holds-message")),
  );

  const finalize = Effect.fn("ThreadPolicyApprovalStore.finalize")(
    function* (input: typeof Finalization.Type) {
      const request = yield* capture(Finalization, input, "finalize");
      if (!validInstant(request.resolvedAt))
        return yield* new ApprovalStoreError({ operation: "finalize", reason: "invalid-input" });
      const rows = yield* sql<ApprovalRow>`
        UPDATE plugin_thread_policy_approvals
        SET status = ${request.status}, resolved_at = ${request.resolvedAt},
          result_sequence = ${request.resultSequence}
        WHERE proposal_id = ${request.proposalId} AND ${scoped(request.scope)}
          AND digest = ${request.digest} AND status = 'pending'
          AND requested_at <= ${request.resolvedAt}
          AND (${request.status} != 'approved' OR expires_at > ${request.resolvedAt})
        RETURNING record_json, status, resolved_at, result_sequence
      `;
      return rows[0] === undefined ? null : toPublicApproval(yield* decodeRecord(rows[0]));
    },
    Effect.mapError(storageError("finalize")),
  );

  const expire = Effect.fn("ThreadPolicyApprovalStore.expire")(
    function* (scope: ThreadPolicyScope, now: string) {
      const currentScope = yield* capture(ThreadPolicyScope, scope, "expire");
      if (!validInstant(now))
        return yield* new ApprovalStoreError({ operation: "expire", reason: "invalid-input" });
      const rows = yield* sql<ApprovalRow>`
        UPDATE plugin_thread_policy_approvals SET status = 'expired', resolved_at = ${now}
        WHERE ${scoped(currentScope)} AND status = 'pending' AND expires_at <= ${now}
        RETURNING record_json, status, resolved_at, result_sequence
      `;
      return yield* Effect.forEach(rows, (row) =>
        decodeRecord(row).pipe(Effect.map(toPublicApproval)),
      );
    },
    Effect.mapError(storageError("expire")),
  );

  const cancelThread = Effect.fn("ThreadPolicyApprovalStore.cancelThread")(
    function* (threadId: ThreadId, now: string, resultSequence?: number) {
      const currentThreadId = yield* capture(ThreadId, threadId, "cancel-thread");
      if (!validInstant(now))
        return yield* new ApprovalStoreError({
          operation: "cancel-thread",
          reason: "invalid-input",
        });
      if (resultSequence !== undefined)
        yield* capture(NonNegativeInt, resultSequence, "cancel-thread");
      const rows = yield* sql<ApprovalRow>`
        UPDATE plugin_thread_policy_approvals
        SET status = 'cancelled', resolved_at = ${now}, result_sequence = ${resultSequence ?? null}
        WHERE thread_id = ${currentThreadId} AND status = 'pending'
        RETURNING record_json, status, resolved_at, result_sequence
      `;
      return yield* Effect.forEach(rows, (row) =>
        decodeRecord(row).pipe(Effect.map(toPublicApproval)),
      );
    },
    Effect.mapError(storageError("cancel-thread")),
  );

  const listPending = sql<{
    readonly id: string;
    readonly expiresAt: string;
    readonly environmentId: string;
    readonly projectId: string;
    readonly threadId: string;
  }>`
    SELECT approval.proposal_id AS "id", approval.expires_at AS "expiresAt",
      approval.environment_id AS "environmentId", approval.project_id AS "projectId",
      approval.thread_id AS "threadId"
    FROM plugin_thread_policy_approvals AS approval
      INDEXED BY plugin_thread_policy_approvals_pending
    JOIN orchestration_v2_projection_threads AS thread
      ON thread.thread_id = approval.thread_id
    JOIN projection_projects AS project ON project.project_id = thread.project_id
    WHERE approval.status = 'pending'
      AND thread.deleted_at IS NULL AND project.deleted_at IS NULL
  `.pipe(
    Effect.flatMap(
      Effect.forEach(({ id, expiresAt, ...scope }) =>
        decodeScope(scope).pipe(Effect.map((scope) => ({ id, expiresAt, scope }))),
      ),
    ),
    Effect.mapError(storageError("list-pending")),
    Effect.withSpan("ThreadPolicyApprovalStore.listPending"),
  );

  const purgeThread = Effect.fn("ThreadPolicyApprovalStore.purgeThread")(
    function* (threadId: ThreadId) {
      const currentThreadId = yield* capture(ThreadId, threadId, "purge-thread");
      yield* sql`DELETE FROM plugin_thread_policy_approval_receipts WHERE thread_id = ${currentThreadId}`;
      yield* sql`DELETE FROM plugin_thread_policy_approvals WHERE thread_id = ${currentThreadId}`;
    },
    Effect.mapError(storageError("purge-thread")),
  );

  const recoverResponse = Effect.fn("ThreadPolicyApprovalStore.recoverResponse")(
    function* (input: ThreadPolicyApprovalRespondRequest, principal: string) {
      const request = yield* capture(ThreadPolicyApprovalRespondRequest, input, "recover-response");
      const currentPrincipal = yield* capture(Principal, principal, "recover-response");
      const rows = yield* sql<{
        readonly request_json: string;
        readonly principal: string;
        readonly result_json: string;
      }>`
        SELECT request_json, principal, result_json FROM plugin_thread_policy_approval_receipts
        WHERE command_id = ${request.commandId}
      `;
      const row = rows[0];
      if (row === undefined) return null;
      if (row.principal !== currentPrincipal || row.request_json !== canonicalJson(request))
        return yield* new ApprovalStoreError({ operation: "recover-response", reason: "conflict" });
      return yield* decodeResult(row.result_json);
    },
    Effect.mapError(storageError("recover-response")),
  );

  const recordResponse = Effect.fn("ThreadPolicyApprovalStore.recordResponse")(
    function* (
      input: ThreadPolicyApprovalRespondRequest,
      principal: string,
      output: ThreadPolicyApprovalRespondResult,
    ) {
      const request = yield* capture(ThreadPolicyApprovalRespondRequest, input, "record-response");
      const currentPrincipal = yield* capture(Principal, principal, "record-response");
      const existing = yield* recoverResponse(request, currentPrincipal);
      const result = yield* capture(ThreadPolicyApprovalRespondResult, output, "record-response");
      if (existing !== null) {
        if (canonicalJson(existing) !== canonicalJson(result))
          return yield* new ApprovalStoreError({
            operation: "record-response",
            reason: "conflict",
          });
        return false;
      }
      if (
        result.commandId !== request.commandId ||
        result.approval.id !== request.proposalId ||
        result.approval.digest !== request.digest ||
        !sameScope(result.approval.scope, request.scope) ||
        result.approval.status === "pending" ||
        result.approval.resolvedAt === undefined ||
        (result.approval.resultSequence !== undefined &&
          result.approval.resultSequence !== result.sequence)
      )
        return yield* new ApprovalStoreError({
          operation: "record-response",
          reason: "invalid-input",
        });
      const stored = yield* get(request.proposalId, request.scope);
      if (
        stored === null ||
        canonicalJson(toPublicApproval(stored)) !== canonicalJson(result.approval)
      )
        return yield* new ApprovalStoreError({ operation: "record-response", reason: "stale" });
      const encoded = canonicalJson(result);
      const rows = yield* sql<{ readonly command_id: CommandId }>`
        INSERT INTO plugin_thread_policy_approval_receipts (
          command_id, thread_id, request_json, principal, result_json
        ) VALUES (
          ${request.commandId}, ${request.scope.threadId}, ${canonicalJson(request)},
          ${currentPrincipal}, ${encoded}
        ) ON CONFLICT (command_id) DO NOTHING RETURNING command_id
      `;
      if (rows.length === 1) return true;
      const concurrent = yield* recoverResponse(request, currentPrincipal);
      if (concurrent === null || canonicalJson(concurrent) !== encoded)
        return yield* new ApprovalStoreError({ operation: "record-response", reason: "conflict" });
      return false;
    },
    Effect.mapError(storageError("record-response")),
  );

  return ThreadPolicyApprovalStore.of({
    insert,
    get,
    getBySourceCommandId,
    getThreadAttachmentIds,
    hasPending,
    holdsMessage,
    list,
    finalize,
    expire,
    cancelThread,
    listPending,
    purgeThread,
    recordResponse,
    recoverResponse,
  });
});

export const layer = Layer.effect(ThreadPolicyApprovalStore, make);
