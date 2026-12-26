import { assert, it } from "effect-rstest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderThread,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { BUILD_MIGRATION_HEAD, runMigrations } from "../Migrations.ts";
import * as OrchestrationEventStore from "../OrchestrationEventStore.ts";
import * as Fixtures from "./evidenceMigrationFixtures.ts";

const threadId = "thread:evidence-fixture";
const projectId = "project:evidence-fixture";
const providerThreadId = "provider:evidence-selected";
const queuedProviderThreadId = "provider:evidence-queued";
const nodeId = "node:evidence-fixture";

type StoredEvent = OrchestrationV2StoredEvent;

interface TypedStored<E> extends Omit<StoredEvent, "event"> {
  readonly event: StoredEvent["event"] & E;
}

const findType = <E>(events: ReadonlyArray<StoredEvent>, type: string): TypedStored<E> => {
  const found = events.find((event) => event.event.type === type);
  if (found === undefined) throw new Error(`missing ${type} event`);
  return found as TypedStored<E>;
};

const databaseLayer = NodeSqliteClient.layer({ filename: ":memory:" });

const makeLayer = (mode: "core" | "full") => {
  const migrate = Layer.effectDiscard(
    mode === "core"
      ? runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD })
      : runMigrations(),
  );
  return OrchestrationEventStore.layer.pipe(
    Layer.provide(migrate),
    Layer.provideMerge(databaseLayer),
  );
};

/** Insert one event from every builder and read them back through the real store. */
const roundTripEvents = Effect.gen(function* () {
  const createdSequence = yield* Fixtures.threadCreated(threadId, { projectId });
  const metadataSequence = yield* Fixtures.threadMetadataUpdated(threadId, {
    activeProviderThreadId: providerThreadId,
  });
  const providerSequence = yield* Fixtures.providerThreadUpdated(threadId, {
    providerThreadId,
    appThreadId: threadId,
    ownerNodeId: null,
    status: "active",
  });
  // A queued provider has no loaded run/native/session markers; migration 155 keys off this shape.
  const queuedSequence = yield* Fixtures.providerThreadUpdated(threadId, {
    providerThreadId: queuedProviderThreadId,
    appThreadId: threadId,
    ownerNodeId: null,
    status: "not_loaded",
  });
  const nodeSequence = yield* Fixtures.nodeUpdated(threadId, { nodeId });

  const sequences = [
    createdSequence,
    metadataSequence,
    providerSequence,
    queuedSequence,
    nodeSequence,
  ];
  for (const [index, sequence] of sequences.entries()) {
    if (index > 0) assert.isAbove(sequence, sequences[index - 1]!, "sequences must increase");
  }

  const store = yield* OrchestrationEventStore.OrchestrationEventStore;
  const events = yield* store
    .readAgentEvents({ threadId: ThreadId.make(threadId), afterSequence: 0 })
    .pipe(Stream.runCollect);
  assert.lengthOf(events, 5);
  assert.deepEqual(
    events.map((event) => event.sequence),
    sequences,
  );

  const byType = new Set(events.map((event) => event.event.type));
  assert.equal(byType.size, 4, "five rows across four event types");

  const created = findType<{ payload: OrchestrationV2AppThread }>(events, "thread.created");
  assert.equal(created.sequence, createdSequence);
  assert.equal(created.event.threadId, threadId);
  assert.equal(created.event.payload.id, threadId);
  assert.equal(created.event.payload.projectId, projectId);
  assert.isNull(created.event.payload.activeProviderThreadId);

  const metadata = findType<{ payload: OrchestrationV2AppThread }>(
    events,
    "thread.metadata-updated",
  );
  assert.equal(metadata.sequence, metadataSequence);
  assert.equal(metadata.event.threadId, threadId);
  assert.equal(metadata.event.payload.id, threadId);
  assert.equal(metadata.event.payload.activeProviderThreadId, providerThreadId);

  const providers = events
    .filter((event) => event.event.type === "provider-thread.updated")
    .map((event) => event as TypedStored<{ payload: OrchestrationV2ProviderThread }>);
  assert.lengthOf(providers, 2);
  const activeProvider = providers.find((event) => event.event.payload.id === providerThreadId)!;
  assert.equal(activeProvider.sequence, providerSequence);
  assert.equal(activeProvider.event.threadId, threadId);
  assert.equal(activeProvider.event.payload.appThreadId, threadId);
  assert.isNull(activeProvider.event.payload.ownerNodeId);
  assert.equal(activeProvider.event.payload.status, "active");
  assert.equal(activeProvider.event.payload.firstRunOrdinal, 1);
  assert.ok(activeProvider.event.payload.nativeThreadRef);
  assert.ok(activeProvider.event.payload.providerSessionId);

  const queuedProvider = providers.find(
    (event) => event.event.payload.id === queuedProviderThreadId,
  )!;
  assert.equal(queuedProvider.sequence, queuedSequence);
  assert.equal(queuedProvider.event.payload.status, "not_loaded");
  assert.isNull(queuedProvider.event.payload.firstRunOrdinal);
  assert.isNull(queuedProvider.event.payload.lastRunOrdinal);
  assert.isNull(queuedProvider.event.payload.nativeThreadRef);
  assert.isNull(queuedProvider.event.payload.providerSessionId);

  const node = findType<{ payload: OrchestrationV2ExecutionNode }>(events, "node.updated");
  assert.equal(node.sequence, nodeSequence);
  assert.equal(node.event.threadId, threadId);
  assert.equal(node.event.payload.id, nodeId);
  assert.equal(node.event.payload.rootNodeId, nodeId);
  assert.equal(node.event.payload.kind, "assistant_message");
  assert.equal(node.event.payload.status, "completed");

  // The store's latest-sequence read agrees with the highest assigned sequence.
  assert.equal(yield* store.latestAgentSequence(ThreadId.make(threadId)), nodeSequence);

  // Migration 155's queued-provider predicate classifies the fixture event shapes exactly.
  const sql = yield* SqlClient.SqlClient;
  const queuedFlags = yield* sql<{ readonly id: string; readonly queued: number }>`
    SELECT json_extract(payload_json, '$.id') AS id,
      (json_extract(payload_json, '$.status') = 'not_loaded'
        AND json_extract(payload_json, '$.firstRunOrdinal') IS NULL
        AND json_extract(payload_json, '$.nativeThreadRef') IS NULL
        AND json_extract(payload_json, '$.providerSessionId') IS NULL) AS queued
    FROM orchestration_events
    WHERE aggregate_kind = 'thread' AND application_event_version = 2
      AND event_type = 'provider-thread.updated'
      AND json_extract(payload_json, '$.id') IN (${providerThreadId}, ${queuedProviderThreadId})
  `;
  const queuedById = new Map(queuedFlags.map((row) => [row.id, row.queued]));
  assert.equal(queuedById.get(providerThreadId), 0);
  assert.equal(queuedById.get(queuedProviderThreadId), 1);
});

/** Projection upserts keep the JSON selection identical to the column under 151/155 reads. */
const roundTripProjections = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Fixtures.upsertThreadProjection({
    threadId,
    projectId,
    activeProviderThreadId: providerThreadId,
  });
  yield* Fixtures.upsertProviderThreadProjection({
    providerThreadId,
    threadId,
    ownerNodeId: null,
    status: "active",
  });
  yield* Fixtures.upsertProviderThreadProjection({
    providerThreadId: queuedProviderThreadId,
    threadId,
    ownerNodeId: null,
    status: "not_loaded",
  });
  yield* Fixtures.upsertNodeProjection({
    nodeId,
    threadId,
    rootNodeId: nodeId,
    kind: "assistant_message",
    status: "completed",
  });

  const threadRows = yield* sql<{
    readonly column_selection: string | null;
    readonly json_selection: string | null;
  }>`
    SELECT active_provider_thread_id AS column_selection,
      json_extract(payload_json, '$.activeProviderThreadId') AS json_selection
    FROM orchestration_v2_projection_threads
    WHERE thread_id = ${threadId}
  `;
  assert.lengthOf(threadRows, 1);
  assert.equal(threadRows[0]!.column_selection, providerThreadId);
  assert.equal(threadRows[0]!.json_selection, providerThreadId);

  const providerRows = yield* sql<{
    readonly provider_thread_id: string;
    readonly thread_id: string | null;
    readonly owner_node_id: string | null;
    readonly status: string;
    readonly json_app_thread_id: string | null;
  }>`
    SELECT provider_thread_id, thread_id, owner_node_id, status,
      json_extract(payload_json, '$.appThreadId') AS json_app_thread_id
    FROM orchestration_v2_projection_provider_threads
    WHERE provider_thread_id IN (${providerThreadId}, ${queuedProviderThreadId})
    ORDER BY provider_thread_id
  `;
  assert.lengthOf(providerRows, 2);
  const activeRow = providerRows.find((row) => row.provider_thread_id === providerThreadId)!;
  assert.equal(activeRow.thread_id, threadId);
  assert.equal(activeRow.json_app_thread_id, threadId);
  assert.isNull(activeRow.owner_node_id);
  assert.equal(activeRow.status, "active");
  const queuedRow = providerRows.find((row) => row.provider_thread_id === queuedProviderThreadId)!;
  assert.equal(queuedRow.status, "not_loaded");

  const nodeRows = yield* sql<{
    readonly node_id: string;
    readonly thread_id: string;
    readonly root_node_id: string;
    readonly kind: string;
    readonly status: string;
    readonly json_id: string;
  }>`
    SELECT node_id, thread_id, root_node_id, kind, status,
      json_extract(payload_json, '$.id') AS json_id
    FROM orchestration_v2_projection_nodes
    WHERE node_id = ${nodeId}
  `;
  assert.lengthOf(nodeRows, 1);
  assert.equal(nodeRows[0]!.node_id, nodeId);
  assert.equal(nodeRows[0]!.json_id, nodeId);
  assert.equal(nodeRows[0]!.thread_id, threadId);
  assert.equal(nodeRows[0]!.root_node_id, nodeId);
  assert.equal(nodeRows[0]!.kind, "assistant_message");
  assert.equal(nodeRows[0]!.status, "completed");
});

const core = it.layer(makeLayer("core"));
core("evidence migration fixtures on core migration head", (it) => {
  it.effect(
    "insert valid v2 events and replay them through OrchestrationEventStore",
    () => roundTripEvents,
  );
  it.effect(
    "upsert projection rows consistent with their payload JSON",
    () => roundTripProjections,
  );
});

const full = it.layer(makeLayer("full"));
full("evidence migration fixtures on fully migrated schema", (it) => {
  it.effect(
    "insert valid v2 events and replay them through OrchestrationEventStore",
    () => roundTripEvents,
  );
  it.effect(
    "upsert projection rows consistent with their payload JSON",
    () => roundTripProjections,
  );
});
