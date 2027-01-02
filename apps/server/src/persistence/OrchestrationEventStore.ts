import { RecentEvents, ReplayGap } from "../orchestration-v2/RecentEvents.ts";
import { nameProgressChanges } from "../orchestration-v2/stepEvidence.ts";
import {
  ApplicationEventMetadata,
  ApplicationProjectEvent,
  type ApplicationStoredEvent,
} from "@t3tools/contracts/applicationEvent";
import {
  CommandId,
  EventId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  isKnownOrchestrationV2EventType,
  OrchestrationV2DomainEventJson,
  OrchestrationV2StoredEvent,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { StoredProjectIcon } from "@t3tools/contracts/project";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { replayAndBufferProjectedLiveEvents } from "../orchestration-v2/LiveStreamBudget.ts";
import { makeShellChangeLog, type ShellChanges } from "../orchestration-v2/ShellChangeLog.ts";

import { bumpDomainCoreRevision } from "./DomainCoreRevision.ts";
import {
  toPersistenceDecodeError,
  toPersistenceSqlError,
  type OrchestrationEventStoreError,
} from "./Errors.ts";

/** Projection metadata rows: events at or below the pruned-through sequence may be gone. */
export const EVENT_LOG_PRUNED_THROUGH = "event-log-pruned-through";
export const EVENT_LOG_PRUNE_MARK = "event-log-prune-mark";
export const PROJECT_REMOVAL_FLOOR_PREFIX = "project-removal-floor:";
export const LEGACY_THREAD_PROJECT_PRUNED_THROUGH = "legacy-thread-project-pruned-through";
const EXECUTION_EVIDENCE_COVERED_AFTER = "execution-evidence-covered-after";

export const THREAD_METADATA_VERSION = "2";

/** Linked PR evidence uses `core:<seq>`. Thread and execution evidence use `core:2:<seq>`. */
export function evidenceRevision(sequence: number, kind: "thread" | "execution" | "linked-pr") {
  return kind === "linked-pr" ? `core:${sequence}` : `core:${THREAD_METADATA_VERSION}:${sequence}`;
}

export const evidenceRevisionSequence = (revision: string) =>
  Number(revision.slice(revision.lastIndexOf(":") + 1));

// Handoffs copy existing messages. Writing the copy must not invalidate the summary it carries.
const isRunStartRecord = (sql: SqlClient.SqlClient, runId: RunId) => sql`(
  event_type IN ('context-handoff.updated', 'context-transfer.updated', 'provider-thread.updated',
    'provider-session.attached', 'provider-session.updated', 'provider-session.detached')
  OR (event_type = 'run.updated' AND json_extract(payload_json, '$.id') = ${runId})
  OR (event_type IN ('run-attempt.updated', 'node.updated')
    AND json_extract(payload_json, '$.runId') = ${runId})
  OR (event_type = 'turn-item.updated' AND json_extract(payload_json, '$.type') = 'handoff'
    AND json_extract(payload_json, '$.runId') = ${runId}))`;

export function evidenceRevisionSql(
  sql: SqlClient.SqlClient,
  scope: { readonly projectId: ProjectId; readonly threadId: ThreadId },
  kind: "thread" | "execution" | "linked-pr",
  /** Ignore session and handoff writes on this thread and lifecycle events for this run. */
  runStart?: { readonly runId: RunId; readonly after: number },
) {
  const threadSequence =
    kind === "linked-pr"
      ? sql`SELECT MAX(sequence) FROM orchestration_events INDEXED BY idx_orchestration_events_thread_pr_evidence
        WHERE aggregate_kind = 'thread' AND application_event_version = 2 AND stream_id = ${scope.threadId}
          AND event_type IN ('thread.created', 'thread.metadata-updated', 'thread.deleted',
            'thread.pull-request-link-updated', 'thread.pull-request-synced')`
      : sql`SELECT MAX(sequence) FROM orchestration_events
        WHERE aggregate_kind = 'thread' AND application_event_version = 2 AND stream_id = ${scope.threadId}
          ${
            runStart === undefined
              ? sql``
              : sql`AND (sequence <= ${runStart.after} OR ${isRunStartRecord(sql, runStart.runId)} IS NOT TRUE)`
          }`;
  return sql`MAX(
    COALESCE((SELECT MAX(sequence) FROM orchestration_events
      WHERE aggregate_kind = 'project' AND stream_id = ${scope.projectId}), 0),
    COALESCE((${threadSequence}), 0),
    ${
      kind === "linked-pr"
        ? sql``
        : sql`COALESCE((SELECT MAX(sequence) FROM orchestration_v2_progress_changes
      WHERE thread_id = ${scope.threadId}), 0),`
    }
    COALESCE((SELECT last_sequence FROM orchestration_v2_projection_metadata
      WHERE projection_name = ${EVENT_LOG_PRUNED_THROUGH}), 0)
    ${
      kind === "execution"
        ? sql`,
      COALESCE((SELECT MAX(sequence, COALESCE(metadata_sequence, 0))
        FROM orchestration_v2_execution_evidence_changes
        WHERE thread_id = ${scope.threadId}), 0),
      COALESCE((SELECT last_sequence FROM orchestration_v2_projection_metadata
        WHERE projection_name = ${EXECUTION_EVIDENCE_COVERED_AFTER}), 0)`
        : kind === "thread"
          ? sql`,
      COALESCE((SELECT metadata_sequence FROM orchestration_v2_execution_evidence_changes
        WHERE thread_id = ${scope.threadId}), 0)`
          : sql``
    }
  )`;
}
/** One row per server run, in start order; its sequence is the log's head when that run began. */
const EVENT_LOG_RUN_PREFIX = "event-log-run:";
const REJECTED_PROGRESS_RUN_PREFIX = "rejected-progress-run:";
const RETAINED_EVENT_LOG_RUNS = 1_000;

export type UnsequencedProjectEvent = ApplicationProjectEvent extends infer Event
  ? Event extends ApplicationProjectEvent
    ? Omit<Event, "sequence">
    : never
  : never;

interface ProjectChangePosition {
  readonly projectId: ProjectId;
  readonly afterSequence: number;
  readonly execution?: {
    readonly prunedThrough: number;
    readonly coveredAfter: number;
  };
}

interface ProjectChangeWaiter {
  readonly afterSequence: number;
  readonly pruneAfter: number;
  readonly ready: Deferred.Deferred<void>;
}

type ProjectChangeWaiters = Map<string, Set<ProjectChangeWaiter>>;

export interface PreparedAppend {
  readonly inserts: ReadonlyArray<{
    readonly statement: Statement.Statement<{ readonly sequence: number }>;
    readonly payloadJson: string;
  }>;
  /** Builds the stored events from the rows each insert returned, in order. */
  readonly stored: (
    rows: ReadonlyArray<ReadonlyArray<unknown>>,
  ) => ReadonlyArray<OrchestrationV2StoredEvent>;
}

export class OrchestrationEventStore extends Context.Service<
  OrchestrationEventStore,
  {
    readonly appendProjectEvent: (
      event: UnsequencedProjectEvent,
      sequence?: number,
    ) => Effect.Effect<ApplicationProjectEvent, OrchestrationEventStoreError>;

    readonly recent: RecentEvents;
    /**
     * The inserts of `appendAgentEvents`, for a caller that sends them with its own statements.
     * Undefined when one insert needs the sequence of another; such events must be appended.
     */
    readonly prepareAppend: (input: {
      readonly commandId?: CommandId;
      readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
      readonly firstSequence?: number;
    }) => Effect.Effect<PreparedAppend | undefined, OrchestrationEventStoreError>;
    readonly appendAgentEvents: (input: {
      readonly commandId?: CommandId;
      readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
      readonly firstSequence?: number;
    }) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, OrchestrationEventStoreError>;

    readonly readProjectChanges: (input: {
      readonly projectId: ProjectId;
      readonly afterSequence: number;
      readonly afterThreadId?: string;
      readonly throughSequence: number;
      readonly limit: number;
      readonly includeExecutionInvalidations?: true;
    }) => Effect.Effect<
      {
        readonly items: ReadonlyArray<{
          readonly sequence: number;
          readonly subject: "thread" | "project";
          readonly eventType: string;
          readonly threadId: ThreadId | null;
          readonly membership: "present" | "removed";
        }>;
        readonly nextSequence: number;
        readonly nextThreadId?: string;
        readonly more: boolean;
        readonly resync: boolean;
      },
      OrchestrationEventStoreError
    >;

    /** Unknown event types fail unless skipUnknownEventTypes logs and drops them; only client replay may opt in. */
    readonly readAgentEvents: (input?: {
      readonly afterSequence?: number;
      readonly throughSequence?: number;
      readonly threadId?: ThreadId;
      readonly commandId?: CommandId;
      readonly eventType?: OrchestrationV2DomainEvent["type"];
      readonly limit?: number;
      readonly skipUnknownEventTypes?: boolean;
    }) => Stream.Stream<OrchestrationV2StoredEvent, OrchestrationEventStoreError>;

    readonly getAgentReplayStats: (input: {
      readonly threadId: ThreadId;
      readonly afterSequence: number;
      readonly throughSequence: number;
      readonly maxEvents: number;
    }) => Effect.Effect<
      {
        readonly eventCount: number;
        readonly rawPayloadBytes: number;
        readonly hasCreateEvent: boolean;
      },
      OrchestrationEventStoreError
    >;

    readonly getReplayStats: (input: {
      readonly afterSequence: number;
      readonly throughSequence: number;
    }) => Effect.Effect<
      {
        readonly eventCount: number;
        readonly rawPayloadBytes: number;
      },
      OrchestrationEventStoreError
    >;

    readonly latestAgentSequence: (
      threadId?: ThreadId,
    ) => Effect.Effect<number, OrchestrationEventStoreError>;

    readonly latestEvidenceSequence: Effect.Effect<number, OrchestrationEventStoreError>;
    readonly markProgressRejected: Effect.Effect<void, OrchestrationEventStoreError>;
    /**
     * Names what one progress save changed, at the sequences reserved through `revision`. Returns
     * every thread whose evidence the save changed.
     */
    readonly recordProgressChanges: (
      revision: number,
      saved: ReadonlyArray<OrchestrationV2StoredEvent>,
    ) => Effect.Effect<ReadonlyArray<ThreadId>, OrchestrationEventStoreError>;
    readonly invalidateRetainedSteps: (
      threadId: string,
    ) => Effect.Effect<void, OrchestrationEventStoreError>;
    readonly latestApplicationSequence: Effect.Effect<number, OrchestrationEventStoreError>;
    readonly awaitApplicationChange: (
      afterSequence: number,
    ) => Effect.Effect<number, OrchestrationEventStoreError>;
    readonly awaitProjectChange: (
      position: ProjectChangePosition,
    ) => Effect.Effect<"changed" | "stale" | "ahead", OrchestrationEventStoreError>;

    /** Replay from a cursor below this misses pruned events; resync from a snapshot instead. */
    readonly prunedThroughSequence: Effect.Effect<number, OrchestrationEventStoreError>;
    readonly executionEvidenceCoveredAfter: Effect.Effect<number, OrchestrationEventStoreError>;

    readonly scopeRevision: (scope: {
      readonly projectId: ProjectId;
      readonly threadId: ThreadId;
      readonly includeExecutionInvalidations?: true;
    }) => Effect.Effect<number, OrchestrationEventStoreError>;

    /** PR authorization changes exclude message/run traffic but detect unlink/relink and move ABA. */
    readonly linkedPullRequestRevision: (scope: {
      readonly projectId: ProjectId;
      readonly threadId: ThreadId;
    }) => Effect.Effect<number, OrchestrationEventStoreError>;

    readonly readScopeChanges: (input: {
      readonly projectId: ProjectId;
      readonly threadId: ThreadId;
      readonly afterSequence: number;
      readonly throughSequence: number;
      readonly limit: number;
      readonly includeExecutionInvalidations?: true;
    }) => Effect.Effect<
      ReadonlyArray<{
        readonly sequence: number;
        readonly subject: "thread" | "project";
        readonly eventType: string;
        readonly entityId: string | null;
      }>,
      OrchestrationEventStoreError
    >;

    /** Names this server run's part of the log; clients keep it with the cursors they are sent. */
    readonly eventLogId: string;

    /**
     * False when this log does not hold what the cursor's reader saw: the database was restored from
     * a backup taken before it. A cursor without an id, from an older client, is trusted.
     */
    readonly holdsCursor: (cursor: {
      readonly sequence: number;
      readonly eventLogId: string | undefined;
    }) => boolean;

    /** Unknown event types fail unless skipUnknownEventTypes logs and drops them; only client replay may opt in. */
    readonly readApplicationEvents: (input: {
      readonly afterSequence: number;
      readonly throughSequence: number;
      readonly skipUnknownEventTypes?: boolean;
    }) => Stream.Stream<ApplicationStoredEvent, OrchestrationEventStoreError>;

    /**
     * The projects and threads changed after a shell cursor, from this process's log of committed
     * events; undefined when that log cannot vouch for the cursor.
     */
    readonly shellChangesAfter: (afterSequence: number) => Effect.Effect<ShellChanges | undefined>;

    /** Publish only after the surrounding event/projection transaction commits, in sequence order. */
    readonly publishCommitted: (
      events: ReadonlyArray<ApplicationStoredEvent>,
    ) => Effect.Effect<void>;
    /** Publish after a new replay floor is durable, even when the event head has not moved. */
    readonly publishPrune: (throughSequence: number, projectId?: ProjectId) => Effect.Effect<void>;

    readonly streamApplicationEvents: (input?: {
      readonly afterSequence?: number;
    }) => Stream.Stream<ApplicationStoredEvent, OrchestrationEventStoreError>;
    readonly streamProjectedApplicationEvents: <A extends { readonly sequence: number }>(input: {
      readonly requireCoverage?: boolean;
      readonly afterSequence?: number;
      readonly project: (event: ApplicationStoredEvent) => A;
      readonly filter?: (event: ApplicationStoredEvent) => boolean;
    }) => Stream.Stream<A, OrchestrationEventStoreError>;
  }
>()("t3/persistence/OrchestrationEventStore") {}

const encodeProjectIcon = Schema.encodeSync(StoredProjectIcon);
const decodeProjectEvent = Schema.decodeUnknownEffect(ApplicationProjectEvent);
const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);
const EventMetadataFromJsonString = Schema.fromJsonString(ApplicationEventMetadata);
const ProjectEventType = Schema.Literals([
  "project.created",
  "project.meta-updated",
  "project.deleted",
]);
const ActorKind = Schema.Literals(["client", "server", "provider"]);

const AppendProjectEventRequestSchema = Schema.Struct({
  sequence: Schema.NullOr(NonNegativeInt),
  eventId: EventId,
  streamId: ProjectId,
  type: ProjectEventType,
  causationEventId: Schema.NullOr(EventId),
  correlationId: Schema.NullOr(CommandId),
  actorKind: ActorKind,
  occurredAt: IsoDateTime,
  commandId: Schema.NullOr(CommandId),
  payloadJson: UnknownFromJsonString,
  metadataJson: EventMetadataFromJsonString,
});

const ProjectEventPersistedRowSchema = Schema.Struct({
  sequence: NonNegativeInt,
  eventId: EventId,
  type: ProjectEventType,
  aggregateKind: Schema.Literal("project"),
  aggregateId: ProjectId,
  occurredAt: IsoDateTime,
  commandId: Schema.NullOr(CommandId),
  causationEventId: Schema.NullOr(EventId),
  correlationId: Schema.NullOr(CommandId),
  payload: UnknownFromJsonString,
  metadata: EventMetadataFromJsonString,
});

const READ_PAGE_SIZE = 500;

interface ApplicationEventRow {
  readonly sequence: number;
  readonly event_id: string;
  readonly command_id: string | null;
  readonly aggregate_kind: "project" | "thread";
  readonly stream_id: string;
  readonly event_type: string;
  readonly occurred_at: string;
  readonly payload_json: string;
  readonly metadata_json: string;
  readonly application_event_version: number;
  readonly causation_event_id: string | null;
  readonly correlation_id: string | null;
}

const decodeV2EventJson = Schema.decodeUnknownEffect(OrchestrationV2DomainEventJson);
const encodeV2EventJson = Schema.encodeEffect(OrchestrationV2DomainEventJson);
// The event JSON codec already validated the event; decoding it again is the hot cost in replay
// and append.
const decodeV2StoredEventHeader = Schema.decodeUnknownEffect(
  OrchestrationV2StoredEvent.mapFields(({ event: _event, ...fields }) => fields),
);
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

// Same result as decodeJson; only malformed input pays for the schema's error.
const parseJson = (json: string) => {
  if (typeof json !== "string") return decodeJson(json);
  try {
    return Effect.succeed<unknown>(JSON.parse(json));
  } catch {
    return decodeJson(json);
  }
};

function metadataForV2Event(event: OrchestrationV2DomainEvent): Record<string, unknown> {
  return {
    ...(event.runId === undefined ? {} : { runId: event.runId }),
    ...(event.nodeId === undefined ? {} : { nodeId: event.nodeId }),
    ...(event.driver === undefined ? {} : { driver: event.driver }),
    ...(event.providerInstanceId === undefined
      ? {}
      : { providerInstanceId: event.providerInstanceId }),
    ...(event.rawEventId === undefined ? {} : { rawEventId: event.rawEventId }),
    ...(event.cleanup === undefined ? {} : { cleanup: event.cleanup }),
    ...(event.type === "run.updated" && event.detachDelegatedTask === true
      ? { detachDelegatedTask: true }
      : {}),
  };
}

// Replay decodes rows one by one; a span per row would trace every replayed event.
const rowToV2StoredEvent = Effect.fnUntraced(function* (row: ApplicationEventRow) {
  let payload = yield* parseJson(row.payload_json);
  let type = row.event_type;
  let legacyPolicyConfig: unknown;
  if (typeof payload === "object" && payload !== null && "policyBinding" in payload) {
    const { policyBinding, ...rest } = payload;
    if (typeof policyBinding === "object" && policyBinding !== null) {
      const binding = policyBinding as Record<string, unknown>;
      if (type === "thread.created") legacyPolicyConfig = binding.config;
      payload = {
        ...rest,
        policy: {
          kind: binding.kind,
          configVersion: binding.configVersion,
          revision: binding.revision,
        },
      };
    }
  }
  if (type === "thread.policy-bound" && typeof payload === "object" && payload !== null) {
    const legacy = payload as {
      readonly previousBinding?: { readonly revision?: unknown };
      readonly binding?: {
        readonly kind?: unknown;
        readonly configVersion?: unknown;
        readonly revision?: unknown;
        readonly config?: unknown;
      };
    };
    if (legacy.binding !== undefined && legacy.previousBinding !== undefined) {
      const { config, ...policy } = legacy.binding;
      payload = { previousRevision: legacy.previousBinding.revision, policy, config };
    }
    type = "thread.policy-summary-bound";
  }
  const metadata = yield* parseJson(row.metadata_json);
  const values =
    typeof metadata === "object" && metadata !== null ? (metadata as Record<string, unknown>) : {};
  const event = yield* decodeV2EventJson({
    id: row.event_id,
    threadId: row.stream_id,
    type,
    occurredAt: row.occurred_at,
    payload,
    ...(legacyPolicyConfig === undefined ? {} : { legacyPolicyConfig }),
    ...(values.runId === undefined ? {} : { runId: values.runId }),
    ...(values.nodeId === undefined ? {} : { nodeId: values.nodeId }),
    ...(values.driver === undefined ? {} : { driver: values.driver }),
    ...(values.providerInstanceId === undefined
      ? {}
      : { providerInstanceId: values.providerInstanceId }),
    ...(values.rawEventId === undefined ? {} : { rawEventId: values.rawEventId }),
    ...(values.cleanup === undefined ? {} : { cleanup: values.cleanup }),
    ...(values.detachDelegatedTask === undefined
      ? {}
      : { detachDelegatedTask: values.detachDelegatedTask }),
  });
  const { sequence, commandId } = yield* decodeV2StoredEventHeader({
    sequence: row.sequence,
    commandId: row.command_id,
  });
  return { sequence, commandId, event };
});

const rowToProjectEvent = Effect.fnUntraced(function* (row: ApplicationEventRow) {
  return yield* decodeProjectEvent({
    sequence: row.sequence,
    eventId: row.event_id,
    type: row.event_type,
    aggregateKind: row.aggregate_kind,
    aggregateId: row.stream_id,
    occurredAt: row.occurred_at,
    commandId: row.command_id,
    causationEventId: row.causation_event_id,
    correlationId: row.correlation_id,
    payload: yield* parseJson(row.payload_json),
    metadata: yield* parseJson(row.metadata_json),
  });
});

function rowToApplicationStoredEvent(
  row: ApplicationEventRow,
): Effect.Effect<ApplicationStoredEvent, Schema.SchemaError> {
  return row.aggregate_kind === "project" ? rowToProjectEvent(row) : rowToV2StoredEvent(row);
}

const isKnownProjectEventType = Schema.is(ProjectEventType);

const keepKnownEventTypeRow = (row: ApplicationEventRow) =>
  (
    row.aggregate_kind === "project"
      ? isKnownProjectEventType(row.event_type)
      : isKnownOrchestrationV2EventType(row.event_type)
  )
    ? Effect.succeed(true)
    : Effect.logWarning("Skipping an application event row with an unknown event type", {
        aggregateKind: row.aggregate_kind,
        sequence: row.sequence,
        eventTypeLength: row.event_type.length,
      }).pipe(Effect.as(false));

function inferActorKind(event: UnsequencedProjectEvent): typeof ActorKind.Type {
  if (event.commandId !== null && event.commandId.startsWith("provider:")) {
    return "provider";
  }
  if (event.commandId !== null && event.commandId.startsWith("server:")) {
    return "server";
  }
  if (
    event.metadata.providerTurnId !== undefined ||
    event.metadata.providerItemId !== undefined ||
    event.metadata.adapterKey !== undefined
  ) {
    return "provider";
  }
  if (event.commandId === null) {
    return "server";
  }
  return "client";
}

function toPersistenceSqlOrDecodeError(sqlOperation: string, decodeOperation: string) {
  return (cause: unknown): OrchestrationEventStoreError =>
    Schema.isSchemaError(cause)
      ? toPersistenceDecodeError(decodeOperation)(cause)
      : toPersistenceSqlError(sqlOperation)(cause);
}

const makeEventStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const committedEvents = yield* PubSub.unbounded<ApplicationStoredEvent>();
  const applicationChanges = yield* PubSub.sliding<number>(1);
  const threadWaiters: ProjectChangeWaiters = new Map();
  const executionWaiters: ProjectChangeWaiters = new Map();
  const shellChanges = makeShellChangeLog();
  // Recorded before this run appends: a cursor from the previous run is good up to here, and one
  // from a run this database never recorded belongs to a history a restore dropped.
  const runs = yield* Effect.gen(function* () {
    yield* sql`
      INSERT INTO orchestration_v2_projection_metadata (
        projection_name, schema_version, last_sequence, updated_at
      )
      SELECT ${EVENT_LOG_RUN_PREFIX} || lower(hex(randomblob(8))), 1,
        MAX(COALESCE((SELECT MAX(sequence) FROM orchestration_events), 0),
            COALESCE((SELECT MAX(last_sequence) FROM orchestration_v2_projection_threads), 0),
            COALESCE((SELECT MAX(last_sequence) FROM orchestration_v2_projection_metadata
              WHERE projection_name LIKE ${`${EVENT_LOG_RUN_PREFIX}%`}), 0)),
        ${DateTime.formatIso(yield* DateTime.now)}
    `;
    return yield* sql<{
      readonly id: string;
      readonly startedAfter: number;
      readonly reservedThrough: number;
      readonly rejected: number;
    }>`
      SELECT substr(projection_name, ${EVENT_LOG_RUN_PREFIX.length + 1}) AS id,
        last_sequence AS "startedAfter",
        COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'orchestration_events'), 0) AS "reservedThrough",
        EXISTS (SELECT 1 FROM orchestration_v2_projection_metadata AS marker
          WHERE marker.projection_name = ${REJECTED_PROGRESS_RUN_PREFIX} || substr(run.projection_name, ${EVENT_LOG_RUN_PREFIX.length + 1})) AS rejected
      FROM orchestration_v2_projection_metadata AS run
      WHERE run.projection_name LIKE ${`${EVENT_LOG_RUN_PREFIX}%`}
      ORDER BY run.rowid
    `;
  }).pipe(sql.withTransaction, Effect.orDie);
  const recent = new RecentEvents(runs.at(-1)!.startedAfter, runs.at(-1)!.reservedThrough);
  const eventLogId = runs.at(-1)!.id;
  const runEnds = new Map(
    runs.flatMap((run, index) =>
      run.rejected ? [] : [[run.id, runs[index + 1]?.startedAfter ?? Infinity] as const],
    ),
  );
  if (runs.length > RETAINED_EVENT_LOG_RUNS) {
    yield* sql`
      DELETE FROM orchestration_v2_projection_metadata
      WHERE projection_name IN (${EVENT_LOG_RUN_PREFIX + runs[0]!.id}, ${REJECTED_PROGRESS_RUN_PREFIX + runs[0]!.id})
    `.pipe(Effect.orDie);
  }
  const promptHints = new Map<string, number>();
  const hasPromptReference = sql`orchestration_events.event_type IN ('subagent.updated', 'turn-item.updated')
      AND json_type(orchestration_events.payload_json, '$.promptSequence') = 'integer'`;
  const payloadWithPrompt = sql`json_set(
      json_remove(orchestration_events.payload_json, '$.promptSequence'),
      '$.prompt',
      (SELECT json_extract(anchor.payload_json, '$.prompt')
       FROM orchestration_events AS anchor
       WHERE anchor.sequence = json_extract(orchestration_events.payload_json, '$.promptSequence'))
    )`;
  const restoredPayloadJson = sql`CASE
    WHEN ${hasPromptReference} THEN ${payloadWithPrompt}
    ELSE orchestration_events.payload_json
  END`;
  // octet_length on a bare column reads the size from the record header; wrapping the CASE
  // would load every payload (and its overflow pages) just to measure it.
  const restoredPayloadBytes = sql`CASE
    WHEN ${hasPromptReference} THEN octet_length(${payloadWithPrompt})
    ELSE octet_length(orchestration_events.payload_json)
  END`;

  const appendProjectEventRow = SqlSchema.findOne({
    Request: AppendProjectEventRequestSchema,
    Result: ProjectEventPersistedRowSchema,
    execute: (request) =>
      sql`
        INSERT INTO orchestration_events (
        sequence,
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
          ${request.sequence},
          ${request.eventId},
          'project',
          ${request.streamId},
          COALESCE(
            (
              SELECT stream_version + 1
              FROM orchestration_events
              WHERE aggregate_kind = 'project'
                AND stream_id = ${request.streamId}
              ORDER BY stream_version DESC
              LIMIT 1
            ),
            0
          ),
          ${request.type},
          ${request.occurredAt},
          ${request.commandId},
          ${request.causationEventId},
          ${request.correlationId},
          ${request.actorKind},
          ${request.payloadJson},
          ${request.metadataJson},
          2
        )
        RETURNING
          sequence,
          event_id AS "eventId",
          event_type AS "type",
          aggregate_kind AS "aggregateKind",
          stream_id AS "aggregateId",
          occurred_at AS "occurredAt",
          command_id AS "commandId",
          causation_event_id AS "causationEventId",
          correlation_id AS "correlationId",
          payload_json AS "payload",
          metadata_json AS "metadata"
      `,
  });

  const appendProjectEvent: OrchestrationEventStore["Service"]["appendProjectEvent"] = (
    event,
    sequence,
  ) =>
    appendProjectEventRow({
      sequence: sequence ?? null,
      eventId: event.eventId,
      streamId: event.aggregateId,
      type: event.type,
      causationEventId: event.causationEventId,
      correlationId: event.correlationId,
      actorKind: inferActorKind(event),
      occurredAt: event.occurredAt,
      commandId: event.commandId,
      payloadJson:
        event.type === "project.deleted" || !event.payload.projectIcon
          ? event.payload
          : { ...event.payload, projectIcon: encodeProjectIcon(event.payload.projectIcon) },
      metadataJson: event.metadata,
    }).pipe(
      Effect.flatMap((row) => decodeProjectEvent(row)),
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "OrchestrationEventStore.appendProjectEvent:insert",
          "OrchestrationEventStore.appendProjectEvent:decode",
        ),
      ),
    );

  const readApplicationRows = (input: {
    readonly afterSequence: number;
    readonly throughSequence?: number;
    readonly threadId?: ThreadId;
    readonly commandId?: CommandId;
    readonly eventType?: OrchestrationV2DomainEvent["type"];
    readonly onlyAgentEvents?: boolean;
    readonly limit: number;
  }) =>
    sql<ApplicationEventRow>`
      SELECT
        sequence,
        event_id,
        command_id,
        aggregate_kind,
        stream_id,
        event_type,
        occurred_at,
        ${restoredPayloadJson} AS payload_json,
        metadata_json,
        application_event_version,
        causation_event_id,
        correlation_id
      FROM orchestration_events
      ${
        // Otherwise the sequence index wins, and command and thread lookups scan every V2 event.
        input.commandId !== undefined
          ? sql`INDEXED BY idx_orch_events_command_id`
          : input.onlyAgentEvents === true
            ? input.threadId === undefined
              ? sql``
              : sql`INDEXED BY idx_orchestration_events_agent_stream_sequence`
            : sql`INDEXED BY idx_orchestration_events_application_high_water`
      }
      WHERE sequence > ${input.afterSequence}
        AND sequence <= ${input.throughSequence ?? Number.MAX_SAFE_INTEGER}
        AND (
          ${
            input.onlyAgentEvents === true
              ? sql`application_event_version = 2 AND aggregate_kind = 'thread'`
              : sql`aggregate_kind = 'project'
                    OR (application_event_version = 2 AND aggregate_kind = 'thread')`
          }
        )
        AND ${sql.and([
          ...(input.threadId === undefined ? [] : [sql`stream_id = ${input.threadId}`]),
          ...(input.commandId === undefined ? [] : [sql`command_id = ${input.commandId}`]),
          ...(input.eventType === undefined ? [] : [sql`event_type = ${input.eventType}`]),
        ])}
      ORDER BY sequence ASC
      LIMIT ${input.limit}
    `.pipe(NodeSqliteClient.readOnly);

  // Encoding and inserts share the enclosing append span. A repeated prompt needs its
  // preceding insert's sequence before it can refer to that anchor.
  const prepareInsert = Effect.fnUntraced(function* (
    event: OrchestrationV2DomainEvent,
    commandId: CommandId | undefined,
    prompts: Set<string> | undefined,
    sequence?: number,
  ) {
    const subagent =
      event.type === "subagent.updated"
        ? event.payload
        : event.type === "turn-item.updated" && event.payload.type === "subagent"
          ? event.payload
          : undefined;
    const promptKey =
      subagent === undefined ? undefined : `${event.threadId}:${event.type}:${subagent.id}`;
    if (promptKey !== undefined && prompts !== undefined) {
      if (prompts.has(promptKey)) return undefined;
      prompts.add(promptKey);
    }
    const encoded = yield* encodeV2EventJson(event);
    const hint = promptKey === undefined ? undefined : promptHints.get(promptKey);
    const payloadJson = yield* encodeJson(encoded.payload);
    // Deduplicate repeated progress prompts via anchor rows; pruning keeps anchors that retained rows reference.
    const storedPayload =
      hint !== undefined && subagent !== undefined
        ? sql`CASE WHEN EXISTS (
                  SELECT 1 FROM orchestration_events
                  WHERE sequence = ${hint}
                    AND aggregate_kind = 'thread'
                    AND stream_id = ${event.threadId}
                    AND json_type(payload_json, '$.promptSequence') IS NULL
                    AND json_extract(payload_json, '$.prompt') = ${subagent.prompt}
                ) THEN json_set(${payloadJson}, '$.prompt', '', '$.promptSequence', CAST(${hint} AS INTEGER))
                ELSE ${payloadJson} END`
        : sql`${payloadJson}`;
    const statement = sql<{
      readonly sequence: number;
      readonly stores_full_prompt?: number;
    }>`
      INSERT INTO orchestration_events (
        sequence,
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
      SELECT
        ${sequence ?? null},
        ${event.id},
        'thread',
        ${event.threadId},
        COALESCE(
          (
            SELECT MAX(stream_version) + 1
            FROM orchestration_events
            WHERE aggregate_kind = 'thread' AND stream_id = ${event.threadId}
          ),
          0
        ),
        ${event.type},
        ${encoded.occurredAt},
        ${commandId ?? null},
        NULL,
        ${commandId ?? null},
        ${event.rawEventId === undefined ? "server" : "provider"},
        ${storedPayload},
        ${yield* encodeJson(metadataForV2Event(event))},
        2
      RETURNING sequence${
        hint === undefined
          ? sql``
          : sql`, json_type(payload_json, '$.promptSequence') IS NULL AS stores_full_prompt`
      }
    `;
    return { statement, promptKey, hint, event, payloadJson };
  });

  const rememberPrompt = (
    {
      promptKey,
      hint,
    }: { readonly promptKey: string | undefined; readonly hint: number | undefined },
    row: { readonly sequence: number; readonly stores_full_prompt?: number } | undefined,
  ) => {
    if (promptKey === undefined || row === undefined) return;
    promptHints.delete(promptKey);
    promptHints.set(
      promptKey,
      hint === undefined || row.stores_full_prompt === 1 ? row.sequence : hint,
    );
    if (promptHints.size > 4096) {
      const oldest = promptHints.keys().next().value;
      if (oldest !== undefined) promptHints.delete(oldest);
    }
  };

  const prepareAppend: OrchestrationEventStore["Service"]["prepareAppend"] = Effect.fnUntraced(
    function* ({ commandId, events, firstSequence }) {
      const prompts = new Set<string>();
      const inserts: Array<NonNullable<Effect.Success<ReturnType<typeof prepareInsert>>>> = [];
      for (const [i, event] of events.entries()) {
        const insert = yield* prepareInsert(
          event,
          commandId,
          prompts,
          firstSequence === undefined ? undefined : firstSequence + i,
        );
        if (insert === undefined) return undefined;
        inserts.push(insert);
      }
      return {
        inserts,
        stored: (rows: ReadonlyArray<ReadonlyArray<unknown>>) =>
          inserts.map((insert, i) => {
            const row = rows[i]![0] as {
              readonly sequence: number;
              readonly stores_full_prompt?: number;
            };
            rememberPrompt(insert, row);
            const { event } = insert;
            return {
              sequence: row.sequence,
              commandId: commandId ?? null,
              event,
            };
          }),
      };
    },
    Effect.mapError(toPersistenceDecodeError("OrchestrationEventStore.prepareAppend")),
  );

  const appendAgentEvents: OrchestrationEventStore["Service"]["appendAgentEvents"] =
    /* Each append runs under the EventStoreV2.append span. */
    Effect.fnUntraced(
      function* (input) {
        const stored: Array<OrchestrationV2StoredEvent> = [];
        let index = 0;
        while (index < input.events.length) {
          const group = [];
          const prompts = input.events.length > 1 ? new Set<string>() : undefined;
          while (index < input.events.length && group.length < 64) {
            const insert = yield* prepareInsert(
              input.events[index]!,
              input.commandId,
              prompts,
              input.firstSequence === undefined ? undefined : input.firstSequence + index,
            );
            if (insert === undefined) break;
            group.push(insert);
            index++;
          }
          const results =
            group.length === 1
              ? [yield* group[0]!.statement]
              : yield* sql.batch(group.map(({ statement }) => statement));
          for (const [i, insert] of group.entries()) {
            const row = results[i]?.[0];
            rememberPrompt(insert, row);
            const { sequence, commandId } = yield* decodeV2StoredEventHeader({
              sequence: row?.sequence,
              commandId: input.commandId ?? null,
            });
            stored.push({ sequence, commandId, event: insert.event });
          }
        }
        return stored;
      },
      Effect.mapError(
        toPersistenceSqlOrDecodeError(
          "OrchestrationEventStore.appendAgentEvents:insert",
          "OrchestrationEventStore.appendAgentEvents:decode",
        ),
      ),
    );

  const readAgentEvents: OrchestrationEventStore["Service"]["readAgentEvents"] = (input) => {
    const totalLimit =
      input?.limit === undefined ? Number.MAX_SAFE_INTEGER : Math.max(0, Math.floor(input.limit));
    if (totalLimit === 0) {
      return Stream.empty;
    }
    return Stream.paginate(
      { cursor: input?.afterSequence ?? 0, remaining: totalLimit },
      ({ cursor, remaining }) => {
        const pageLimit = Math.min(remaining, READ_PAGE_SIZE);
        return readApplicationRows({
          afterSequence: cursor,
          ...(input?.throughSequence === undefined
            ? {}
            : { throughSequence: input.throughSequence }),
          ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
          ...(input?.commandId === undefined ? {} : { commandId: input.commandId }),
          ...(input?.eventType === undefined ? {} : { eventType: input.eventType }),
          onlyAgentEvents: true,
          limit: pageLimit,
        }).pipe(
          Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.readAgentEvents:query")),
          Effect.map((rows) => {
            const last = rows.at(-1);
            const nextRemaining = remaining - rows.length;
            return [
              rows,
              last === undefined ||
              rows.length < pageLimit ||
              nextRemaining <= 0 ||
              (input?.throughSequence !== undefined && last.sequence >= input.throughSequence)
                ? Option.none()
                : Option.some({ cursor: last.sequence, remaining: nextRemaining }),
            ] as const;
          }),
        );
      },
    ).pipe(
      // Query the next page on the reader while this one decodes.
      Stream.bufferArray({ capacity: 1 }),
      input?.skipUnknownEventTypes === true
        ? Stream.filterEffect(keepKnownEventTypeRow)
        : Function.identity,
      Stream.mapEffect((row) =>
        rowToV2StoredEvent(row).pipe(
          Effect.mapError(
            toPersistenceDecodeError("OrchestrationEventStore.readAgentEvents:decode"),
          ),
        ),
      ),
      Stream.withSpan("OrchestrationEventStore.readAgentEvents"),
    );
  };

  const getAgentReplayStats: OrchestrationEventStore["Service"]["getAgentReplayStats"] = (input) =>
    sql<{
      readonly eventCount: number;
      readonly rawPayloadBytes: number;
      readonly hasCreateEvent: number;
    }>`
      SELECT
        COUNT(*) AS "eventCount",
        COALESCE(SUM(payload_bytes), 0) AS "rawPayloadBytes",
        COALESCE(MAX(event_type = 'thread.created'), 0) AS "hasCreateEvent"
      FROM (
        SELECT ${restoredPayloadBytes} AS payload_bytes, event_type
        FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
        WHERE aggregate_kind = 'thread'
          AND stream_id = ${input.threadId}
          AND application_event_version = 2
          AND sequence > ${input.afterSequence}
          AND sequence <= ${input.throughSequence}
        ORDER BY sequence ASC
        LIMIT ${Math.max(0, Math.floor(input.maxEvents)) + 1}
      )
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.getAgentReplayStats:query")),
      Effect.map((rows) => ({
        eventCount: rows[0]?.eventCount ?? 0,
        rawPayloadBytes: rows[0]?.rawPayloadBytes ?? 0,
        hasCreateEvent: (rows[0]?.hasCreateEvent ?? 0) !== 0,
      })),
    );

  const getReplayStats: OrchestrationEventStore["Service"]["getReplayStats"] = (input) =>
    sql<{ readonly eventCount: number; readonly rawPayloadBytes: number }>`
      SELECT
        COUNT(*) AS "eventCount",
        COALESCE(SUM(${restoredPayloadBytes}), 0) AS "rawPayloadBytes"
      FROM orchestration_events INDEXED BY idx_orchestration_events_application_high_water
      WHERE sequence > ${input.afterSequence}
        AND sequence <= ${input.throughSequence}
        AND (
          aggregate_kind = 'project'
          OR (application_event_version = 2 AND aggregate_kind = 'thread')
        )
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.getReplayStats:query")),
      Effect.map((rows) => ({
        eventCount: rows[0]?.eventCount ?? 0,
        rawPayloadBytes: rows[0]?.rawPayloadBytes ?? 0,
      })),
    );

  const diskAgentSequence: OrchestrationEventStore["Service"]["latestAgentSequence"] = (threadId) =>
    sql<{ readonly sequence: number | null }>`
      SELECT MAX(sequence) AS sequence
      FROM orchestration_events
      ${
        threadId === undefined
          ? // The planner can otherwise pick the covering stream index and scan every agent event.
            sql`INDEXED BY idx_orchestration_events_application_sequence`
          : sql`INDEXED BY idx_orchestration_events_agent_stream_sequence`
      }
      WHERE application_event_version = 2
        AND aggregate_kind = 'thread'
        ${threadId === undefined ? sql`` : sql`AND stream_id = ${threadId}`}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows[0]?.sequence ?? 0),
      Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.latestAgentSequence:query")),
    );

  // The OR planner otherwise scans every V2 event instead of seeking the final sequence.
  const diskApplicationSequence = sql<{ readonly sequence: number | null }>`
    SELECT MAX(sequence) AS sequence
    FROM orchestration_events INDEXED BY idx_orchestration_events_application_high_water
    WHERE aggregate_kind = 'project'
      OR (application_event_version = 2 AND aggregate_kind = 'thread')
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows[0]?.sequence ?? 0),
    Effect.mapError(
      toPersistenceSqlError("OrchestrationEventStore.latestApplicationSequence:query"),
    ),
  );

  // Standalone import and maintenance stores can be used without a live EventSink.
  const latestApplicationSequence = Effect.suspend(() =>
    recent.live ? Effect.succeed(recent.head) : diskApplicationSequence,
  );
  const latestAgentSequence: OrchestrationEventStore["Service"]["latestAgentSequence"] = (
    threadId,
  ) =>
    Effect.suspend(() => {
      if (!recent.live) return diskAgentSequence(threadId);
      if (threadId === undefined) return Effect.succeed(recent.head);
      const head = recent.heads.get(threadId);
      if (head !== undefined) return Effect.succeed(head);
      return sql<{
        last_sequence: number;
      }>`SELECT last_sequence FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => recent.heads.get(threadId) ?? rows[0]?.last_sequence ?? 0),
        Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.latestAgentSequence:query")),
      );
    });

  // Retention reserves a sequence without emitting an application event. Evidence cursors
  // must see that gap even if no one ever writes to this thread again.
  const latestEvidenceSequence = Effect.gen(function* () {
    const head = yield* diskApplicationSequence;
    const [changes] = yield* sql<{ sequence: number }>`
      SELECT MAX(
        COALESCE((SELECT MAX(sequence) FROM orchestration_v2_execution_evidence_changes), 0),
        COALESCE((SELECT MAX(sequence) FROM orchestration_v2_progress_changes), 0)
      ) AS sequence
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.latestEvidenceSequence")),
    );
    return Math.max(head, changes?.sequence ?? 0);
  });

  const prunedThroughSequence = sql<{ readonly last_sequence: number }>`
    SELECT last_sequence FROM orchestration_v2_projection_metadata
    WHERE projection_name = ${EVENT_LOG_PRUNED_THROUGH}
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows[0]?.last_sequence ?? 0),
    Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.prunedThroughSequence:query")),
  );

  const awaitApplicationChange = Effect.fn("OrchestrationEventStore.awaitApplicationChange")(
    function* (afterSequence: number) {
      // Subscribe before checking durable state so a commit between the two cannot be missed.
      const subscription = yield* PubSub.subscribe(applicationChanges);
      const watermark = Math.max(yield* latestApplicationSequence, yield* prunedThroughSequence);
      if (watermark > afterSequence) return watermark;
      while (true) {
        const sequence = yield* PubSub.take(subscription);
        if (sequence > afterSequence) return sequence;
      }
    },
    Effect.scoped,
  );

  const executionEvidenceCoveredAfter = sql<{ readonly last_sequence: number }>`
    SELECT last_sequence FROM orchestration_v2_projection_metadata
    WHERE projection_name = ${EXECUTION_EVIDENCE_COVERED_AFTER}
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows[0]?.last_sequence ?? 0),
    Effect.mapError(
      toPersistenceSqlError("OrchestrationEventStore.executionEvidenceCoveredAfter:query"),
    ),
  );

  const scopeRevision: OrchestrationEventStore["Service"]["scopeRevision"] = Effect.fn(
    "OrchestrationEventStore.scopeRevision",
  )((scope) =>
    sql<{
      sequence: number;
    }>`SELECT ${evidenceRevisionSql(sql, scope, scope.includeExecutionInvalidations ? "execution" : "thread")} AS sequence`.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows[0]?.sequence ?? 0),
      Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.scopeRevision:query")),
    ),
  );

  const linkedPullRequestRevision: OrchestrationEventStore["Service"]["linkedPullRequestRevision"] =
    Effect.fn("OrchestrationEventStore.linkedPullRequestRevision")((scope) =>
      sql<{
        sequence: number;
      }>`SELECT ${evidenceRevisionSql(sql, scope, "linked-pr")} AS sequence`.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => rows[0]?.sequence ?? 0),
        Effect.mapError(
          toPersistenceSqlError("OrchestrationEventStore.linkedPullRequestRevision:query"),
        ),
      ),
    );

  // Purging a deleted stream can remove the source event while another thread's
  // invalidation is still above the replay floor. The owner row carries its own cursor.
  const foreignInvalidations = (input: {
    readonly afterSequence: number;
    readonly afterThreadId?: string;
    readonly throughSequence: number;
    readonly limit?: number;
    readonly includeExecutionInvalidations?: true;
    readonly threadId?: ThreadId;
  }) => {
    const sequence = input.includeExecutionInvalidations
      ? sql`changed.sequence`
      : sql`changed.metadata_sequence`;
    return sql`SELECT ${sequence} AS sequence, changed.thread_id
      FROM orchestration_v2_execution_evidence_changes AS changed
      ${
        input.threadId !== undefined
          ? sql``
          : input.includeExecutionInvalidations
            ? sql`INDEXED BY orchestration_v2_execution_evidence_changes_sequence_idx`
            : sql`INDEXED BY orchestration_v2_thread_metadata_sequence_idx`
      }
      LEFT JOIN orchestration_events AS source ON source.sequence = ${sequence}
      WHERE ${
        input.afterThreadId === undefined
          ? sql`${sequence} > ${input.afterSequence}`
          : sql`(${sequence}, changed.thread_id) > (${input.afterSequence}, ${input.afterThreadId})`
      }
        AND ${sequence} <= ${input.throughSequence}
        ${input.threadId === undefined ? sql`` : sql`AND changed.thread_id = ${input.threadId}`}
        AND (source.sequence IS NULL OR (source.aggregate_kind = 'thread'
          AND source.application_event_version = 2 AND source.stream_id <> changed.thread_id))
      ${
        input.limit === undefined || input.threadId !== undefined
          ? sql``
          : sql`ORDER BY ${sequence}, changed.thread_id LIMIT ${input.limit + 1}`
      }`;
  };

  // A snapshot carried on a different stream changes the target through the
  // owner row. Its project and identity never describe the source stream.
  const foreignSnapshot = sql`aggregate_kind = 'thread'
    AND event_type IN ('thread.created', 'thread.metadata-updated', 'thread.deleted')
    AND json_extract(payload_json, '$.id') <> stream_id`;

  const projectChangeRows = (input: {
    readonly afterSequence: number;
    readonly afterThreadId?: string;
    readonly throughSequence: number;
    readonly limit?: number;
    readonly includeExecutionInvalidations?: true;
    readonly matchProject?: ProjectId;
  }) =>
    sql<{
      sequence: number;
      subject: "thread" | "project";
      streamId: string;
      sortKey: string;
      eventType: string;
      projectId: string | null;
      previousProjectId: string | null;
      currentProjectId: string | null;
      deleted: number;
    }>`
      WITH window AS ${input.limit === undefined ? sql`NOT MATERIALIZED` : sql`MATERIALIZED`} (
        SELECT sequence, aggregate_kind, stream_id, event_type, payload_json
        FROM orchestration_events INDEXED BY idx_orchestration_events_application_high_water
        WHERE sequence ${input.afterThreadId !== undefined ? sql`>=` : sql`>`} ${input.afterSequence}
          AND sequence <= ${input.throughSequence}
          AND (aggregate_kind = 'project' OR (application_event_version = 2 AND aggregate_kind = 'thread'))
        ${input.limit === undefined ? sql`` : sql`ORDER BY sequence ASC LIMIT ${input.limit + 2}`}
      ), candidates AS (
        SELECT sequence, aggregate_kind, stream_id,
          CASE WHEN ${foreignSnapshot} THEN 'thread.invalidated' ELSE event_type END AS event_type, payload_json,
          CASE WHEN aggregate_kind = 'project' THEN '' ELSE stream_id END AS sort_key
        FROM window
        UNION ALL
        SELECT sequence, 'thread', thread_id,
          ${input.includeExecutionInvalidations ? "execution-evidence.invalidated" : "thread.invalidated"}, '{}', thread_id
        FROM (${foreignInvalidations(input)})
        UNION ALL
        SELECT sequence, 'thread', thread_id, event_type, '{}', thread_id FROM (
          SELECT * FROM orchestration_v2_progress_changes
          WHERE sequence ${input.afterThreadId !== undefined ? sql`>=` : sql`>`} ${input.afterSequence}
            AND sequence <= ${input.throughSequence}
          ${input.limit === undefined ? sql`` : sql`ORDER BY sequence LIMIT ${input.limit + 2}`}
        )
      ), page AS ${input.limit === undefined ? sql`NOT MATERIALIZED` : sql`MATERIALIZED`} (
        SELECT * FROM candidates
        ${
          input.afterThreadId !== undefined
            ? sql`WHERE sequence > ${input.afterSequence}
              OR (sequence = ${input.afterSequence} AND sort_key > ${input.afterThreadId})`
            : sql``
        }
        ${input.limit === undefined ? sql`` : sql`ORDER BY sequence ASC, sort_key ASC LIMIT ${input.limit + 1}`}
      ), owners AS (
        SELECT e.sequence, e.aggregate_kind AS subject, e.stream_id AS "streamId",
          e.sort_key AS "sortKey",
          e.event_type AS "eventType", CASE WHEN e.event_type IN ('thread.created', 'thread.metadata-updated', 'thread.deleted')
            THEN json_extract(e.payload_json, '$.projectId') ELSE NULL END AS "projectId",
          CASE WHEN e.event_type = 'thread.metadata-updated' THEN (
            SELECT json_extract(previous.payload_json, '$.projectId')
            FROM orchestration_events AS previous INDEXED BY idx_orchestration_events_thread_project_evidence
            WHERE previous.aggregate_kind = 'thread' AND previous.application_event_version = 2
              AND previous.event_type IN ('thread.created', 'thread.metadata-updated')
              AND previous.stream_id = e.stream_id AND previous.sequence < e.sequence
              AND COALESCE(json_extract(previous.payload_json, '$.id'), previous.stream_id) = previous.stream_id
              AND previous.sequence > COALESCE(
                (SELECT last_sequence FROM orchestration_v2_projection_metadata
                  WHERE projection_name = ${LEGACY_THREAD_PROJECT_PRUNED_THROUGH}),
                (SELECT last_sequence FROM orchestration_v2_projection_metadata
                  WHERE projection_name = ${EVENT_LOG_PRUNED_THROUGH}),
                0
              )
            ORDER BY previous.sequence DESC LIMIT 1
          ) ELSE NULL END AS "previousProjectId",
          t.project_id AS "currentProjectId", t.deleted_at IS NOT NULL AS deleted
        FROM page AS e LEFT JOIN orchestration_v2_projection_threads AS t
          ON e.aggregate_kind = 'thread' AND t.thread_id = e.stream_id
      )
      SELECT * FROM owners
      ${
        input.matchProject === undefined
          ? input.limit === undefined
            ? sql``
            : sql`ORDER BY sequence ASC, "sortKey" ASC`
          : sql`WHERE (subject = 'project' AND "streamId" = ${input.matchProject})
            OR (subject = 'thread' AND ${input.matchProject} IN ("currentProjectId", "projectId", "previousProjectId"))
            OR ("eventType" = 'thread.metadata-updated' AND "previousProjectId" IS NULL)
            LIMIT 1`
      }
    `.pipe(NodeSqliteClient.readOnly);

  const missedRemoval = (projectId: ProjectId, afterSequence: number) =>
    sql`SELECT 1 FROM orchestration_v2_projection_metadata
      WHERE projection_name = ${PROJECT_REMOVAL_FLOOR_PREFIX + projectId}
        AND last_sequence > ${afterSequence}`.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.missedRemoval:query")),
    );

  const readProjectChanges: OrchestrationEventStore["Service"]["readProjectChanges"] = Effect.fn(
    "OrchestrationEventStore.readProjectChanges",
  )(function* (input) {
    const rows = yield* projectChangeRows(input).pipe(
      Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.readProjectChanges:query")),
    );
    if (yield* missedRemoval(input.projectId, input.afterSequence))
      return { items: [], nextSequence: input.throughSequence, more: false, resync: true };
    const page = rows.slice(0, input.limit);
    const more = rows.length > input.limit;
    return {
      items: page
        .filter((row) =>
          row.subject === "project"
            ? row.streamId === input.projectId
            : row.currentProjectId === input.projectId ||
              row.projectId === input.projectId ||
              row.previousProjectId === input.projectId,
        )
        .map((row) => ({
          sequence: row.sequence,
          subject: row.subject,
          eventType: row.eventType,
          threadId: row.subject === "thread" ? ThreadId.make(row.streamId) : null,
          membership:
            row.subject === "project" ||
            (row.currentProjectId === input.projectId && row.deleted === 0)
              ? ("present" as const)
              : ("removed" as const),
        })),
      nextSequence: more ? page.at(-1)!.sequence : input.throughSequence,
      ...(more ? { nextThreadId: page.at(-1)!.sortKey } : {}),
      more,
      // An older retained row can hide a pruned move when the previous owner is unknown.
      resync: page.some(
        (row) => row.eventType === "thread.metadata-updated" && row.previousProjectId === null,
      ),
    };
  });

  const awaitProjectChange: OrchestrationEventStore["Service"]["awaitProjectChange"] = Effect.fn(
    "OrchestrationEventStore.awaitProjectChange",
  )(function* (position) {
    const { projectId, afterSequence, execution } = position;
    const projects = execution === undefined ? threadWaiters : executionWaiters;
    const ready = yield* Deferred.make<void>();
    const waiter = { afterSequence, pruneAfter: execution?.prunedThrough ?? afterSequence, ready };
    // Register before checking SQLite. A change committed during startup can settle the waiter.
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        let waiters = projects.get(projectId);
        if (waiters === undefined) projects.set(projectId, (waiters = new Set()));
        waiters.add(waiter);
        return waiters;
      }),
      (waiters) =>
        Effect.sync(() => {
          waiters.delete(waiter);
          if (waiters.size === 0) projects.delete(projectId);
        }),
    );
    const prunedThrough = yield* prunedThroughSequence;
    if (
      execution !== undefined &&
      (execution.prunedThrough !== prunedThrough ||
        execution.coveredAfter !== (yield* executionEvidenceCoveredAfter) ||
        afterSequence < execution.coveredAfter)
    )
      return "stale";
    const watermark = Math.max(prunedThrough, yield* latestEvidenceSequence);
    if (afterSequence > watermark) return "ahead";
    if (afterSequence < prunedThrough) return "changed";
    if (afterSequence < watermark) {
      const rows = yield* projectChangeRows({
        matchProject: projectId,
        afterSequence,
        throughSequence: watermark,
        ...(execution === undefined ? {} : { includeExecutionInvalidations: true }),
      }).pipe(
        Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.awaitProjectChange:query")),
      );
      if (rows.length > 0 || (yield* missedRemoval(projectId, afterSequence))) return "changed";
    }
    yield* Deferred.await(ready);
    return "changed";
  }, Effect.scoped);

  const wakeAfterSequence = (waiters: Iterable<ProjectChangeWaiter>, sequence: number) => {
    for (const waiter of waiters) {
      if (sequence > waiter.afterSequence) Deferred.doneUnsafe(waiter.ready, Effect.void);
    }
  };

  const publishProjectChanges = Effect.fn("OrchestrationEventStore.publishProjectChanges")(
    function* (afterSequence: number, throughSequence: number) {
      for (const [projects, includeExecutionInvalidations] of [
        [threadWaiters, false],
        [executionWaiters, true],
      ] as const) {
        if (projects.size === 0) continue;
        const rows = yield* projectChangeRows({
          afterSequence,
          throughSequence,
          ...(includeExecutionInvalidations ? { includeExecutionInvalidations: true } : {}),
        }).pipe(
          Effect.catch(() =>
            Effect.logWarning("Could not route committed project evidence changes").pipe(
              Effect.as(undefined),
            ),
          ),
        );
        if (rows === undefined) {
          // The write committed. Let readers recover from SQLite if routing failed.
          for (const waiters of projects.values()) wakeAfterSequence(waiters, throughSequence);
          continue;
        }
        for (const row of rows) {
          if (row.eventType === "thread.metadata-updated" && row.previousProjectId === null) {
            // Replay needs a resync when the old owner cannot be recovered.
            for (const waiters of projects.values()) wakeAfterSequence(waiters, row.sequence);
          } else {
            const owners =
              row.subject === "project"
                ? [row.streamId]
                : new Set([row.currentProjectId, row.projectId, row.previousProjectId]);
            for (const projectId of owners) {
              if (projectId === null) continue;
              const waiters = projects.get(projectId);
              if (waiters !== undefined) wakeAfterSequence(waiters, row.sequence);
            }
          }
        }
      }
    },
  );

  const publishPrune: OrchestrationEventStore["Service"]["publishPrune"] = (
    throughSequence,
    projectId,
  ) =>
    Effect.sync(() => {
      for (const projects of [threadWaiters, executionWaiters]) {
        if (projectId !== undefined) {
          wakeAfterSequence(projects.get(projectId) ?? [], throughSequence);
          continue;
        }
        for (const waiters of projects.values()) {
          for (const waiter of waiters) {
            if (throughSequence > waiter.pruneAfter) Deferred.doneUnsafe(waiter.ready, Effect.void);
          }
        }
      }
    });

  // A client that saw discarded output must refresh even after this process loses its live cache.
  const markProgressRejected = sql`
    INSERT OR IGNORE INTO orchestration_v2_projection_metadata
      (projection_name, schema_version, last_sequence, updated_at)
    VALUES (${REJECTED_PROGRESS_RUN_PREFIX + eventLogId}, 1, 0, CURRENT_TIMESTAMP)
  `.pipe(
    Effect.asVoid,
    Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.markProgressRejected")),
  );

  const recordProgressChanges = Effect.fn("OrchestrationEventStore.recordProgressChanges")(
    function* (revision: number, saved: ReadonlyArray<OrchestrationV2StoredEvent>) {
      const rows = nameProgressChanges(
        revision,
        saved.flatMap(({ event }) =>
          "id" in event.payload
            ? [{ thread_id: event.threadId, event_type: event.type, entity_id: event.payload.id }]
            : [],
        ),
      ).map(({ name, sequence }) => ({ ...name, sequence }));
      const [first, ...others] = rows;
      if (first === undefined) return [];
      const [, , changed] = yield* sql.batch([
        sql`UPDATE sqlite_sequence SET seq = MAX(seq, ${revision}) WHERE name = 'orchestration_events'`,
        sql`INSERT INTO orchestration_v2_progress_changes ${sql.insert([first, ...others])}
          ON CONFLICT(entity_id, event_type) DO UPDATE SET
            sequence = excluded.sequence, thread_id = excluded.thread_id`,
        sql`SELECT changed.thread_id, thread.project_id FROM (
            SELECT thread_id FROM orchestration_v2_progress_changes
            WHERE sequence BETWEEN ${first.sequence} AND ${revision}
            UNION
            SELECT thread_id FROM orchestration_v2_execution_evidence_changes
            WHERE sequence = ${revision}
          ) AS changed
          LEFT JOIN orchestration_v2_projection_threads AS thread USING (thread_id)`,
      ]);
      const owners = changed as ReadonlyArray<{
        thread_id: ThreadId;
        project_id: ProjectId | null;
      }>;
      yield* sql.afterCommit(
        Effect.sync(() => {
          for (const { project_id } of owners) {
            if (project_id === null) continue;
            wakeAfterSequence(executionWaiters.get(project_id) ?? [], revision);
            wakeAfterSequence(threadWaiters.get(project_id) ?? [], revision);
          }
        }),
      );
      return owners.map((row) => row.thread_id);
    },
    Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.recordProgressChanges")),
  );

  // Called inside the retention write transaction. Reserve a gap in the AUTOINCREMENT
  // stream so neither a caught-up cursor nor the next real event can reuse this revision.
  const invalidateRetainedSteps = Effect.fn("OrchestrationEventStore.invalidateRetainedSteps")(
    function* (threadId: string) {
      const [row] = yield* sql<{ seq: number }>`
        SELECT seq FROM sqlite_sequence WHERE name = 'orchestration_events'
      `;
      if (!row)
        return yield* Effect.die("Missing orchestration event sequence for retained thread");
      const sequence = recent.reserveSequence(row.seq);
      yield* sql`UPDATE sqlite_sequence SET seq = ${sequence} WHERE name = 'orchestration_events'`;
      const [owner] = yield* sql<{ project_id: ProjectId }>`
        SELECT project_id FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
      `;
      yield* sql`
        INSERT INTO orchestration_v2_execution_evidence_changes (thread_id, sequence, metadata_sequence)
        VALUES (${threadId}, ${sequence}, ${sequence})
        ON CONFLICT(thread_id) DO UPDATE SET sequence = excluded.sequence,
          metadata_sequence = excluded.metadata_sequence
      `;
      yield* bumpDomainCoreRevision(sql, threadId);
      if (owner) yield* sql.afterCommit(publishPrune(sequence, owner.project_id));
    },
    Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.invalidateRetainedSteps")),
  );

  const readScopeChanges: OrchestrationEventStore["Service"]["readScopeChanges"] = Effect.fn(
    "OrchestrationEventStore.readScopeChanges",
  )((input) =>
    sql<{
      sequence: number;
      subject: "thread" | "project";
      eventType: string;
      entityId: string | null;
    }>`
      SELECT sequence, aggregate_kind AS subject,
        CASE WHEN ${foreignSnapshot} THEN 'thread.invalidated' ELSE event_type END AS "eventType",
        CASE WHEN ${foreignSnapshot} THEN NULL ELSE
          coalesce(json_extract(payload_json, '$.id'), json_extract(payload_json, '$.runId'),
            json_extract(payload_json, '$.messageId')) END AS "entityId"
      FROM orchestration_events
      WHERE sequence > ${input.afterSequence} AND sequence <= ${input.throughSequence}
        AND ((aggregate_kind = 'project' AND stream_id = ${input.projectId})
          OR (aggregate_kind = 'thread' AND application_event_version = 2 AND stream_id = ${input.threadId}))
      UNION ALL
      SELECT sequence, 'thread',
        ${input.includeExecutionInvalidations ? "execution-evidence.invalidated" : "thread.invalidated"}, NULL
      FROM (${foreignInvalidations(input)})
      UNION ALL
      SELECT sequence, 'thread', event_type, entity_id FROM orchestration_v2_progress_changes
      WHERE thread_id = ${input.threadId}
        AND sequence > ${input.afterSequence} AND sequence <= ${input.throughSequence}
      ORDER BY sequence ASC LIMIT ${input.limit}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(toPersistenceSqlError("OrchestrationEventStore.readScopeChanges:query")),
    ),
  );

  // Advance over raw rows so even a full page of unknown types cannot end replay early.
  const catchUpApplicationEvents = (input: {
    readonly afterSequence: number;
    readonly throughSequence: number;
    readonly skipUnknownEventTypes?: boolean;
  }): Stream.Stream<ApplicationStoredEvent, OrchestrationEventStoreError> =>
    Stream.paginate(input.afterSequence, (afterSequence) =>
      readApplicationRows({
        afterSequence,
        throughSequence: input.throughSequence,
        limit: READ_PAGE_SIZE,
      }).pipe(
        Effect.mapError(
          toPersistenceSqlError("OrchestrationEventStore.readApplicationEvents:query"),
        ),
        Effect.map((rows) => {
          const last = rows.at(-1);
          return [
            rows,
            last === undefined ||
            rows.length < READ_PAGE_SIZE ||
            last.sequence >= input.throughSequence
              ? Option.none()
              : Option.some(last.sequence),
          ] as const;
        }),
      ),
    ).pipe(
      // Query the next page on the reader while this one decodes.
      Stream.bufferArray({ capacity: 1 }),
      input.skipUnknownEventTypes === true
        ? Stream.filterEffect(keepKnownEventTypeRow)
        : Function.identity,
      Stream.mapEffect((row) =>
        rowToApplicationStoredEvent(row).pipe(
          Effect.mapError(
            toPersistenceDecodeError("OrchestrationEventStore.readApplicationEvents:decode"),
          ),
        ),
      ),
      Stream.withSpan("OrchestrationEventStore.readApplicationEvents"),
    );

  const streamProjectedApplicationEvents: OrchestrationEventStore["Service"]["streamProjectedApplicationEvents"] =
    (input) =>
      replayAndBufferProjectedLiveEvents<
        ApplicationStoredEvent,
        ReturnType<typeof input.project>,
        OrchestrationEventStoreError,
        never
      >({
        subscribe: PubSub.subscribe(committedEvents),
        latestSequence: latestApplicationSequence,
        afterSequence: input.afterSequence ?? 0,
        project: input.project,
        ...(input.filter === undefined ? {} : { filter: input.filter }),
        replay: (throughSequence) => {
          if (recent.live) {
            const found = recent.all(input.afterSequence ?? 0, throughSequence);
            if (found) return Stream.fromIterable(found);
            if (input.requireCoverage)
              return Stream.fail(
                toPersistenceSqlError("OrchestrationEventStore.replay")(new ReplayGap()),
              );
          }
          return catchUpApplicationEvents({
            afterSequence: input?.afterSequence ?? 0,
            throughSequence,
          });
        },
      }).pipe(
        Stream.catchTag("LiveStreamBufferError", (cause) =>
          Stream.fail(
            toPersistenceSqlError("OrchestrationEventStore.streamApplicationEvents:buffer")(cause),
          ),
        ),
      );

  const streamApplicationEvents: OrchestrationEventStore["Service"]["streamApplicationEvents"] = (
    input,
  ) => streamProjectedApplicationEvents({ ...input, project: (event) => event });

  return {
    appendProjectEvent,
    recent,
    prepareAppend,
    appendAgentEvents,
    readAgentEvents,
    getAgentReplayStats,
    getReplayStats,
    latestAgentSequence,
    latestEvidenceSequence,
    invalidateRetainedSteps,
    markProgressRejected,
    recordProgressChanges,
    latestApplicationSequence,
    awaitApplicationChange,
    awaitProjectChange,
    prunedThroughSequence,
    executionEvidenceCoveredAfter,
    scopeRevision,
    linkedPullRequestRevision,
    readProjectChanges,
    readScopeChanges,
    eventLogId,
    holdsCursor: (cursor) =>
      cursor.eventLogId === undefined || cursor.sequence <= (runEnds.get(cursor.eventLogId) ?? -1),
    readApplicationEvents: catchUpApplicationEvents,
    shellChangesAfter: (afterSequence) =>
      Effect.sync(() => shellChanges.changesAfter(afterSequence)),
    // Record first, so no cursor a live subscriber reaches is past the log's head.
    publishCommitted: (events) =>
      Effect.sync(() => {
        recent.publish(events);
        shellChanges.record(events);
      }).pipe(
        Effect.andThen(PubSub.publishAll(committedEvents, events)),
        Effect.andThen(() =>
          events.length === 0
            ? Effect.void
            : Effect.andThen(
                PubSub.publish(applicationChanges, events.at(-1)!.sequence),
                publishProjectChanges(events[0]!.sequence - 1, events.at(-1)!.sequence),
              ),
        ),
        Effect.asVoid,
      ),
    publishPrune,
    streamApplicationEvents,
    streamProjectedApplicationEvents,
  } satisfies OrchestrationEventStore["Service"];
});

export const layer = Layer.effect(OrchestrationEventStore, makeEventStore);
