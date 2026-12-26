/**
 * Deterministic valid v2 thread events and projection rows for evidence/migration tests.
 * Payloads encode through `OrchestrationV2DomainEventJson` so rows decode via the real store.
 * Only core-head columns: never `evidence_owner_thread_id` or `metadata_sequence` (fed. 150/151).
 */
import {
  CheckpointScopeId,
  EventId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestrationV2DomainEventJson,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

const FIXTURE_DRIVER = "codex";
const FIXTURE_INSTANCE = "codex";
const FIXTURE_MODEL = "gpt-5.4";

const CREATED_AT = "2026-12-01T00:00:00.000Z";
const METADATA_AT = "2026-12-01T00:01:00.000Z";
const PROVIDER_AT = "2026-12-01T00:02:00.000Z";
const NODE_AT = "2026-12-01T00:03:00.000Z";

const encodeDomainEvent = Schema.encodeEffect(OrchestrationV2DomainEventJson);
const stringifyJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** Common overrides for the full `OrchestrationV2AppThread` payload both thread events carry. */
export interface EvidenceThreadFields {
  readonly projectId?: string | undefined;
  readonly title?: string | undefined;
  readonly providerInstanceId?: string | undefined;
  readonly model?: { readonly instanceId?: string; readonly model: string } | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
  readonly branch?: string | null | undefined;
  readonly worktreePath?: string | null | undefined;
  readonly activeProviderThreadId?: string | null | undefined;
  readonly createdAt?: string | undefined;
  readonly updatedAt?: string | undefined;
  readonly archivedAt?: string | null | undefined;
  readonly deletedAt?: string | null | undefined;
}

/** Input for `threadCreated`; `projectId` is required by the real payload. */
export interface ThreadCreatedFixtureInput extends EvidenceThreadFields {
  readonly projectId: string;
  readonly eventId?: string | undefined;
  readonly occurredAt?: string | undefined;
}

/** Input for `threadMetadataUpdated`; the selection is required and may be null. */
export interface ThreadMetadataUpdatedFixtureInput extends EvidenceThreadFields {
  readonly activeProviderThreadId: string | null;
  readonly projectId?: string | undefined;
  readonly eventId?: string | undefined;
  readonly occurredAt?: string | undefined;
}

export type EvidenceProviderThreadStatus = OrchestrationV2ProviderThread["status"];

/**
 * Input for `providerThreadUpdated`. `status: "active"` is the selected/loaded shape.
 * `status: "not_loaded"` is the queued-provider shape migration 155 detects: the three
 * `firstRunOrdinal` / `nativeThreadRef` / `providerSessionId` markers are explicitly null.
 */
export interface ProviderThreadUpdatedFixtureInput {
  readonly providerThreadId: string;
  readonly appThreadId: string | null;
  readonly ownerNodeId: string | null;
  readonly status: EvidenceProviderThreadStatus;
  readonly driver?: string | undefined;
  readonly providerInstanceId?: string | undefined;
  readonly providerSessionId?: string | null | undefined;
  readonly firstRunOrdinal?: number | null | undefined;
  readonly lastRunOrdinal?: number | null | undefined;
  readonly nativeThreadId?: string | null | undefined;
  readonly eventId?: string | undefined;
  readonly occurredAt?: string | undefined;
  readonly createdAt?: string | undefined;
  readonly updatedAt?: string | undefined;
}

export interface NodeUpdatedFixtureInput {
  readonly nodeId: string;
  readonly threadId?: string | undefined;
  readonly rootNodeId?: string | undefined;
  readonly parentNodeId?: string | null | undefined;
  readonly runId?: string | null | undefined;
  readonly kind?: OrchestrationV2ExecutionNode["kind"] | undefined;
  readonly status?: OrchestrationV2ExecutionNode["status"] | undefined;
  readonly countsForRun?: boolean | undefined;
  readonly providerThreadId?: string | null | undefined;
  readonly providerTurnId?: string | null | undefined;
  readonly runtimeRequestId?: string | null | undefined;
  readonly checkpointScopeId?: string | null | undefined;
  readonly startedAt?: string | null | undefined;
  readonly completedAt?: string | null | undefined;
  readonly eventId?: string | undefined;
  readonly occurredAt?: string | undefined;
}

/** Projection row inputs. `payload` overrides the encoded payload when a raw row is needed. */
export interface ThreadProjectionRowInput extends EvidenceThreadFields {
  readonly threadId: string;
  readonly projectId: string;
  readonly payload?: unknown;
}

export interface ProviderThreadProjectionRowInput {
  readonly providerThreadId: string;
  readonly threadId: string | null;
  readonly ownerNodeId: string | null;
  readonly provider?: string | undefined;
  readonly driver?: string | undefined;
  readonly providerInstanceId?: string | undefined;
  readonly providerSessionId?: string | null | undefined;
  readonly status: EvidenceProviderThreadStatus;
  readonly firstRunOrdinal?: number | null | undefined;
  readonly lastRunOrdinal?: number | null | undefined;
  readonly updatedAt?: string | undefined;
  readonly payload?: unknown;
}

export interface NodeProjectionRowInput {
  readonly nodeId: string;
  readonly threadId: string;
  readonly rootNodeId: string;
  readonly kind: OrchestrationV2ExecutionNode["kind"];
  readonly status: OrchestrationV2ExecutionNode["status"];
  readonly payload?: unknown;
}

const utc = (iso: string): DateTime.Utc => DateTime.makeUnsafe(iso);

const defaultModelSelection = (instanceId: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make(instanceId),
  model: FIXTURE_MODEL,
});

function buildThreadPayload(
  threadId: string,
  input: EvidenceThreadFields,
  defaults: {
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly activeProviderThreadId: string | null;
  },
): OrchestrationV2AppThread {
  const id = ThreadId.make(threadId);
  const instanceId = input.providerInstanceId ?? FIXTURE_INSTANCE;
  const createdAt = input.createdAt ?? defaults.createdAt;
  const updatedAt = input.updatedAt ?? defaults.updatedAt;
  const modelSelection: ModelSelection = input.model
    ? {
        instanceId: ProviderInstanceId.make(input.model.instanceId ?? instanceId),
        model: input.model.model,
      }
    : defaultModelSelection(instanceId);
  const activeProviderThreadId = input.activeProviderThreadId ?? defaults.activeProviderThreadId;
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId: ProjectId.make(input.projectId ?? `project:${threadId}`),
    title: input.title ?? `Fixture thread ${threadId}`,
    providerInstanceId: ProviderInstanceId.make(instanceId),
    modelSelection,
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: input.interactionMode ?? "default",
    branch: input.branch === undefined ? null : input.branch,
    worktreePath: input.worktreePath === undefined ? null : input.worktreePath,
    activeProviderThreadId:
      activeProviderThreadId === null ? null : ProviderThreadId.make(activeProviderThreadId),
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: id,
    },
    forkedFrom: null,
    createdAt: utc(createdAt),
    updatedAt: utc(updatedAt),
    archivedAt:
      input.archivedAt === undefined
        ? null
        : input.archivedAt === null
          ? null
          : utc(input.archivedAt),
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt:
      input.deletedAt === undefined ? null : input.deletedAt === null ? null : utc(input.deletedAt),
  };
}

function buildProviderThreadPayload(
  streamThreadId: string,
  input: ProviderThreadUpdatedFixtureInput,
): OrchestrationV2ProviderThread {
  const driver = input.driver ?? FIXTURE_DRIVER;
  const instanceId = input.providerInstanceId ?? FIXTURE_INSTANCE;
  const queued = input.status === "not_loaded";
  const createdAt = input.createdAt ?? PROVIDER_AT;
  const updatedAt = input.updatedAt ?? PROVIDER_AT;
  const providerThreadId = ProviderThreadId.make(input.providerThreadId);
  const providerSessionId =
    input.providerSessionId === undefined
      ? queued
        ? null
        : ProviderSessionId.make(`session:${input.providerThreadId}`)
      : input.providerSessionId === null
        ? null
        : ProviderSessionId.make(input.providerSessionId);
  const firstRunOrdinal =
    input.firstRunOrdinal === undefined ? (queued ? null : 1) : input.firstRunOrdinal;
  const lastRunOrdinal =
    input.lastRunOrdinal === undefined ? (queued ? null : 1) : input.lastRunOrdinal;
  const nativeThreadId =
    input.nativeThreadId === undefined
      ? queued
        ? null
        : `native-${input.providerThreadId}`
      : input.nativeThreadId;
  return {
    id: providerThreadId,
    driver: ProviderDriverKind.make(driver),
    providerInstanceId: ProviderInstanceId.make(instanceId),
    providerSessionId,
    appThreadId: input.appThreadId === null ? null : ThreadId.make(input.appThreadId),
    ownerNodeId: input.ownerNodeId === null ? null : NodeId.make(input.ownerNodeId),
    nativeThreadRef:
      nativeThreadId === null
        ? null
        : { driver: ProviderDriverKind.make(driver), nativeId: nativeThreadId, strength: "strong" },
    nativeConversationHeadRef: null,
    status: input.status,
    firstRunOrdinal,
    lastRunOrdinal,
    handoffIds: [],
    forkedFrom: null,
    createdAt: utc(createdAt),
    updatedAt: utc(updatedAt),
  };
}

function buildNodePayload(
  streamThreadId: string,
  input: NodeUpdatedFixtureInput,
): OrchestrationV2ExecutionNode {
  const threadId = input.threadId ?? streamThreadId;
  const nodeId = NodeId.make(input.nodeId);
  const startedAt = input.startedAt === undefined ? NODE_AT : input.startedAt;
  const completedAt = input.completedAt === undefined ? NODE_AT : input.completedAt;
  return {
    id: nodeId,
    threadId: ThreadId.make(threadId),
    runId: input.runId === undefined ? null : input.runId === null ? null : RunId.make(input.runId),
    parentNodeId:
      input.parentNodeId === undefined
        ? null
        : input.parentNodeId === null
          ? null
          : NodeId.make(input.parentNodeId),
    rootNodeId: NodeId.make(input.rootNodeId ?? input.nodeId),
    kind: input.kind ?? "assistant_message",
    status: input.status ?? "completed",
    countsForRun: input.countsForRun ?? false,
    providerThreadId:
      input.providerThreadId === undefined
        ? null
        : input.providerThreadId === null
          ? null
          : ProviderThreadId.make(input.providerThreadId),
    providerTurnId:
      input.providerTurnId === undefined
        ? null
        : input.providerTurnId === null
          ? null
          : ProviderTurnId.make(input.providerTurnId),
    nativeItemRef: null,
    runtimeRequestId:
      input.runtimeRequestId === undefined
        ? null
        : input.runtimeRequestId === null
          ? null
          : RuntimeRequestId.make(input.runtimeRequestId),
    checkpointScopeId:
      input.checkpointScopeId === undefined
        ? null
        : input.checkpointScopeId === null
          ? null
          : CheckpointScopeId.make(input.checkpointScopeId),
    startedAt: startedAt === null ? null : utc(startedAt),
    completedAt: completedAt === null ? null : utc(completedAt),
  };
}

interface InsertedSequence {
  readonly sequence: number;
}

const insertV2ThreadEvent = (input: {
  readonly eventId: string;
  readonly streamId: string;
  readonly eventType: OrchestrationV2DomainEvent["type"];
  readonly occurredAt: string;
  readonly payloadJson: string;
}): Effect.Effect<number, SqlError.SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<InsertedSequence>`
      INSERT INTO orchestration_events (
        event_id,
        aggregate_kind,
        stream_id,
        stream_version,
        event_type,
        occurred_at,
        command_id,
        causation_event_id,
        correlation_id,
        actor_kind,
        payload_json,
        metadata_json,
        application_event_version
      )
      VALUES (
        ${input.eventId},
        'thread',
        ${input.streamId},
        COALESCE(
          (
            SELECT MAX(stream_version) + 1
            FROM orchestration_events
            WHERE aggregate_kind = 'thread' AND stream_id = ${input.streamId}
          ),
          0
        ),
        ${input.eventType},
        ${input.occurredAt},
        NULL,
        NULL,
        NULL,
        'server',
        ${input.payloadJson},
        '{}',
        2
      )
      RETURNING sequence
    `;
    return row!.sequence;
  });

const encodeEventPayload = (
  event: OrchestrationV2DomainEvent,
): Effect.Effect<
  { readonly occurredAt: string; readonly payloadJson: string },
  Schema.SchemaError
> =>
  Effect.gen(function* () {
    const encoded = yield* encodeDomainEvent(event);
    return {
      occurredAt: encoded.occurredAt as string,
      payloadJson: stringifyJson(encoded.payload),
    };
  });

/** Insert a valid `thread.created` v2 event and return its assigned `sequence`. */
export const threadCreated = (
  threadId: string,
  input: ThreadCreatedFixtureInput,
): Effect.Effect<number, SqlError.SqlError | Schema.SchemaError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const payload = buildThreadPayload(threadId, input, {
      createdAt: input.createdAt ?? CREATED_AT,
      updatedAt: input.updatedAt ?? CREATED_AT,
      activeProviderThreadId: input.activeProviderThreadId ?? null,
    });
    const occurredAt = input.occurredAt ?? DateTime.formatIso(payload.createdAt);
    const event: OrchestrationV2DomainEvent = {
      id: EventId.make(input.eventId ?? `fixture:event:thread-created:${threadId}`),
      type: "thread.created",
      threadId: ThreadId.make(threadId),
      occurredAt: utc(occurredAt),
      payload,
    };
    const encoded = yield* encodeEventPayload(event);
    return yield* insertV2ThreadEvent({
      eventId: event.id,
      streamId: threadId,
      eventType: "thread.created",
      occurredAt: encoded.occurredAt,
      payloadJson: encoded.payloadJson,
    });
  });

/** Insert a valid `thread.metadata-updated` v2 event (full thread payload) and return `sequence`. */
export const threadMetadataUpdated = (
  threadId: string,
  input: ThreadMetadataUpdatedFixtureInput,
): Effect.Effect<number, SqlError.SqlError | Schema.SchemaError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const payload = buildThreadPayload(threadId, input, {
      createdAt: input.createdAt ?? CREATED_AT,
      updatedAt: input.updatedAt ?? METADATA_AT,
      activeProviderThreadId: input.activeProviderThreadId,
    });
    const occurredAt = input.occurredAt ?? DateTime.formatIso(payload.updatedAt);
    const event: OrchestrationV2DomainEvent = {
      id: EventId.make(input.eventId ?? `fixture:event:thread-metadata-updated:${threadId}`),
      type: "thread.metadata-updated",
      threadId: ThreadId.make(threadId),
      occurredAt: utc(occurredAt),
      payload,
    };
    const encoded = yield* encodeEventPayload(event);
    return yield* insertV2ThreadEvent({
      eventId: event.id,
      streamId: threadId,
      eventType: "thread.metadata-updated",
      occurredAt: encoded.occurredAt,
      payloadJson: encoded.payloadJson,
    });
  });

/**
 * Insert a valid `provider-thread.updated` v2 event on `streamThreadId` and return `sequence`.
 * The payload `$.id` is `input.providerThreadId`; `streamThreadId` is the event stream.
 */
export const providerThreadUpdated = (
  streamThreadId: string,
  input: ProviderThreadUpdatedFixtureInput,
): Effect.Effect<number, SqlError.SqlError | Schema.SchemaError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const payload = buildProviderThreadPayload(streamThreadId, input);
    const occurredAt = input.occurredAt ?? DateTime.formatIso(payload.updatedAt);
    const event: OrchestrationV2DomainEvent = {
      id: EventId.make(
        input.eventId ?? `fixture:event:provider-thread-updated:${input.providerThreadId}`,
      ),
      type: "provider-thread.updated",
      threadId: ThreadId.make(streamThreadId),
      driver: payload.driver,
      providerInstanceId: payload.providerInstanceId,
      occurredAt: utc(occurredAt),
      payload,
    };
    const encoded = yield* encodeEventPayload(event);
    return yield* insertV2ThreadEvent({
      eventId: event.id,
      streamId: streamThreadId,
      eventType: "provider-thread.updated",
      occurredAt: encoded.occurredAt,
      payloadJson: encoded.payloadJson,
    });
  });

/** Insert a valid `node.updated` v2 event on `streamThreadId` and return `sequence`. */
export const nodeUpdated = (
  streamThreadId: string,
  input: NodeUpdatedFixtureInput,
): Effect.Effect<number, SqlError.SqlError | Schema.SchemaError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const payload = buildNodePayload(streamThreadId, input);
    const occurredAt = input.occurredAt ?? DateTime.formatIso(payload.startedAt ?? utc(NODE_AT));
    const event: OrchestrationV2DomainEvent = {
      id: EventId.make(input.eventId ?? `fixture:event:node-updated:${input.nodeId}`),
      type: "node.updated",
      threadId: ThreadId.make(streamThreadId),
      nodeId: payload.id,
      occurredAt: utc(occurredAt),
      payload,
    };
    const encoded = yield* encodeEventPayload(event);
    return yield* insertV2ThreadEvent({
      eventId: event.id,
      streamId: streamThreadId,
      eventType: "node.updated",
      occurredAt: encoded.occurredAt,
      payloadJson: encoded.payloadJson,
    });
  });

const threadProjectionPayload = (
  threadId: string,
  input: ThreadProjectionRowInput,
): { readonly json: string; readonly activeProviderThreadId: string | null } => {
  const activeProviderThreadId = input.activeProviderThreadId ?? null;
  if (input.payload !== undefined) {
    return { json: stringifyJson(input.payload), activeProviderThreadId };
  }
  const payload = buildThreadPayload(threadId, input, {
    createdAt: input.createdAt ?? CREATED_AT,
    updatedAt: input.updatedAt ?? METADATA_AT,
    activeProviderThreadId,
  });
  return {
    json: stringifyJson(payload),
    activeProviderThreadId: payload.activeProviderThreadId,
  };
};

/** Upsert an `orchestration_v2_projection_threads` row with a payload whose selection matches the column. */
export const upsertThreadProjection = (
  input: ThreadProjectionRowInput,
): Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const instanceId = input.providerInstanceId ?? FIXTURE_INSTANCE;
    const created_at = input.createdAt ?? CREATED_AT;
    const updated_at = input.updatedAt ?? METADATA_AT;
    const { json: payloadJson, activeProviderThreadId } = threadProjectionPayload(
      input.threadId,
      input,
    );
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id,
        project_id,
        title,
        default_provider,
        provider_instance_id,
        runtime_mode,
        interaction_mode,
        active_provider_thread_id,
        created_at,
        updated_at,
        payload_json
      )
      VALUES (
        ${input.threadId},
        ${input.projectId},
        ${input.title ?? `Fixture thread ${input.threadId}`},
        ${instanceId},
        ${instanceId},
        ${input.runtimeMode ?? "full-access"},
        ${input.interactionMode ?? "default"},
        ${activeProviderThreadId},
        ${created_at},
        ${updated_at},
        ${payloadJson}
      )
      ON CONFLICT(thread_id) DO UPDATE SET
        project_id = excluded.project_id,
        title = excluded.title,
        default_provider = excluded.default_provider,
        provider_instance_id = excluded.provider_instance_id,
        runtime_mode = excluded.runtime_mode,
        interaction_mode = excluded.interaction_mode,
        active_provider_thread_id = excluded.active_provider_thread_id,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        payload_json = excluded.payload_json
    `;
  });

/** Upsert an `orchestration_v2_projection_provider_threads` row. */
export const upsertProviderThreadProjection = (
  input: ProviderThreadProjectionRowInput,
): Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const driver = input.driver ?? FIXTURE_DRIVER;
    const instanceId = input.providerInstanceId ?? input.provider ?? FIXTURE_INSTANCE;
    const updatedAt = input.updatedAt ?? PROVIDER_AT;
    const queued = input.status === "not_loaded";
    const providerSessionId =
      input.providerSessionId === undefined
        ? queued
          ? null
          : `session:${input.providerThreadId}`
        : input.providerSessionId;
    const firstRunOrdinal =
      input.firstRunOrdinal === undefined ? (queued ? null : 1) : input.firstRunOrdinal;
    const lastRunOrdinal =
      input.lastRunOrdinal === undefined ? (queued ? null : 1) : input.lastRunOrdinal;
    const payloadJson =
      input.payload !== undefined
        ? stringifyJson(input.payload)
        : stringifyJson({
            id: input.providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId,
            appThreadId: input.threadId,
            ownerNodeId: input.ownerNodeId,
            nativeThreadRef: queued
              ? null
              : { driver, nativeId: `native-${input.providerThreadId}`, strength: "strong" },
            nativeConversationHeadRef: null,
            status: input.status,
            firstRunOrdinal,
            lastRunOrdinal,
            handoffIds: [],
            forkedFrom: null,
            createdAt: updatedAt,
            updatedAt,
          });
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_threads (
        provider_thread_id,
        thread_id,
        owner_node_id,
        provider,
        driver,
        provider_instance_id,
        provider_session_id,
        status,
        first_run_ordinal,
        last_run_ordinal,
        updated_at,
        payload_json
      )
      VALUES (
        ${input.providerThreadId},
        ${input.threadId},
        ${input.ownerNodeId},
        ${input.provider ?? instanceId},
        ${driver},
        ${instanceId},
        ${providerSessionId},
        ${input.status},
        ${firstRunOrdinal},
        ${lastRunOrdinal},
        ${updatedAt},
        ${payloadJson}
      )
      ON CONFLICT(provider_thread_id) DO UPDATE SET
        thread_id = excluded.thread_id,
        owner_node_id = excluded.owner_node_id,
        provider = excluded.provider,
        driver = excluded.driver,
        provider_instance_id = excluded.provider_instance_id,
        provider_session_id = excluded.provider_session_id,
        status = excluded.status,
        first_run_ordinal = excluded.first_run_ordinal,
        last_run_ordinal = excluded.last_run_ordinal,
        updated_at = excluded.updated_at,
        payload_json = excluded.payload_json
    `;
  });

/** Upsert an `orchestration_v2_projection_nodes` row. */
export const upsertNodeProjection = (
  input: NodeProjectionRowInput,
): Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const payloadJson =
      input.payload !== undefined
        ? stringifyJson(input.payload)
        : stringifyJson({
            id: input.nodeId,
            threadId: input.threadId,
            runId: null,
            parentNodeId: null,
            rootNodeId: input.rootNodeId,
            kind: input.kind,
            status: input.status,
            countsForRun: false,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: NODE_AT,
            completedAt: NODE_AT,
          });
    yield* sql`
      INSERT INTO orchestration_v2_projection_nodes (
        node_id,
        thread_id,
        root_node_id,
        kind,
        status,
        payload_json
      )
      VALUES (
        ${input.nodeId},
        ${input.threadId},
        ${input.rootNodeId},
        ${input.kind},
        ${input.status},
        ${payloadJson}
      )
      ON CONFLICT(node_id) DO UPDATE SET
        thread_id = excluded.thread_id,
        root_node_id = excluded.root_node_id,
        kind = excluded.kind,
        status = excluded.status,
        payload_json = excluded.payload_json
    `;
  });
