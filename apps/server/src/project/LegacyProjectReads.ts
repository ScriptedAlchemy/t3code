import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  type EnvironmentId,
  OrchestrationV2ConversationMessageJson,
  type ProjectCodeError,
  type ProjectCodeQueryInput,
  ProjectCodeQueryResult,
  type ProjectFileHistoryError,
  type ProjectFileHistoryInput,
  ProjectFileHistoryResult,
  ProjectKnowledgeError,
  type ProjectKnowledgeReadSourceInput,
  type ProjectKnowledgeSearchInput,
  type ProjectKnowledgeSource,
  type ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Hex from "effect/encoding/Hex";
import * as SqlClient from "effect/sql/SqlClient";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as FeatureRuntime from "../plugins/FeatureRuntime.ts";

const decodeResult = Schema.decodeUnknownEffect(ProjectCodeQueryResult, {
  onExcessProperty: "error",
});
const decodeHistory = Schema.decodeUnknownEffect(ProjectFileHistoryResult);
const encodeEvidence = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const decodeMessage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);

export const codeBinding = (tools: ReadonlyArray<FeatureRuntime.FeatureToolBinding>) =>
  tools.find(
    ({ pluginId, declaration, version, isCurrent }) =>
      pluginId === "tracedecay/workspace" &&
      declaration.access === "read" &&
      declaration.localId === "code-query" &&
      declaration.operationId === "code-query" &&
      version === "1" &&
      isCurrent(),
  );

export const capabilities = (
  tools: ReadonlyArray<FeatureRuntime.FeatureToolBinding>,
  principal: FeatureRuntime.FeaturePrincipal,
) =>
  principal.scopes.includes(AuthFilesystemReadScope) &&
  principal.scopes.includes(AuthOrchestrationReadScope) &&
  codeBinding(tools)
    ? {
        projectCode: true,
        projectCodeFreshness: true,
        projectCodeTests: true,
        projectCodeAffected: true,
        projectCodePath: true,
        projectCodeFileHistory: true,
      }
    : {};

const failed = (reason: "worker-failed" | "invalid-result"): ProjectCodeError => ({
  _tag: "analysis-failed",
  path: "",
  reason,
});

export const query = Effect.fn("LegacyProjectReads.query")(function* (
  input: ProjectCodeQueryInput,
  environmentId: EnvironmentId,
  principal: FeatureRuntime.FeaturePrincipal,
  callerThreadId?: ThreadId,
) {
  const runtime = yield* FeatureRuntime.FeatureRuntime;
  const binding = codeBinding(runtime.tools);
  const threadId = input.threadId ?? callerThreadId;
  if (!binding || !threadId || (callerThreadId !== undefined && callerThreadId !== threadId))
    return yield* Effect.fail(failed("worker-failed"));
  const random = yield* SecureRandom.SecureRandom;
  const result = yield* runtime
    .invokeTool(
      {
        name: binding.name,
        environmentId,
        projectId: input.projectId,
        threadId,
        requestId: yield* random.uuidV4(),
        input: input.query,
        requireProjectRoot: input.threadId === undefined,
      },
      principal,
    )
    .pipe(
      Effect.mapError((error): ProjectCodeError =>
        error.code === "invalid-scope"
          ? { _tag: "thread-project-mismatch", threadId, projectId: input.projectId }
          : failed("worker-failed"),
      ),
    );
  const value = yield* decodeResult(result.value).pipe(
    Effect.mapError(() => failed("invalid-result")),
  );
  if (!binding.isCurrent() || value.operation !== input.query.operation)
    return yield* Effect.fail(failed("invalid-result"));
  return value;
});

const unavailable: ProjectFileHistoryError = { _tag: "history-unavailable" };

// Checkpoints are canonical host records. Bound the scan and refuse oversize histories
// rather than publishing a partial result as a complete, independently maintained index.
export const fileHistory = Effect.fn("LegacyProjectReads.fileHistory")(function* (
  input: ProjectFileHistoryInput,
) {
  const sql = yield* SqlClient.SqlClient;
  const path = input.path
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(\.\/)+/, "");
  const limit = input.limit ?? 20;
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const [project] =
          yield* sql`SELECT 1 FROM projection_projects WHERE project_id = ${input.projectId} AND deleted_at IS NULL`;
        if (!project)
          return yield* Effect.fail({
            _tag: "project-not-found",
            projectId: input.projectId,
          } as const);
        const [budget] = yield* sql<{ count: number; bytes: number }>`
      SELECT count(*) AS count, coalesce(sum(size), 0) AS bytes FROM (
        SELECT length(CAST(c.payload_json AS BLOB)) AS size
        FROM orchestration_v2_projection_threads t
        JOIN orchestration_v2_projection_checkpoints c ON c.thread_id = t.thread_id
        WHERE t.project_id = ${input.projectId} AND t.deleted_at IS NULL LIMIT 10001
      )`;
        if (!budget || budget.count > 10000 || budget.bytes > 16 * 1024 * 1024)
          return yield* Effect.fail(unavailable);
        const rows = yield* sql`
      WITH matches AS (
        SELECT t.thread_id, t.title, t.archived_at, c.captured_at, c.checkpoint_id, f.value,
          row_number() OVER (PARTITION BY c.checkpoint_id ORDER BY f.key DESC) AS occurrence
        FROM orchestration_v2_projection_threads t
        JOIN orchestration_v2_projection_checkpoints c ON c.thread_id = t.thread_id
        JOIN json_each(c.payload_json, '$.files') f
        WHERE t.project_id = ${input.projectId} AND t.deleted_at IS NULL
          AND json_type(c.payload_json, '$.files') = 'array' AND f.type = 'object'
          AND json_extract(f.value, '$.path') = ${path}
      ), ranked AS (
        SELECT *, row_number() OVER (PARTITION BY thread_id ORDER BY captured_at DESC, checkpoint_id DESC) AS recency,
          count(*) OVER thread AS checkpoints,
          sum(coalesce(json_extract(value, '$.additions'), 0)) OVER thread AS additions,
          sum(coalesce(json_extract(value, '$.deletions'), 0)) OVER thread AS deletions
        FROM matches WHERE occurrence = 1 WINDOW thread AS (PARTITION BY thread_id)
      )
      SELECT thread_id AS "threadId", title, archived_at AS "archivedAt", captured_at AS "lastCheckpointAt",
        checkpoints, additions, deletions, coalesce(json_extract(value, '$.kind'), 'modified') AS "lastKind"
      FROM ranked WHERE recency = 1 ORDER BY captured_at DESC, thread_id LIMIT ${limit + 1}`;
        return yield* decodeHistory({
          path,
          relation: "present-at-checkpoint",
          entries: rows.slice(0, limit).map(({ archivedAt, title, lastKind, ...row }) => ({
            ...row,
            archived: archivedAt !== null,
            title: typeof title === "string" ? title.slice(0, 512) : title,
            lastKind: typeof lastKind === "string" ? lastKind.slice(0, 512) : lastKind,
          })),
          limitReached: rows.length > limit,
          index: { state: "complete", pendingCheckpoints: 0 },
        });
      }),
    )
    .pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((error): ProjectFileHistoryError =>
        error._tag === "project-not-found" ? error : unavailable,
      ),
    );
});

function provenanceFor(message: OrchestrationV2ConversationMessageJson) {
  if (message.role !== "user") return undefined;
  const { senderThreadId, linkedSender, creationSource, createdBy } = message;
  const forwarded = senderThreadId !== undefined || linkedSender !== undefined;
  const automated =
    message.notification !== undefined ||
    message.delegatedCompletion !== undefined ||
    message.scheduledTaskId !== undefined;
  if (!forwarded && !automated && createdBy === "user") return undefined;
  return {
    createdBy: forwarded ? "agent" : createdBy === "user" ? "system" : createdBy,
    creationSource,
    ...(senderThreadId === undefined ? {} : { senderThreadId }),
    ...(linkedSender === undefined ? {} : { linkedSender }),
  } as const;
}

export const readSource = Effect.fn("LegacyProjectReads.readSource")(function* (
  input: ProjectKnowledgeReadSourceInput,
): Effect.fn.Return<
  ProjectKnowledgeSource,
  ProjectKnowledgeError,
  SqlClient.SqlClient | Digest.Digest
> {
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* Digest.Digest;
  const storage = () =>
    new ProjectKnowledgeError({ reason: "storage", projectId: input.projectId });
  const [row] = yield* sql<{
    projectId: string | null;
    title: string;
    deleted: number;
    archived: number;
    streaming: number;
    payload: string | null;
    runId: string | null;
    role: string | null;
  }>`
    SELECT t.project_id AS "projectId", t.title, t.deleted_at IS NOT NULL AS deleted,
      t.archived_at IS NOT NULL AS archived, m.run_id AS "runId", m.role, m.streaming,
      CASE WHEN r.status IS NOT 'rolled_back' THEN m.payload_json END AS payload
    FROM projection_projects p
    LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = ${input.threadId}
    LEFT JOIN orchestration_v2_projection_messages m ON m.thread_id = t.thread_id AND m.message_id = ${input.messageId}
    LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = m.run_id
    WHERE p.project_id = ${input.projectId} AND p.deleted_at IS NULL`.pipe(
    NodeSqliteClient.readOnly,
    Effect.mapError(storage),
  );
  if (!row) return { state: "unavailable", reason: "deleted" };
  if (row.projectId === null) return { state: "unavailable", reason: "missing" };
  if (row.projectId !== input.projectId) return { state: "unavailable", reason: "wrong_project" };
  if (row.deleted) return { state: "unavailable", reason: "deleted" };
  if (row.archived && !input.includeArchived) return { state: "unavailable", reason: "archived" };
  if (!row.payload) return { state: "unavailable", reason: "missing" };
  const message = yield* decodeMessage(row.payload).pipe(Effect.mapError(storage));
  if (
    message.id !== input.messageId ||
    message.threadId !== input.threadId ||
    message.runId !== row.runId ||
    message.role !== row.role ||
    message.role === "system"
  )
    return { state: "unavailable", reason: "missing" };
  if (row.streaming || message.streaming) return { state: "unavailable", reason: "streaming" };
  const provenance = provenanceFor(message);
  const linked = provenance?.linkedSender;
  const evidence =
    provenance === undefined
      ? message.text
      : yield* encodeEvidence([
          "message-provenance-v1",
          provenance.createdBy,
          provenance.creationSource,
          provenance.senderThreadId ?? null,
          linked ? [linked.environmentId, linked.threadId, linked.title] : null,
          message.text,
        ]).pipe(Effect.mapError(storage));
  const digest = Hex.encode(
    yield* crypto
      .digest(Digest.sha256, new TextEncoder().encode(evidence))
      .pipe(Effect.mapError(storage)),
  );
  if (input.digest !== undefined && input.digest !== digest)
    return { state: "unavailable", reason: "changed" };
  return {
    state: "available",
    text: message.text,
    title: row.title,
    role: message.role,
    ...(provenance === undefined ? {} : { provenance }),
    createdAt: DateTime.formatIso(message.createdAt),
    archived: Boolean(row.archived),
    source: {
      kind: "message",
      threadId: input.threadId,
      messageId: input.messageId,
      digest,
      ...(message.runId === null ? {} : { runId: message.runId }),
    },
  };
});

// The fork permits message matches when its ranking kernel is absent. Adopted
// records carry neither its ranking inputs nor the receipts for reinforcement.
export const search = Effect.fn("LegacyProjectReads.search")(function* (
  input: ProjectKnowledgeSearchInput,
) {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadSearch.ThreadSearch;
  const storage = () =>
    new ProjectKnowledgeError({ reason: "storage", projectId: input.projectId });
  const [project] =
    yield* sql`SELECT 1 FROM projection_projects WHERE project_id = ${input.projectId} AND deleted_at IS NULL`.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(storage),
    );
  if (!project)
    return yield* new ProjectKnowledgeError({
      reason: "missing_project",
      projectId: input.projectId,
    });
  const limit = input.messageLimit ?? input.limit;
  const messages = yield* threads
    .search({
      projectIds: [input.projectId],
      query: input.query,
      ...(limit === undefined ? {} : { limit }),
    })
    .pipe(Effect.mapError(storage));
  if (messages.matches.some((hit) => hit.projectId !== input.projectId)) return yield* storage();
  return { messages, facts: { state: "unavailable", reason: "kernel_unavailable" } } as const;
});
