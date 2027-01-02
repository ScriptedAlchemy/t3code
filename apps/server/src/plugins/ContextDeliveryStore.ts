import { ThreadId, type RunId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2AppThreadJson,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import type { PluginOperationScope, PluginReadScope } from "@t3tools/contracts/plugins";
import {
  FeatureContextDeliveryObservation,
  FeatureContextDeliveryQuery,
  FeatureContextItem,
  FeatureContextObservationQuery,
  FeatureContextRequest,
  type FeatureContextCoverage,
  type FeatureContextDeliveryPage,
  type FeatureContextHandoffItem,
  type FeatureContextNativeSession,
  type FeatureContextObservationPage,
} from "@t3tools/plugin-api/feature-context";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import {
  evidenceRevision,
  evidenceRevisionSequence,
  evidenceRevisionSql,
} from "../persistence/OrchestrationEventStore.ts";
import * as ProgressChanges from "../persistence/progressChanges.ts";
import {
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import type { LinkedPullRequestSource } from "./FeatureEvidenceHost.ts";
import { canonicalJson, stableId } from "./canonicalIdentity.ts";

export const ContextPlanEntry = Schema.Struct({
  pluginId: Schema.String,
  releaseId: Schema.String,
  generation: Schema.String,
  contributorId: Schema.String,
  contributorVersion: Schema.Int,
  items: Schema.Array(FeatureContextItem),
});
export type ContextPlanEntry = typeof ContextPlanEntry.Type;
export const DeliveryStatus = Schema.Literals([
  "pending",
  "accepted",
  "unsent",
  "uncertain",
  "dropped",
]);
export type DeliveryStatus = typeof DeliveryStatus.Type;
export interface ContextDelivery {
  readonly deliveryId: string;
  readonly request: FeatureContextRequest;
  readonly plan: ReadonlyArray<ContextPlanEntry>;
  readonly planDigest: string;
  readonly status: DeliveryStatus;
}
interface ContextDomainSourceRevision {
  readonly pluginId: string;
  readonly domainId: string;
  readonly threadId: string;
  readonly stateVersion: number;
  readonly revision: number;
  readonly relations: ReadonlyArray<{ readonly localId: string; readonly targetThreadId: string }>;
}
/** A project storage collection revision a contributor read through declared storage. */
export interface ProjectStorageSource {
  readonly pluginId: string;
  readonly collectionId: string;
  readonly projectId: PluginOperationScope["projectId"];
  readonly revision: number;
}
interface ContextEvidenceSourceRevision {
  readonly evidenceVersion: "1" | "2" | "3";
  readonly pluginId: string;
  readonly scope: PluginOperationScope;
  readonly revision: string;
  /** Another thread of the project. It stays a valid source while archived. */
  readonly projectThread?: true;
  /** Read for a handoff that starts this run. The host's own start records are not a change. */
  readonly startsRunId?: RunId;
}
export type ContextSourceRevision =
  | ContextDomainSourceRevision
  | { readonly pluginId: string; readonly nativeSession: FeatureContextNativeSession }
  | ProjectStorageSource
  | (LinkedPullRequestSource & { readonly pluginId: string })
  | ContextEvidenceSourceRevision;
const ErasedContributor = Schema.Struct({
  pluginId: Schema.String,
  erasedContributorId: Schema.String,
});
type ContextSourceChange = ContextSourceRevision | typeof ErasedContributor.Type;

const evidenceKind = (source: Extract<ContextSourceRevision, { readonly scope: unknown }>) =>
  "linkKey" in source ? "linked-pr" : source.evidenceVersion === "3" ? "execution" : "thread";

/** One key per cited source, independent of revision and spelling; kinds never share a key. */
export const contextSourceKey = (source: ContextSourceRevision) =>
  "scope" in source
    ? JSON.stringify([
        evidenceKind(source),
        source.pluginId,
        source.scope.environmentId,
        source.scope.projectId,
        source.scope.threadId,
        ...("linkKey" in source
          ? [source.linkKey.host, source.linkKey.repository, source.linkKey.number]
          : []),
      ])
    : "nativeSession" in source
      ? JSON.stringify(["native", source.pluginId, source.nativeSession.id])
      : "collectionId" in source
        ? JSON.stringify(["project", source.pluginId, source.projectId, source.collectionId])
        : JSON.stringify(["domain", source.pluginId, source.threadId, source.domainId]);

export class ContextDeliveryError extends Schema.TaggedError<
  ContextDeliveryError,
  { readonly brand: unique symbol }
>()("ContextDeliveryError", {
  reason: Schema.Literals(["already-delivered", "uncertain", "stale", "invalid-query", "storage"]),
  erased: Schema.optionalKey(ErasedContributor),
  cause: Schema.optionalKey(Schema.Defect()),
}) {}
export class ContextDeliveryStore extends Context.Service<
  ContextDeliveryStore,
  {
    readonly assertReplayable: (
      request: FeatureContextRequest,
    ) => Effect.Effect<void, ContextDeliveryError>;
    readonly hasPrior: (
      request: FeatureContextRequest,
    ) => Effect.Effect<boolean, ContextDeliveryError>;
    readonly transitionHistoryAvailable: (
      request: FeatureContextRequest,
      pluginId: string,
      coverage: FeatureContextCoverage,
    ) => Effect.Effect<boolean, ContextDeliveryError>;
    readonly checkSources: (
      sources: ReadonlyArray<ContextSourceRevision>,
      isCurrent?: Effect.Effect<boolean>,
      deliveryId?: string,
    ) => Effect.Effect<ReadonlyArray<ContextSourceChange>, ContextDeliveryError>;
    readonly begin: (
      request: FeatureContextRequest,
      plan: ReadonlyArray<ContextPlanEntry>,
    ) => Effect.Effect<string, ContextDeliveryError>;
    readonly settle: (
      deliveryId: string,
      status: Exclude<DeliveryStatus, "pending">,
    ) => Effect.Effect<void, ContextDeliveryError>;
    readonly read: (
      scope: PluginOperationScope,
    ) => Effect.Effect<ReadonlyArray<ContextDelivery>, ContextDeliveryError>;
    readonly readNativeSession: (
      request: FeatureContextRequest,
    ) => Effect.Effect<FeatureContextNativeSession, ContextDeliveryError>;
    readonly query: (
      scope: PluginOperationScope,
      pluginId: string,
      query: FeatureContextDeliveryQuery,
    ) => Effect.Effect<FeatureContextDeliveryPage, ContextDeliveryError>;
    readonly observations: (
      scope: PluginOperationScope,
      pluginId: string,
      query: FeatureContextObservationQuery,
    ) => Effect.Effect<FeatureContextObservationPage, ContextDeliveryError>;
    /** The saved items of `itemIds` in these threads of the project, oldest first in each thread. */
    readonly handoffItems: (
      projectId: PluginOperationScope["projectId"],
      threadIds: ReadonlySet<ThreadId>,
      itemIds: ReadonlySet<string>,
    ) => Effect.Effect<ReadonlyArray<FeatureContextHandoffItem>, ContextDeliveryError>;
    readonly eraseSource: (
      scope: PluginOperationScope,
      pluginId: string,
      sourceId: string,
    ) => Effect.Effect<void, ContextDeliveryError>;
    readonly eraseProjectSource: (
      scope: PluginReadScope,
      pluginId: string,
      sourceId: string,
    ) => Effect.Effect<void, ContextDeliveryError>;
    readonly recordHostEvents: (
      events: ReadonlyArray<OrchestrationV2StoredEvent>,
    ) => Effect.Effect<void, ContextDeliveryError>;
  }
>()("t3/plugins/ContextDeliveryStore") {}

// The journal is host storage: it must read back any prompt the host admitted, so the
// plugin-facing length cap on `text` does not apply here. Nothing reads the text back but tests.
const JournalRequest = Schema.Struct({
  ...FeatureContextRequest.fields,
  text: Schema.String,
});
const decodeLinkedThread = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    OrchestrationV2AppThreadJson.mapFields(
      ({ id, projectId, branch, worktreePath, linkedPullRequest, pullRequests }) => ({
        id,
        projectId,
        branch,
        worktreePath,
        linkedPullRequest,
        pullRequests,
      }),
    ),
  ),
);
function currentLink(source: LinkedPullRequestSource, root: string, payload: string) {
  const decoded = decodeLinkedThread(payload);
  if (Option.isNone(decoded)) return false;
  const thread = decoded.value;
  const { binding } = source;
  if (
    thread.id !== source.scope.threadId ||
    thread.projectId !== source.scope.projectId ||
    root !== binding.workspaceRoot ||
    thread.worktreePath !== binding.worktreePath ||
    thread.branch !== binding.branch
  )
    return false;
  const link = visibleThreadPullRequests(threadPullRequestsOf(thread)).find((candidate) =>
    threadPullRequestKeysEqual(candidate, source.linkKey),
  );
  return (
    link !== undefined &&
    link.linkedAt === binding.linkedAt &&
    link.url === binding.url &&
    link.source === binding.source
  );
}
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(JournalRequest));
const decodePlan = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        ...ContextPlanEntry.fields,
        items: Schema.Array(Schema.Struct({ ...FeatureContextItem.fields, text: Schema.String })),
      }),
    ),
  ),
);
const decodeObservation = Schema.decodeUnknownSync(
  Schema.fromJsonString(FeatureContextDeliveryObservation.mapFields(Struct.omit(["sequence"]))),
);
const HistoryCursor = Schema.Struct({
  format: Schema.Literal(1),
  binding: Schema.String,
  epoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  watermark: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  position: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
const decodeCursor = Schema.decodeUnknownEffect(Schema.fromJsonString(HistoryCursor));
const decodeQuery = Schema.decodeUnknownEffect(FeatureContextDeliveryQuery);
const decodeObservationQuery = Schema.decodeUnknownEffect(FeatureContextObservationQuery);
const encodeItemIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeCursor = Schema.encodeSync(Schema.fromJsonString(HistoryCursor));
interface NativeSessionRow {
  readonly environment_id: string;
  readonly project_id: string;
  readonly provider_thread_id: string;
  readonly thread_id: string;
  readonly session_id: string;
  readonly continuity_epoch: number;
  readonly native_thread_id: string | null;
  readonly provider_session_id: string | null;
  readonly status: string;
  readonly core_sequence: number;
}
interface DeliveryRow {
  readonly delivery_id: string;
  readonly request_json: string;
  readonly plan_json: string;
  readonly plan_digest: string;
  readonly status: DeliveryStatus;
  readonly native_session_id: string;
  readonly continuity_epoch: number;
}
interface HistoryRow {
  readonly sequence: number;
  readonly observation_json: string;
}
const nativeSession = (row: NativeSessionRow): FeatureContextNativeSession => ({
  id: row.session_id,
  continuityEpoch: row.continuity_epoch,
  ...(row.native_thread_id === null ? {} : { nativeThreadId: row.native_thread_id }),
  retention: "unknown",
});
const historyItem = (row: HistoryRow): FeatureContextDeliveryObservation => ({
  ...decodeObservation(row.observation_json),
  sequence: row.sequence,
});
const isDeliveryError = Schema.is(ContextDeliveryError);
const storageError = (cause: unknown) =>
  isDeliveryError(cause) ? cause : new ContextDeliveryError({ reason: "storage", cause });
const keyOfRequest = (request: FeatureContextRequest) =>
  stableId(
    request.scope.environmentId,
    request.scope.projectId,
    request.scope.threadId,
    request.runId,
    request.attemptId,
    request.messageId,
    request.phase,
  );

export const layer = Layer.effect(
  ContextDeliveryStore,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const random = yield* SecureRandom.SecureRandom;
    // Erasure invalidates only the history it rewrote: one owner's observations in one thread.
    const erasedSince = (scope: PluginOperationScope, pluginId: string, watermark: number) =>
      sql`SELECT 1 FROM plugin_context_history
        WHERE environment_id = ${scope.environmentId} AND project_id = ${scope.projectId}
          AND thread_id = ${scope.threadId} AND plugin_id = ${pluginId} AND sequence > ${watermark}
          AND json_extract(observation_json, '$.kind') = 'erasure' LIMIT 1`.pipe(
        Effect.map((rows) => rows.length > 0),
      );
    const attribute = Effect.fn("ContextDeliveryStore.attribute")(function* (
      request: FeatureContextRequest,
    ) {
      const { scope } = request;
      // Only a projected native child may address its parent's run through a different thread.
      const [owner] = yield* sql<{ thread_id: string; inactive: number }>`
        SELECT r.thread_id, (t.deleted_at IS NOT NULL OR t.archived_at IS NOT NULL
          OR p.deleted_at IS NOT NULL OR p.archived_at IS NOT NULL) AS inactive
        FROM orchestration_v2_projection_runs r
        JOIN orchestration_v2_projection_run_attempts a
          ON a.run_id = r.run_id AND a.thread_id = r.thread_id AND a.attempt_id = ${request.attemptId}
        JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
        JOIN projection_projects p ON p.project_id = t.project_id
        WHERE r.run_id = ${request.runId} AND t.project_id = ${scope.projectId}
          AND (r.thread_id = ${scope.threadId} OR EXISTS (
            SELECT 1 FROM orchestration_v2_projection_subagents child
            JOIN orchestration_v2_projection_threads c ON c.thread_id = child.child_thread_id
            WHERE child.thread_id = r.thread_id AND child.run_id = r.run_id AND child.origin = 'provider_native'
              AND child.provider_thread_id = ${request.providerThreadId}
              AND c.thread_id = ${scope.threadId} AND c.project_id = t.project_id
              AND c.deleted_at IS NULL AND c.archived_at IS NULL
          ))`;
      if (!owner) return yield* new ContextDeliveryError({ reason: "invalid-query" });
      if (owner.inactive) return yield* new ContextDeliveryError({ reason: "stale" });
      return owner.thread_id === scope.threadId
        ? request
        : { ...request, scope: { ...scope, threadId: ThreadId.make(owner.thread_id) } };
    });

    /** Returns the request attributed to the thread that owns its run. */
    const assertReplayable = Effect.fn("ContextDeliveryStore.assertReplayable")(function* (
      input: FeatureContextRequest,
    ) {
      const request = yield* attribute(input);
      const existing = yield* sql<{
        status: DeliveryStatus;
      }>`SELECT status FROM plugin_context_deliveries
        WHERE request_key = ${keyOfRequest(request)} AND status NOT IN ('unsent', 'dropped') LIMIT 1`;
      if (existing[0] !== undefined)
        return yield* new ContextDeliveryError({
          reason: existing[0].status === "accepted" ? "already-delivered" : "uncertain",
        });
      return request;
    }, Effect.mapError(storageError));

    const ensureSession = Effect.fn("ContextDeliveryStore.ensureSession")(function* (
      scope: PluginOperationScope,
      providerThreadId: string,
      nativeThreadId?: string,
    ) {
      const existing = yield* sql<NativeSessionRow>`SELECT * FROM plugin_context_native_sessions
        WHERE environment_id = ${scope.environmentId} AND project_id = ${scope.projectId}
          AND thread_id = ${scope.threadId} AND provider_thread_id = ${providerThreadId}`;
      if (existing[0] !== undefined) {
        return existing[0];
      }
      const id = yield* random.uuidV4();
      const rows = yield* sql<NativeSessionRow>`INSERT INTO plugin_context_native_sessions
        (provider_thread_id, environment_id, project_id, thread_id, session_id, native_thread_id)
        VALUES (${providerThreadId}, ${scope.environmentId}, ${scope.projectId}, ${scope.threadId}, ${id}, ${nativeThreadId ?? null}) RETURNING *`;
      return rows[0]!;
    });

    // Receipt observations contain only source identities; erasure never has to recover plugin code.
    const appendHistory = Effect.fn("ContextDeliveryStore.appendHistory")(function* (
      deliveryId: string,
      kind: FeatureContextDeliveryObservation["kind"] = "delivery",
      boundary?: FeatureContextDeliveryObservation["nativeBoundary"],
      owner?: string,
    ) {
      const rows = yield* sql<DeliveryRow>`SELECT * FROM plugin_context_deliveries
        WHERE delivery_id = ${deliveryId}`;
      const row = rows[0];
      if (row === undefined) return;
      const request = decodeRequest(row.request_json);
      const current = yield* sql<NativeSessionRow>`SELECT * FROM plugin_context_native_sessions
        WHERE session_id = ${row.native_session_id}`;
      const knownNativeId =
        row.continuity_epoch === current[0]?.continuity_epoch
          ? (current[0].native_thread_id ?? request.nativeThreadId)
          : request.nativeThreadId;
      const session: FeatureContextNativeSession = {
        id: row.native_session_id,
        continuityEpoch: row.continuity_epoch,
        ...(knownNativeId === undefined ? {} : { nativeThreadId: knownNativeId }),
        retention: "unknown",
      };
      for (const entry of decodePlan(row.plan_json)) {
        if (owner !== undefined && entry.pluginId !== owner) continue;
        const erased = yield* sql`SELECT 1 FROM plugin_context_sources
          WHERE delivery_id = ${deliveryId} AND plugin_id = ${entry.pluginId}
          AND contributor_id = ${entry.contributorId} AND erased = 1 LIMIT 1`;
        const observation: Omit<FeatureContextDeliveryObservation, "sequence"> = {
          kind,
          nativeSession: session,
          contentErased: erased.length > 0,
          ...(boundary === undefined ? {} : { nativeBoundary: boundary }),
          receipt: {
            deliveryId,
            planDigest: row.plan_digest,
            phase: request.phase,
            runId: request.runId,
            attemptId: request.attemptId,
            messageId: request.messageId,
            providerThreadId: request.providerThreadId,
            ...(knownNativeId === undefined ? {} : { nativeThreadId: knownNativeId }),
            status: row.status === "pending" ? "uncertain" : row.status,
            releaseId: entry.releaseId,
            contributorId: entry.contributorId,
            contributorVersion: entry.contributorVersion,
            sources: entry.items.map(({ text: _text, ...source }) => source),
          },
        };
        yield* sql`INSERT INTO plugin_context_history(environment_id, project_id, thread_id, plugin_id,
          contributor_id, delivery_id, native_session_id, continuity_epoch, observation_json)
          VALUES (${request.scope.environmentId}, ${request.scope.projectId}, ${request.scope.threadId},
            ${entry.pluginId}, ${entry.contributorId}, ${deliveryId}, ${session.id},
            ${session.continuityEpoch}, ${canonicalJson(observation)})`;
      }
    });

    const query = Effect.fn("ContextDeliveryStore.query")(
      function* (
        scope: PluginOperationScope,
        pluginId: string,
        input: FeatureContextDeliveryQuery,
      ) {
        const query = yield* decodeQuery(input).pipe(
          Effect.tapError((error) =>
            Effect.logDebug("Invalid context delivery query", {
              errorType: error instanceof Error ? error.name : typeof error,
            }),
          ),
          Effect.mapError(() => new ContextDeliveryError({ reason: "invalid-query" })),
        );
        const [state] = yield* sql<{ epoch: number; watermark: number }>`SELECT epoch,
          (SELECT COALESCE(MAX(sequence), 0) FROM plugin_context_history) AS watermark
          FROM plugin_context_history_epoch WHERE id = 1`;
        const binding = stableId(
          "context-history",
          scope.environmentId,
          scope.projectId,
          scope.threadId,
          pluginId,
          canonicalJson(query.source ?? null),
          canonicalJson(query.nativeSession ?? null),
          ...(query.messageId === undefined ? [] : [query.messageId]),
        );
        let watermark = state!.watermark;
        let before = watermark + 1;
        if (query.cursor !== undefined) {
          const decoded = yield* Effect.result(decodeCursor(query.cursor));
          if (Result.isFailure(decoded) || decoded.success.binding !== binding)
            return yield* new ContextDeliveryError({ reason: "invalid-query" });
          if (
            decoded.success.epoch !== state!.epoch ||
            decoded.success.watermark > watermark ||
            (yield* erasedSince(scope, pluginId, decoded.success.watermark))
          )
            return { items: [], watermark, nextCursor: null, coverage: "expired" as const };
          watermark = decoded.success.watermark;
          before = decoded.success.position;
        }
        const limit = query.limit ?? 100;
        const knownSession =
          query.nativeSession === undefined
            ? true
            : (yield* sql`SELECT 1
          FROM plugin_context_native_sessions WHERE session_id = ${query.nativeSession.id}
            AND environment_id = ${scope.environmentId} AND project_id = ${scope.projectId}
            AND thread_id = ${scope.threadId}
            ${query.nativeSession.continuityEpoch === undefined ? sql`` : sql`AND continuity_epoch >= ${query.nativeSession.continuityEpoch}`}`)
                .length > 0;
        const rows =
          yield* sql<HistoryRow>`SELECT h.sequence, h.observation_json FROM plugin_context_history h
          WHERE h.environment_id = ${scope.environmentId} AND h.project_id = ${scope.projectId}
            AND h.thread_id = ${scope.threadId} AND h.plugin_id = ${pluginId}
            AND h.sequence < ${before} AND h.sequence <= ${watermark}
            ${query.messageId === undefined ? sql`` : sql`AND json_extract(h.observation_json, '$.receipt.messageId') = ${query.messageId}`}
            AND h.sequence = (SELECT MAX(latest.sequence) FROM plugin_context_history latest
              WHERE latest.delivery_id = h.delivery_id AND latest.plugin_id = h.plugin_id
                AND latest.contributor_id = h.contributor_id AND latest.sequence <= ${watermark})
            ${
              query.nativeSession === undefined
                ? sql``
                : sql`AND h.native_session_id = ${query.nativeSession.id}
              ${query.nativeSession.continuityEpoch === undefined ? sql`` : sql`AND h.continuity_epoch = ${query.nativeSession.continuityEpoch}`}`
            }
            ${
              query.source === undefined
                ? sql``
                : sql`AND EXISTS (SELECT 1 FROM plugin_context_sources s
              WHERE s.delivery_id = h.delivery_id AND s.plugin_id = h.plugin_id AND s.contributor_id = h.contributor_id
                AND s.source_id = ${query.source.sourceId}
                ${query.source.sourceRevision === undefined ? sql`` : sql`AND s.source_revision = ${query.source.sourceRevision}`})`
            }
          ORDER BY h.sequence DESC LIMIT ${limit + 1}`;
        const items = rows.slice(0, limit).map(historyItem);
        // All retained delivery attempts are indexed. Pending sends still mean unknown delivery.
        return {
          items,
          watermark,
          nextCursor:
            rows.length > limit
              ? encodeCursor({
                  format: 1,
                  binding,
                  epoch: state!.epoch,
                  watermark,
                  position: items.at(-1)!.sequence,
                })
              : null,
          coverage:
            !knownSession || items.some((item) => item.receipt.status === "uncertain")
              ? ("unknown" as const)
              : ("complete" as const),
        } satisfies FeatureContextDeliveryPage;
      },
      (effect) => sql.withTransaction(effect),
      Effect.mapError(storageError),
    );

    const observations = Effect.fn("ContextDeliveryStore.observations")(
      function* (
        scope: PluginOperationScope,
        pluginId: string,
        input: FeatureContextObservationQuery,
      ) {
        const query = yield* decodeObservationQuery(input).pipe(
          Effect.tapError((error) =>
            Effect.logDebug("Invalid observation query", {
              errorType: error instanceof Error ? error.name : typeof error,
            }),
          ),
          Effect.mapError(() => new ContextDeliveryError({ reason: "invalid-query" })),
        );
        const [state] = yield* sql<{ epoch: number; watermark: number }>`SELECT epoch,
          (SELECT COALESCE(MAX(sequence), 0) FROM plugin_context_history) AS watermark
          FROM plugin_context_history_epoch WHERE id = 1`;
        const binding = stableId(
          "context-observations",
          scope.environmentId,
          scope.projectId,
          scope.threadId,
          pluginId,
        );
        let after = 0;
        let resync: "invalid-cursor" | "expired" | undefined;
        if (query.cursor !== undefined) {
          const decoded = yield* Effect.result(decodeCursor(query.cursor));
          if (Result.isFailure(decoded) || decoded.success.binding !== binding)
            resync = "invalid-cursor";
          else if (
            decoded.success.epoch !== state!.epoch ||
            decoded.success.watermark > state!.watermark ||
            (yield* erasedSince(scope, pluginId, decoded.success.watermark))
          )
            resync = "expired";
          else after = decoded.success.position;
        }
        const limit = query.limit ?? 100;
        const rows =
          resync === undefined
            ? yield* sql<HistoryRow>`SELECT sequence, observation_json FROM plugin_context_history
          WHERE environment_id = ${scope.environmentId} AND project_id = ${scope.projectId}
            AND thread_id = ${scope.threadId} AND plugin_id = ${pluginId} AND sequence > ${after}
          ORDER BY sequence LIMIT ${limit + 1}`
            : [];
        const items = rows.slice(0, limit).map(historyItem);
        const hasMore = rows.length > limit;
        return {
          items,
          cursor: encodeCursor({
            format: 1,
            binding,
            epoch: state!.epoch,
            watermark: state!.watermark,
            position: hasMore ? items.at(-1)!.sequence : state!.watermark,
          }),
          watermark: state!.watermark,
          hasMore,
          ...(resync === undefined ? {} : { resync }),
        } satisfies FeatureContextObservationPage;
      },
      (effect) => sql.withTransaction(effect),
      Effect.mapError(storageError),
    );

    const eraseSource = Effect.fn("ContextDeliveryStore.eraseSource")(
      function* (scope: PluginOperationScope, pluginId: string, sourceId: string) {
        yield* sql`INSERT OR IGNORE INTO plugin_context_source_tombstones
          (environment_id, project_id, thread_id, plugin_id, source_id)
          VALUES (${scope.environmentId}, ${scope.projectId}, ${scope.threadId}, ${pluginId}, ${sourceId})`;
        // Only copies still holding content are rewritten, so a repeat erasure changes nothing.
        const rows = yield* sql<DeliveryRow>`SELECT d.* FROM plugin_context_deliveries d
          WHERE d.environment_id = ${scope.environmentId} AND d.project_id = ${scope.projectId}
            AND d.thread_id = ${scope.threadId} AND EXISTS (SELECT 1 FROM plugin_context_sources s
              WHERE s.delivery_id = d.delivery_id AND s.plugin_id = ${pluginId} AND s.source_id = ${sourceId}
                AND s.erased = 0)`;
        if (rows.length === 0) return;
        for (const row of rows) {
          const plan = decodePlan(row.plan_json).map((entry) =>
            entry.pluginId !== pluginId
              ? entry
              : {
                  ...entry,
                  items: entry.items.map((item) =>
                    item.sourceId !== sourceId ? item : { ...item, text: "" },
                  ),
                },
          );
          yield* sql`UPDATE plugin_context_deliveries SET plan_json = ${canonicalJson(plan)} WHERE delivery_id = ${row.delivery_id}`;
          yield* sql`UPDATE plugin_context_sources SET erased = 1 WHERE delivery_id = ${row.delivery_id}
            AND plugin_id = ${pluginId} AND source_id = ${sourceId}`;
          yield* appendHistory(row.delivery_id, "erasure", undefined, pluginId);
        }
      },
      (effect) => sql.withTransaction(effect),
      Effect.mapError(storageError),
    );

    const eraseProjectSource = Effect.fn("ContextDeliveryStore.eraseProjectSource")(
      function* (scope: PluginReadScope, pluginId: string, sourceId: string) {
        const { environmentId, projectId } = scope;
        const threads = yield* sql<{ thread_id: string }>`
          SELECT thread_id FROM orchestration_v2_projection_threads WHERE project_id = ${scope.projectId}
          UNION SELECT thread_id FROM plugin_context_deliveries
            WHERE environment_id = ${environmentId} AND project_id = ${projectId}
          ${scope.type === "project" ? sql`` : sql`UNION SELECT ${scope.threadId}`}`;
        for (const { thread_id } of threads)
          yield* eraseSource(
            { environmentId, projectId, threadId: ThreadId.make(thread_id) },
            pluginId,
            sourceId,
          );
      },
      (effect) => sql.withTransaction(effect),
      Effect.mapError(storageError),
    );

    const recordHostEvents = Effect.fn("ContextDeliveryStore.recordHostEvents")(
      function* (events: ReadonlyArray<OrchestrationV2StoredEvent>) {
        for (const { event, sequence } of events) {
          if (event.type === "thread.deleted") {
            yield* sql`INSERT OR IGNORE INTO plugin_context_erased_threads VALUES (${event.threadId})`;
            const rows =
              yield* sql<DeliveryRow>`SELECT * FROM plugin_context_deliveries WHERE thread_id = ${event.threadId}`;
            // One call erases a source from every delivery in its scope, and turns repeat sources.
            const erased = new Set<string>();
            for (const row of rows) {
              const request = decodeRequest(row.request_json);
              for (const entry of decodePlan(row.plan_json)) {
                for (const item of entry.items) {
                  const key = canonicalJson([request.scope, entry.pluginId, item.sourceId]);
                  if (erased.has(key)) continue;
                  erased.add(key);
                  yield* eraseSource(request.scope, entry.pluginId, item.sourceId);
                }
              }
              yield* sql`UPDATE plugin_context_deliveries SET request_json = ${canonicalJson({ ...request, text: "" })}
                WHERE delivery_id = ${row.delivery_id}`;
            }
            continue;
          }
          const provider = event.type === "provider-thread.updated" ? event.payload : undefined;
          const compaction =
            event.type === "turn-item.updated" &&
            event.payload.type === "compaction" &&
            (event.payload.status === "running" || event.payload.status === "completed")
              ? event.payload
              : undefined;
          const rolledBack =
            event.type === "run.updated" && event.payload.status === "rolled_back"
              ? event.payload
              : undefined;
          const providerThreadId = provider?.id ?? compaction?.providerThreadId;
          const threadId = provider?.appThreadId ?? compaction?.threadId ?? rolledBack?.threadId;
          // A rewind can keep the native thread and session. Only a run whose delivery carried
          // items in the current epoch starts another, so repeats and multi-turn rewinds advance
          // it once. Contributors that returned nothing still leave a delivery, without sources.
          const affected =
            rolledBack !== undefined
              ? sql`EXISTS (SELECT 1 FROM plugin_context_deliveries d
                  WHERE d.environment_id = s.environment_id AND d.project_id = s.project_id
                    AND d.thread_id = s.thread_id AND d.native_session_id = s.session_id
                    AND d.continuity_epoch = s.continuity_epoch
                    AND json_extract(d.request_json, '$.runId') = ${rolledBack.id}
                    AND EXISTS (SELECT 1 FROM plugin_context_sources c
                      WHERE c.delivery_id = d.delivery_id))`
              : providerThreadId == null
                ? undefined
                : sql`s.provider_thread_id = ${providerThreadId}`;
          if (threadId == null || affected === undefined) continue;
          const sessions = yield* sql<NativeSessionRow>`
            SELECT s.* FROM plugin_context_native_sessions s
            JOIN orchestration_v2_projection_threads t ON t.thread_id = s.thread_id AND t.project_id = s.project_id
            JOIN projection_projects p ON p.project_id = t.project_id
            WHERE s.thread_id = ${threadId} AND ${affected}
              AND t.deleted_at IS NULL AND p.deleted_at IS NULL AND s.core_sequence < ${sequence}
              AND NOT EXISTS (SELECT 1 FROM plugin_context_erased_threads WHERE thread_id = s.thread_id)`;
          for (const previous of sessions) {
            let reason:
              | "identified"
              | "replaced"
              | "compacted"
              | "closed"
              | "rolled-back"
              | undefined;
            if (rolledBack !== undefined) reason = "rolled-back";
            else if (compaction !== undefined) {
              if (previous.status === "closed") continue;
              // A delayed completion belongs to the original native session. A replayed start
              // must not transfer it to a replacement or to a new project after a move.
              const start = stableId(
                "compaction-start",
                previous.environment_id,
                threadId,
                previous.provider_thread_id,
                compaction.id,
              );
              const owner = stableId(start, previous.session_id, String(previous.continuity_epoch));
              if (compaction.status === "running") {
                const first = yield* sql`INSERT OR IGNORE INTO plugin_context_native_boundaries
                  VALUES (${start}) RETURNING boundary_id`;
                if (first.length)
                  yield* sql`INSERT INTO plugin_context_native_boundaries VALUES (${owner})`;
                continue;
              }
              // Some providers report only a completion. Preserve those and deduplicate as before.
              const foreignStart = yield* sql`SELECT 1 FROM plugin_context_native_boundaries
                WHERE boundary_id = ${start} AND NOT EXISTS (SELECT 1 FROM plugin_context_native_boundaries
                  WHERE boundary_id = ${owner})`;
              if (foreignStart.length) continue;
              const inserted =
                yield* sql`INSERT OR IGNORE INTO plugin_context_native_boundaries VALUES (${stableId(previous.session_id, compaction.id)}) RETURNING boundary_id`;
              if (inserted.length === 0) continue;
              reason = "compacted";
            } else if (provider !== undefined) {
              if (provider.status === "closed" && previous.status !== "closed") reason = "closed";
              else if (
                (previous.native_thread_id !== null &&
                  previous.native_thread_id !== provider.nativeThreadRef?.nativeId) ||
                (previous.provider_session_id !== null &&
                  previous.provider_session_id !== provider.providerSessionId)
              )
                reason = "replaced";
              else if (previous.native_thread_id === null && provider.nativeThreadRef !== null)
                reason = "identified";
            }
            const updated = yield* sql<NativeSessionRow>`UPDATE plugin_context_native_sessions SET
            continuity_epoch = continuity_epoch + ${reason === undefined || reason === "identified" ? 0 : 1},
            native_thread_id = ${provider === undefined ? previous.native_thread_id : (provider.nativeThreadRef?.nativeId ?? null)},
            provider_session_id = ${provider === undefined ? previous.provider_session_id : provider.providerSessionId},
            status = ${provider?.status ?? previous.status}, core_sequence = ${sequence}
            WHERE session_id = ${previous.session_id} RETURNING *`;
            if (reason === undefined) continue;
            if (reason === "identified" && updated[0]!.native_thread_id !== null)
              yield* sql`UPDATE plugin_context_deliveries SET request_json = json_set(request_json,
              '$.nativeThreadId', ${updated[0]!.native_thread_id}) WHERE native_session_id = ${previous.session_id}
              AND continuity_epoch = ${previous.continuity_epoch} AND json_extract(request_json, '$.nativeThreadId') IS NULL`;
            const owners = yield* sql<{
              plugin_id: string;
              delivery_id: string;
            }>`SELECT plugin_id, delivery_id
            FROM plugin_context_history WHERE sequence IN (SELECT MAX(sequence) FROM plugin_context_history
              WHERE native_session_id = ${previous.session_id} GROUP BY plugin_id)`;
            for (const owner of owners)
              yield* appendHistory(
                owner.delivery_id,
                "native-boundary",
                {
                  session: nativeSession(updated[0]!),
                  reason,
                },
                owner.plugin_id,
              );
          }
        }
      },
      (effect) => sql.withTransaction(effect),
      Effect.mapError(storageError),
    );

    return ContextDeliveryStore.of({
      assertReplayable: Effect.fn("ContextDeliveryStore.checkReplay")(
        (request: FeatureContextRequest) => Effect.asVoid(assertReplayable(request)),
      ),
      readNativeSession: Effect.fn("ContextDeliveryStore.readNativeSession")(
        function* (request) {
          const { scope } = yield* attribute(request);
          return nativeSession(
            yield* ensureSession(scope, request.providerThreadId, request.nativeThreadId),
          );
        },
        (effect) => sql.withTransaction(effect),
        Effect.mapError(storageError),
      ),
      query,
      observations,
      handoffItems: Effect.fn("ContextDeliveryStore.handoffItems")(function* (
        projectId,
        threadIds,
        itemIds,
      ) {
        if (threadIds.size === 0 || itemIds.size === 0) return [];
        return yield* sql<FeatureContextHandoffItem>`
          SELECT item.turn_item_id AS "itemId", item.thread_id AS "threadId",
            item.run_id AS "runId", item.type AS kind,
            CASE WHEN item.type IN ('user_message', 'assistant_message')
              THEN json_extract(item.payload_json, '$.messageId') END AS "messageId"
          FROM orchestration_v2_projection_turn_items AS item
          JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = item.thread_id
          WHERE thread.project_id = ${projectId} AND thread.deleted_at IS NULL
            AND item.thread_id IN ${sql.in([...threadIds])}
            AND item.turn_item_id IN (SELECT value FROM json_each(${encodeItemIds([...itemIds])}))
          ORDER BY item.thread_id, item.ordinal, item.turn_item_id`;
      }, Effect.mapError(storageError)),
      eraseSource,
      eraseProjectSource,
      recordHostEvents,
      hasPrior: Effect.fn("ContextDeliveryStore.hasPrior")(function* (input) {
        const request = yield* attribute(input);
        const rows =
          yield* sql`SELECT 1 FROM plugin_context_deliveries WHERE request_key = ${keyOfRequest(request)} LIMIT 1`;
        return rows.length > 0;
      }, Effect.mapError(storageError)),
      transitionHistoryAvailable: Effect.fn("ContextDeliveryStore.transitionHistoryAvailable")(
        function* (request, pluginId, coverage) {
          const { threadId, projectId, environmentId } = request.scope;
          // Each ordinal needs its persisted prompt and timeline item. Imported or orphaned
          // rows and contributor erasures cannot be certified by a contiguous run list.
          const [row] = yield* sql<{ available: number }>`
            SELECT (
              (SELECT COUNT(*) FROM orchestration_v2_projection_runs r
               JOIN orchestration_v2_projection_messages m
                 ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
                   AND m.thread_id = r.thread_id AND m.run_id = r.run_id
                   AND m.role = 'user' AND m.streaming = 0
               WHERE r.thread_id = ${threadId} AND r.status = 'completed'
                 AND r.ordinal BETWEEN ${coverage.fromRunOrdinal} AND ${coverage.throughRunOrdinal}
                 AND EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items i
                   WHERE i.thread_id = r.thread_id AND i.run_id = r.run_id AND i.type = 'user_message'
                     AND json_extract(i.payload_json, '$.messageId') = m.message_id)
              ) = ${coverage.throughRunOrdinal - coverage.fromRunOrdinal + 1}
              AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_turn_items i
                LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = i.run_id AND r.thread_id = i.thread_id
                WHERE i.thread_id = ${threadId} AND (r.run_id IS NULL OR (
                  r.ordinal BETWEEN ${coverage.fromRunOrdinal} AND ${coverage.throughRunOrdinal}
                  AND (i.status IN ('pending', 'running', 'waiting') OR
                    (i.type IN ('user_message', 'assistant_message') AND NOT EXISTS (
                      SELECT 1 FROM orchestration_v2_projection_messages m
                      WHERE m.message_id = json_extract(i.payload_json, '$.messageId')
                        AND m.thread_id = i.thread_id AND m.run_id = i.run_id AND m.streaming = 0
                    )))
                )))
              AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_messages m
                LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = m.run_id AND r.thread_id = m.thread_id
                WHERE m.thread_id = ${threadId} AND (r.run_id IS NULL OR (
                  r.ordinal BETWEEN ${coverage.fromRunOrdinal} AND ${coverage.throughRunOrdinal}
                  AND (m.streaming = 1 OR NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_turn_items i
                    WHERE i.thread_id = m.thread_id AND i.run_id = m.run_id AND i.type = m.role || '_message'
                      AND json_extract(i.payload_json, '$.messageId') = m.message_id
                  ))
                )))
              AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests
                WHERE thread_id = ${threadId} AND status = 'pending')
              AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_subagents
                WHERE thread_id = ${threadId} AND status IN ('pending', 'running', 'waiting'))
              AND NOT EXISTS (SELECT 1 FROM plugin_context_erased_threads WHERE thread_id = ${threadId})
              AND NOT EXISTS (SELECT 1 FROM plugin_context_source_tombstones
                WHERE environment_id = ${environmentId} AND project_id = ${projectId}
                  AND thread_id = ${threadId} AND plugin_id = ${pluginId})
            ) AS available`;
          return row?.available === 1;
        },
        Effect.mapError(storageError),
      ),
      checkSources: Effect.fn("ContextDeliveryStore.checkSources")(
        function* (sources, isCurrent = Effect.succeed(true), deliveryId) {
          // Only host-owned database reads enter this transaction; never plugin code or provider I/O.
          if (!(yield* isCurrent)) return yield* new ContextDeliveryError({ reason: "stale" });
          const erased: ContextSourceChange[] = [];
          const changed = new Map<string, ContextSourceRevision>();
          if (deliveryId !== undefined) {
            // Erasure can redact a reserved plan without changing any observed revision.
            // A pending delivery with no erased items still returns one row via the left join.
            const rows = yield* sql<{ plugin_id: string | null; contributor_id: string | null }>`
              SELECT DISTINCT s.plugin_id, s.contributor_id
              FROM plugin_context_deliveries d
              JOIN orchestration_v2_projection_threads t ON t.thread_id = d.thread_id AND t.project_id = d.project_id
                AND t.archived_at IS NULL AND t.deleted_at IS NULL
              JOIN projection_projects p ON p.project_id = t.project_id
                AND p.archived_at IS NULL AND p.deleted_at IS NULL
              JOIN orchestration_v2_projection_runs r ON r.thread_id = t.thread_id
                AND r.run_id = json_extract(d.request_json, '$.runId')
              JOIN orchestration_v2_projection_run_attempts a ON a.thread_id = r.thread_id AND a.run_id = r.run_id
                AND a.attempt_id = json_extract(d.request_json, '$.attemptId')
                AND a.attempt_id = json_extract(r.payload_json, '$.activeAttemptId')
                AND r.status IN ('running', 'waiting') AND a.status = 'running'
              JOIN plugin_context_native_sessions n ON n.session_id = d.native_session_id
                AND n.continuity_epoch = d.continuity_epoch AND n.status <> 'closed'
                AND n.thread_id = d.thread_id AND n.project_id = d.project_id AND n.environment_id = d.environment_id
                AND n.provider_thread_id = json_extract(d.request_json, '$.providerThreadId')
              LEFT JOIN plugin_context_sources s ON s.delivery_id = d.delivery_id AND s.erased = 1
              WHERE d.delivery_id = ${deliveryId} AND d.status = 'pending'
                AND NOT EXISTS (SELECT 1 FROM plugin_context_erased_threads WHERE thread_id = d.thread_id)
                AND NOT EXISTS (
                  SELECT 1 FROM json_each(d.plan_json) entry, json_each(entry.value, '$.items') item
                  WHERE NOT EXISTS (
                    SELECT 1 FROM plugin_context_sources citation
                    WHERE citation.delivery_id = d.delivery_id
                      AND citation.plugin_id = json_extract(entry.value, '$.pluginId')
                      AND citation.contributor_id = json_extract(entry.value, '$.contributorId')
                      AND citation.local_id = json_extract(item.value, '$.localId')
                      AND citation.source_id = json_extract(item.value, '$.sourceId')
                      AND citation.source_revision = json_extract(item.value, '$.sourceRevision')
                  )
                )
              ORDER BY s.plugin_id, s.contributor_id
            `;
            if (rows.length === 0) return yield* new ContextDeliveryError({ reason: "stale" });
            for (const row of rows) {
              if (row.plugin_id !== null && row.contributor_id !== null)
                erased.push({ pluginId: row.plugin_id, erasedContributorId: row.contributor_id });
            }
          }
          for (const source of sources) {
            const key = contextSourceKey(source);
            if (changed.has(key)) continue;
            if ("scope" in source) {
              const kind = evidenceKind(source);
              const [row] = yield* sql<{
                revision: number;
                progress: number;
                workspace_root: string;
                payload_json: string;
              }>`
                SELECT ${evidenceRevisionSql(
                  sql,
                  source.scope,
                  kind,
                  "startsRunId" in source && source.startsRunId !== undefined
                    ? {
                        runId: source.startsRunId,
                        after: evidenceRevisionSequence(source.revision),
                      }
                    : undefined,
                  kind === "execution",
                )} AS revision, ${ProgressChanges.latest(sql, source.scope.threadId)} AS progress
                  ${kind === "linked-pr" ? sql`, project.workspace_root, thread.payload_json` : sql``}
                FROM projection_projects AS project
                JOIN orchestration_v2_projection_threads AS thread ON thread.project_id = project.project_id
                WHERE project.project_id = ${source.scope.projectId} AND thread.thread_id = ${source.scope.threadId}
                  AND project.deleted_at IS NULL AND thread.deleted_at IS NULL
                  AND project.archived_at IS NULL
                  ${"projectThread" in source ? sql`` : sql`AND thread.archived_at IS NULL`}
              `;
              const observed = evidenceRevisionSequence(source.revision);
              // Versions 1 and 2 see progress in the revision, but an agent that works on must not
              // drop their context. Anything else that changed since has a later position.
              const progressedOnly =
                kind === "thread" &&
                row !== undefined &&
                row.revision < observed &&
                row.progress >= observed;
              if (
                !row ||
                (!progressedOnly && evidenceRevision(row.revision, kind) !== source.revision) ||
                ("linkKey" in source && !currentLink(source, row.workspace_root, row.payload_json))
              )
                changed.set(key, source);
              continue;
            }
            if ("nativeSession" in source) {
              const session = source.nativeSession;
              const rows = yield* sql`SELECT 1 FROM plugin_context_native_sessions n
                JOIN orchestration_v2_projection_threads t ON t.thread_id = n.thread_id AND t.project_id = n.project_id
                JOIN projection_projects p ON p.project_id = t.project_id
                WHERE n.session_id = ${session.id} AND n.continuity_epoch = ${session.continuityEpoch}
                  AND n.native_thread_id IS ${session.nativeThreadId ?? null} AND n.status <> 'closed'
                  AND t.archived_at IS NULL AND t.deleted_at IS NULL
                  AND p.archived_at IS NULL AND p.deleted_at IS NULL`;
              if (rows.length === 0) changed.set(key, source);
              continue;
            }
            if ("collectionId" in source) {
              const [row] = yield* sql<{
                revision: number | null;
              }>`SELECT collection.revision FROM projection_projects AS project
                LEFT JOIN plugin_project_collections AS collection ON collection.project_id = project.project_id
                  AND collection.plugin_id = ${source.pluginId} AND collection.collection_id = ${source.collectionId}
                WHERE project.project_id = ${source.projectId} AND project.deleted_at IS NULL AND project.archived_at IS NULL`;
              if (row === undefined || (row.revision ?? 0) !== source.revision)
                changed.set(key, source);
              continue;
            }
            const rows = yield* sql<{ revision: number; state_version: number }>`
            SELECT revision, state_version FROM plugin_domain_aggregates
            WHERE plugin_id = ${source.pluginId} AND domain_id = ${source.domainId} AND thread_id = ${source.threadId}`;
            const row = rows[0];
            const relations = yield* sql<{ local_id: string; target_thread_id: string }>`
            SELECT local_id, target_thread_id FROM plugin_domain_relations
            WHERE plugin_id = ${source.pluginId} AND domain_id = ${source.domainId} AND thread_id = ${source.threadId}
              AND status = 'active' ORDER BY local_id`;
            if (
              (row?.revision ?? 0) !== source.revision ||
              (row !== undefined && row.state_version !== source.stateVersion) ||
              canonicalJson(
                relations.map((relation) => ({
                  localId: relation.local_id,
                  targetThreadId: relation.target_thread_id,
                })),
              ) !==
                canonicalJson(
                  [...source.relations].sort((a, b) =>
                    a.localId < b.localId ? -1 : a.localId > b.localId ? 1 : 0,
                  ),
                )
            )
              changed.set(key, source);
          }
          // The generation may be superseded while the reads ran; recheck before the caller sends.
          if (!(yield* isCurrent)) return yield* new ContextDeliveryError({ reason: "stale" });
          // Report each stale source once, in key order, so citation order never changes the result.
          const keys = [...changed.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
          return [...erased, ...keys.map((key) => changed.get(key)!)];
        },
        (effect) => sql.withTransaction(effect),
        Effect.mapError(storageError),
      ),
      begin: Effect.fn("ContextDeliveryStore.begin")(
        function* (input, plan) {
          const request = yield* assertReplayable(input);
          const requestKey = keyOfRequest(request);
          const erased =
            yield* sql`SELECT 1 FROM plugin_context_erased_threads WHERE thread_id = ${request.scope.threadId}`;
          if (erased.length > 0) return yield* new ContextDeliveryError({ reason: "stale" });
          for (const entry of plan) {
            for (const item of entry.items) {
              const erasedSource = yield* sql`SELECT 1 FROM plugin_context_source_tombstones
                WHERE environment_id = ${request.scope.environmentId} AND project_id = ${request.scope.projectId}
                  AND thread_id = ${request.scope.threadId} AND plugin_id = ${entry.pluginId} AND source_id = ${item.sourceId}`;
              if (erasedSource.length > 0)
                return yield* new ContextDeliveryError({
                  reason: "stale",
                  erased: { pluginId: entry.pluginId, erasedContributorId: entry.contributorId },
                });
            }
          }
          const native = yield* ensureSession(
            request.scope,
            request.providerThreadId,
            request.nativeThreadId,
          );
          if (
            request.nativeThreadId !== undefined &&
            native.native_thread_id !== null &&
            request.nativeThreadId !== native.native_thread_id
          )
            return yield* new ContextDeliveryError({ reason: "stale" });
          const deliveryId = yield* random.uuidV4();
          const now = DateTime.formatIso(yield* DateTime.now);
          const planJson = canonicalJson(plan);
          // Retain the selected immutable source revisions, not a second mutable plugin state store.
          yield* sql`INSERT INTO plugin_context_deliveries
          (delivery_id, request_key, environment_id, project_id, thread_id, request_json, plan_json, plan_digest, status, created_at, updated_at, native_session_id, continuity_epoch)
          VALUES (${deliveryId}, ${requestKey}, ${request.scope.environmentId}, ${request.scope.projectId},
            ${request.scope.threadId}, ${canonicalJson(request)}, ${planJson}, ${stableId(planJson)}, 'pending', ${now}, ${now},
            ${native.session_id}, ${native.continuity_epoch})`;
          for (const entry of plan) {
            for (const item of entry.items)
              yield* sql`INSERT INTO plugin_context_sources(delivery_id, plugin_id, contributor_id, local_id, source_id, source_revision)
                VALUES (${deliveryId}, ${entry.pluginId}, ${entry.contributorId}, ${item.localId}, ${item.sourceId}, ${item.sourceRevision})`;
          }
          yield* appendHistory(deliveryId);
          return deliveryId;
        },
        (effect) => sql.withTransaction(effect),
        Effect.mapError(storageError),
      ),
      settle: Effect.fn("ContextDeliveryStore.settle")(
        function* (deliveryId, status) {
          const now = DateTime.formatIso(yield* DateTime.now);
          // A dropped terminal may race the start call returning. Acceptance never overwrites it.
          const changed =
            yield* sql`UPDATE plugin_context_deliveries SET status = ${status}, updated_at = ${now}
          WHERE delivery_id = ${deliveryId}
            AND (status = 'pending' OR (${status} = 'dropped' AND status IN ('accepted', 'uncertain'))) RETURNING delivery_id`;
          if (changed.length > 0) return yield* appendHistory(deliveryId);
          const [current] = yield* sql<{ status: DeliveryStatus }>`SELECT status
            FROM plugin_context_deliveries WHERE delivery_id = ${deliveryId}`;
          if (current === undefined) return yield* new ContextDeliveryError({ reason: "stale" });
          // A repeated outcome, or any late outcome for a dropped send, changes nothing.
          if (current.status === status || current.status === "dropped") return;
          // A settled outcome is never replaced by a contradicting one.
          return yield* new ContextDeliveryError({
            reason: current.status === "accepted" ? "already-delivered" : "uncertain",
          });
        },
        (effect) => sql.withTransaction(effect),
        Effect.mapError(storageError),
      ),
      read: Effect.fn("ContextDeliveryStore.read")(function* (scope) {
        const rows = yield* sql<{
          delivery_id: string;
          request_json: string;
          plan_json: string;
          plan_digest: string;
          status: DeliveryStatus;
        }>`
          SELECT delivery_id, request_json, plan_json, plan_digest, status FROM plugin_context_deliveries
          WHERE environment_id = ${scope.environmentId} AND project_id = ${scope.projectId} AND thread_id = ${scope.threadId}
          ORDER BY created_at DESC, delivery_id DESC LIMIT 100`;
        return yield* Effect.try({
          try: () =>
            rows.map((row) => ({
              deliveryId: row.delivery_id,
              request: decodeRequest(row.request_json),
              plan: decodePlan(row.plan_json),
              planDigest: row.plan_digest,
              // Pending after a process loss is uncertainty, never evidence of provider acceptance.
              status: row.status === "pending" ? ("uncertain" as const) : row.status,
            })),
          catch: storageError,
        });
      }, Effect.mapError(storageError)),
    });
  }),
);
