import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  RuntimeRequestId,
  NodeId,
  OrchestrationV2AppThreadJson,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  OrchestrationV2ProviderThreadJson,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as FeatureHostLayers from "../plugins/FeatureHostLayers.ts";
import * as PeekabooAccess from "../plugins/PeekabooAccess.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  makeMessage,
  makeNode,
  messageUpdatedEvent,
  makePersistenceLayers,
  makeProviderThread,
  makeThread,
  nodeUpdatedEvent,
  providerThreadUpdatedEvent,
  threadCreatedEvent,
  TEST_PROVIDER_DRIVER,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProjectionReplay from "../../testkit/ProjectionReplay.ts";

const { layerAll, layerDatabase } = makePersistenceLayers();
const layerTest = Layer.mergeAll(
  layerAll,
  OrchestrationEventStore.layer.pipe(Layer.provide(layerDatabase)),
);

const threadA = ThreadId.make("thread:provider-ownership:a");
const threadB = ThreadId.make("thread:provider-ownership:b");
const threadC = ThreadId.make("thread:provider-ownership:c");
const threadU = ThreadId.make("thread:provider-ownership:u");
const threads = [threadA, threadB, threadC, threadU] as const;

const providerP = ProviderThreadId.make("provider-thread:provider-ownership:p");
const placeholderQ = ProviderThreadId.make("provider-thread:provider-ownership:q");
const providerR = ProviderThreadId.make("provider-thread:provider-ownership:r");
const nodeProviderS = ProviderThreadId.make("provider-thread:provider-ownership:s");
const providerT = ProviderThreadId.make("provider-thread:provider-ownership:t");
const providerU = ProviderThreadId.make("provider-thread:provider-ownership:u");
const ownerNodeN = NodeId.make("node:provider-ownership:n");

const projectOf = (threadId: ThreadId) => ProjectId.make(`project:${threadId}`);
const start = DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 0, 0, 0));
const at = (second: number) => DateTime.add(start, { seconds: second });

const threadJson = Schema.fromJsonString(OrchestrationV2AppThreadJson);
const providerThreadJson = Schema.fromJsonString(OrchestrationV2ProviderThreadJson);
const decodeThread = Schema.decodeEffect(threadJson);
const encodeThread = Schema.encodeEffect(threadJson);
const decodeProviderThread = Schema.decodeEffect(providerThreadJson);
const encodeProviderThread = Schema.encodeEffect(providerThreadJson);

const provider = (
  id: ProviderThreadId,
  appThreadId: ThreadId | null,
  second: number,
  overrides: Partial<OrchestrationV2ProviderThread> = {},
): OrchestrationV2ProviderThread =>
  makeProviderThread(appThreadId ?? threadA, id, at(second), {
    appThreadId,
    providerSessionId: ProviderSessionId.make(`session:${id}`),
    nativeThreadRef: { driver: TEST_PROVIDER_DRIVER, nativeId: `native:${id}`, strength: "strong" },
    createdAt: start,
    ...overrides,
  });

const snapshotEvent = (
  eventId: string,
  thread: OrchestrationV2AppThread,
  streamId = thread.id,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(eventId),
  type: "thread.metadata-updated",
  threadId: streamId,
  providerInstanceId: thread.providerInstanceId,
  occurredAt: thread.updatedAt,
  payload: thread,
});

interface ChangeRow {
  readonly thread_id: string;
  readonly sequence: number;
  readonly metadata_sequence: number | null;
}

interface Revision {
  readonly thread: number;
  readonly execution: number;
}

const readState = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const eventStore = yield* OrchestrationEventStore.OrchestrationEventStore;
  const threadRows = yield* sql<{
    readonly thread_id: string;
    readonly active_provider_thread_id: string | null;
    readonly payload_json: string;
  }>`SELECT thread_id, active_provider_thread_id, payload_json
    FROM orchestration_v2_projection_threads ORDER BY thread_id`;
  const providerRows = yield* sql<{
    readonly provider_thread_id: string;
    readonly thread_id: string | null;
    readonly owner_node_id: string | null;
    readonly evidence_owner_thread_id: string | null;
    readonly status: string;
    readonly first_run_ordinal: number | null;
    readonly last_run_ordinal: number | null;
    readonly payload_json: string;
  }>`SELECT provider_thread_id, thread_id, owner_node_id, evidence_owner_thread_id, status,
      first_run_ordinal, last_run_ordinal, payload_json
    FROM orchestration_v2_projection_provider_threads ORDER BY provider_thread_id`;
  const changes = yield* sql<ChangeRow>`SELECT thread_id, sequence, metadata_sequence
    FROM orchestration_v2_execution_evidence_changes ORDER BY thread_id`;
  const revisions: Record<string, Revision> = {};
  for (const threadId of threads) {
    const scope = { projectId: projectOf(threadId), threadId };
    revisions[threadId] = {
      thread: yield* eventStore.scopeRevision(scope),
      execution: yield* eventStore.scopeRevision({ ...scope, includeExecutionInvalidations: true }),
    };
  }
  return { threadRows, providerRows, changes, revisions };
});

const sequenceOf = Effect.fn("sequenceOf")(function* (eventId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly sequence: number }>`
    SELECT sequence FROM orchestration_events WHERE event_id = ${eventId}`;
  assert.lengthOf(rows, 1, eventId);
  return rows[0]!.sequence;
});

const write = Effect.fn("write")(function* (event: OrchestrationV2DomainEvent) {
  const eventSink = yield* EventSink.EventSinkV2;
  yield* eventSink.write({ events: [event] });
  return yield* sequenceOf(event.id);
});

interface Expected {
  readonly step: string;
  readonly active: Readonly<Record<string, ProviderThreadId | null>>;
  readonly evidenceOwners: Readonly<Record<string, ThreadId | null>>;
  readonly changes: ReadonlyArray<ChangeRow>;
  readonly revisions: Readonly<Record<string, Revision>>;
}

const expectState = Effect.fn("expectState")(function* (expected: Expected) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const state = yield* readState;
  const { step } = expected;
  for (const row of state.threadRows) {
    const thread = yield* decodeThread(row.payload_json);
    assert.equal(yield* encodeThread(thread), row.payload_json, `${step}: thread json`);
    assert.equal(
      thread.activeProviderThreadId,
      row.active_provider_thread_id,
      `${step}: ${row.thread_id} payload`,
    );
  }
  for (const [threadId, active] of Object.entries(expected.active)) {
    const row = state.threadRows.find((candidate) => candidate.thread_id === threadId);
    assert.equal(row?.active_provider_thread_id, active, `${step}: ${threadId} column`);
    const projection = yield* store.getThreadProjection(ThreadId.make(threadId));
    assert.equal(projection.thread.activeProviderThreadId, active, `${step}: ${threadId} read`);
  }
  for (const row of state.providerRows) {
    const payload = yield* decodeProviderThread(row.payload_json);
    assert.equal(yield* encodeProviderThread(payload), row.payload_json, `${step}: provider json`);
    assert.equal(payload.appThreadId, row.thread_id, `${step}: ${row.provider_thread_id} owner`);
    assert.equal(payload.ownerNodeId, row.owner_node_id, `${step}: ${row.provider_thread_id} node`);
    assert.deepEqual(
      [row.status, row.first_run_ordinal, row.last_run_ordinal],
      [payload.status, payload.firstRunOrdinal, payload.lastRunOrdinal],
      `${step}: ${row.provider_thread_id} columns`,
    );
  }
  for (const [providerThreadId, owner] of Object.entries(expected.evidenceOwners)) {
    const row = state.providerRows.find(
      (candidate) => candidate.provider_thread_id === providerThreadId,
    );
    assert.equal(row?.evidence_owner_thread_id, owner, `${step}: ${providerThreadId} evidence`);
  }
  assert.deepEqual(state.changes, expected.changes, `${step}: evidence changes`);
  for (const [threadId, revision] of Object.entries(expected.revisions)) {
    assert.deepEqual(state.revisions[threadId], revision, `${step}: ${threadId} revision`);
  }
  return state;
});

it.effect(
  "moves provider ownership with selection, invalidations and revisions that a rebuild reproduces",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const replay = yield* ProjectionReplay.ProjectionReplay;
      const eventSink = yield* EventSink.EventSinkV2;

      yield* eventSink.write({
        events: threads.map((threadId) =>
          threadCreatedEvent(`event:ownership:created:${threadId}`, makeThread(threadId, start)),
        ),
      });
      const created = Object.fromEntries(
        yield* Effect.forEach(threads, (threadId) =>
          sequenceOf(`event:ownership:created:${threadId}`).pipe(
            Effect.map((sequence) => [threadId, sequence] as const),
          ),
        ),
      );
      const rev = (thread: number, execution = thread): Revision => ({ thread, execution });
      const change = (
        threadId: ThreadId,
        sequence: number,
        metadataSequence: number | null,
      ): ChangeRow => ({ thread_id: threadId, sequence, metadata_sequence: metadataSequence });

      // The unrelated thread owns its own provider before any ownership moves.
      const su = yield* write(
        providerThreadUpdatedEvent("event:ownership:u", provider(providerU, threadU, 1)),
      );
      const unrelated = change(threadU, su, null);
      yield* expectState({
        step: "unrelated",
        active: { [threadU]: providerU, [threadA]: null, [threadB]: null, [threadC]: null },
        evidenceOwners: { [providerU]: threadU },
        changes: [unrelated],
        revisions: {
          [threadU]: rev(su),
          [threadA]: rev(created[threadA]!),
          [threadB]: rev(created[threadB]!),
        },
      });

      const s1 = yield* write(
        providerThreadUpdatedEvent("event:ownership:p-to-a", provider(providerP, threadA, 2)),
      );
      yield* expectState({
        step: "P owned by A",
        active: { [threadA]: providerP, [threadB]: null, [threadU]: providerU },
        evidenceOwners: { [providerP]: threadA },
        changes: [change(threadA, s1, null), unrelated],
        revisions: { [threadA]: rev(s1), [threadB]: rev(created[threadB]!), [threadU]: rev(su) },
      });

      // Written on C: both departing A and receiving B see foreign invalidations.
      const s2 = yield* write(
        providerThreadUpdatedEvent(
          "event:ownership:p-to-b-on-c",
          provider(providerP, threadB, 3, { lastRunOrdinal: 2 }),
          at(3),
          threadC,
        ),
      );
      yield* expectState({
        step: "P moves from A to B on C",
        active: { [threadA]: null, [threadB]: providerP, [threadC]: null, [threadU]: providerU },
        evidenceOwners: { [providerP]: threadB },
        changes: [change(threadA, s2, s2), change(threadB, s2, s2), unrelated],
        revisions: {
          [threadA]: rev(s2),
          [threadB]: rev(s2),
          [threadC]: rev(s2),
          [threadU]: rev(su),
        },
      });

      const s3 = yield* write(
        providerThreadUpdatedEvent(
          "event:ownership:q-placeholder-b",
          provider(placeholderQ, threadB, 4, {
            status: "not_loaded",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            nativeThreadRef: null,
            providerSessionId: null,
          }),
        ),
      );
      yield* expectState({
        step: "queued placeholder on B",
        active: { [threadB]: providerP, [threadA]: null },
        evidenceOwners: { [placeholderQ]: threadB, [providerP]: threadB },
        changes: [change(threadA, s2, s2), change(threadB, s3, s2), unrelated],
        revisions: { [threadA]: rev(s2), [threadB]: rev(s3), [threadU]: rev(su) },
      });

      // Detached on B's own stream: B's own selection change is not foreign metadata.
      const s4 = yield* write(
        providerThreadUpdatedEvent(
          "event:ownership:p-detached",
          provider(providerP, null, 5, { lastRunOrdinal: 2 }),
          at(5),
          threadB,
        ),
      );
      yield* expectState({
        step: "P detached",
        active: { [threadA]: null, [threadB]: null, [threadU]: providerU },
        evidenceOwners: { [providerP]: null },
        changes: [change(threadA, s2, s2), change(threadB, s4, s2), unrelated],
        revisions: { [threadA]: rev(s2), [threadB]: rev(s4), [threadU]: rev(su) },
      });

      const s5 = yield* write(
        providerThreadUpdatedEvent(
          "event:ownership:r-to-a",
          provider(providerR, threadA, 6, { firstRunOrdinal: 3, lastRunOrdinal: 3 }),
        ),
      );
      yield* expectState({
        step: "A selects newer R",
        active: { [threadA]: providerR, [threadB]: null },
        evidenceOwners: { [providerR]: threadA },
        changes: [change(threadA, s5, s2), change(threadB, s4, s2), unrelated],
        revisions: { [threadA]: rev(s5), [threadB]: rev(s4), [threadU]: rev(su) },
      });

      // P returns to A without a newer run: the ownership move does not override A's newer selection.
      const selected = (yield* readState).threadRows.find((row) => row.thread_id === threadA);
      const s6 = yield* write(
        providerThreadUpdatedEvent(
          "event:ownership:p-returns-to-a-on-c",
          provider(providerP, threadA, 7, { lastRunOrdinal: 2 }),
          at(7),
          threadC,
        ),
      );
      yield* expectState({
        step: "P returns to A",
        active: { [threadA]: providerR, [threadB]: null, [threadC]: null },
        evidenceOwners: { [providerP]: threadA, [providerR]: threadA },
        changes: [change(threadA, s6, s2), change(threadB, s4, s2), unrelated],
        revisions: {
          [threadA]: rev(s5, s6),
          [threadB]: rev(s4),
          [threadC]: rev(s6),
          [threadU]: rev(su),
        },
      });

      assert.deepEqual(
        (yield* readState).threadRows.find((row) => row.thread_id === threadA),
        selected,
        "an execution-only update must preserve the entire v2 payload",
      );

      const s7 = yield* write(
        snapshotEvent(
          "event:ownership:b-selects-unknown-s",
          makeThread(threadB, start, { activeProviderThreadId: nodeProviderS, updatedAt: at(8) }),
        ),
      );
      yield* expectState({
        step: "B snapshot selects unknown S",
        active: { [threadB]: nodeProviderS },
        evidenceOwners: {},
        changes: [change(threadA, s6, s2), change(threadB, s4, s2), unrelated],
        revisions: { [threadA]: rev(s5, s6), [threadB]: rev(s7), [threadU]: rev(su) },
      });

      // A node-only provider before its node: no owner is known, so B's selection waits.
      const s8 = yield* write(
        providerThreadUpdatedEvent(
          "event:ownership:s-node-only-before-node",
          provider(nodeProviderS, null, 9, { ownerNodeId: ownerNodeN }),
          at(9),
          threadC,
        ),
      );
      yield* expectState({
        step: "S arrives before its node",
        active: { [threadB]: nodeProviderS, [threadA]: providerR },
        evidenceOwners: { [nodeProviderS]: null },
        changes: [change(threadA, s6, s2), change(threadB, s4, s2), unrelated],
        revisions: {
          [threadA]: rev(s5, s6),
          [threadB]: rev(s7),
          [threadC]: rev(s8),
          [threadU]: rev(su),
        },
      });

      const lateNode = nodeUpdatedEvent(
        "event:ownership:late-node-n-in-a",
        makeNode(threadA, ownerNodeN, at(10)),
      );
      const s9 = yield* write(lateNode);
      const resolved = yield* expectState({
        step: "late owner node places S in A",
        active: { [threadA]: providerR, [threadB]: null, [threadU]: providerU },
        evidenceOwners: { [nodeProviderS]: threadA },
        changes: [change(threadA, s9, s2), change(threadB, s9, s9), unrelated],
        revisions: { [threadA]: rev(s9), [threadB]: rev(s9), [threadU]: rev(su) },
      });
      assert.deepEqual(
        yield* eventSink.write({
          events: [
            { ...lateNode, id: EventId.make("event:ownership:repeated-node"), occurredAt: at(11) },
          ],
          skipUnchangedNode: true,
        }),
        [],
      );
      assert.deepEqual(yield* readState, resolved);

      const s10 = yield* write(
        providerThreadUpdatedEvent(
          "event:ownership:t-to-b",
          provider(providerT, threadB, 11, { firstRunOrdinal: 4, lastRunOrdinal: 4 }),
        ),
      );
      yield* expectState({
        step: "B selects T",
        active: { [threadB]: providerT },
        evidenceOwners: { [providerT]: threadB },
        changes: [change(threadA, s9, s2), change(threadB, s10, s9), unrelated],
        revisions: { [threadA]: rev(s9), [threadB]: rev(s10), [threadU]: rev(su) },
      });

      // A stale snapshot naming P, now owned by A, keeps B's valid selection and applies the rest.
      const staleTitle = "Renamed by a stale snapshot";
      const s11 = yield* write(
        snapshotEvent(
          "event:ownership:stale-b-snapshot-names-p",
          makeThread(threadB, start, {
            title: staleTitle,
            activeProviderThreadId: providerP,
            updatedAt: at(12),
          }),
          threadC,
        ),
      );
      const final = yield* expectState({
        step: "stale foreign snapshot",
        active: {
          [threadA]: providerR,
          [threadB]: providerT,
          [threadC]: null,
          [threadU]: providerU,
        },
        evidenceOwners: {
          [providerP]: threadA,
          [placeholderQ]: threadB,
          [providerR]: threadA,
          [nodeProviderS]: threadA,
          [providerT]: threadB,
          [providerU]: threadU,
        },
        changes: [change(threadA, s9, s2), change(threadB, s11, s11), unrelated],
        revisions: {
          [threadA]: rev(s9),
          [threadB]: rev(s11),
          [threadC]: rev(s11),
          [threadU]: rev(su),
        },
      });
      const rowB = final.threadRows.find((row) => row.thread_id === threadB);
      assert.equal((yield* decodeThread(rowB!.payload_json)).title, staleTitle);
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      const window = { afterSequence: s10, throughSequence: s11, limit: 4 };
      const page = yield* events.readProjectChanges({ ...window, projectId: projectOf(threadB) });
      assert.deepEqual(
        page.items.map((item) => item.threadId),
        [threadB],
        "a snapshot cannot grant its target project visibility of the source stream",
      );
      assert.deepEqual(
        yield* events.readScopeChanges({
          ...window,
          projectId: projectOf(threadC),
          threadId: threadC,
        }),
        [{ sequence: s11, subject: "thread", eventType: "thread.invalidated", entityId: null }],
      );

      // Replaying the same log from empty projections and invalidations reproduces every row.
      yield* sql`DELETE FROM orchestration_v2_execution_evidence_changes`;
      const rebuilt = yield* replay.rebuild;
      assert.isTrue(rebuilt.valid);
      assert.deepEqual(yield* readState, final);
    }).pipe(Effect.provide(layerTest)),
);

const layerHost = Layer.mergeAll(
  RuntimeLayer.layerEventSink,
  RuntimeLayer.layerEventInfrastructure,
  RuntimeLayer.layerProjectionMaintenanceProvided,
).pipe(
  Layer.provide(FeatureHostLayers.layerEvents),
  Layer.provide(PeekabooAccess.layerTest(undefined)),
  Layer.provideMerge(layerDatabase),
  Layer.provide(NodeCrypto.layer),
  Layer.provide(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:ownership")),
    }),
  ),
);

it.effect(
  "publishes both owners only after the host event, evidence and erasure commit together",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      yield* sink.write({
        events: threads.map((id) => threadCreatedEvent(`host:create:${id}`, makeThread(id, start))),
      });
      const before = yield* write(
        providerThreadUpdatedEvent("host:initial", provider(providerP, threadA, 1)),
      );
      const previous = yield* readState;
      const core = sql<{
        thread_id: string;
        revision: number;
      }>`SELECT thread_id, revision FROM plugin_domain_core_revisions ORDER BY thread_id`;
      const previousCore = yield* core;
      assert.deepEqual(
        previousCore.map((row) => row.thread_id),
        [...threads],
      );
      const erased = sql`SELECT thread_id FROM plugin_context_erased_threads`;
      const waiting = yield* Effect.forEach([threadA, threadB, threadU], (id) =>
        Effect.forkChild(
          events.awaitProjectChange({ projectId: projectOf(id), afterSequence: before }),
          { startImmediately: true },
        ),
      );
      const change = providerThreadUpdatedEvent(
        "host:transfer",
        provider(providerP, threadB, 2),
        at(2),
        threadC,
      );
      const deletion = {
        ...threadCreatedEvent(
          "host:delete",
          makeThread(threadC, start, { deletedAt: at(3) }),
          at(3),
        ),
        type: "thread.deleted" as const,
      };
      const commit = sink.write({ events: [change, deletion] });
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* commit;
            assert.deepEqual(yield* erased, [{ thread_id: threadC }]);
            assert.isNull((yield* readState).threadRows[0]?.active_provider_thread_id);
            return yield* Effect.fail("rollback");
          }),
        )
        .pipe(Effect.flip);
      assert.deepEqual(yield* readState, previous);
      assert.deepEqual(yield* core, previousCore);
      assert.deepEqual(yield* erased, []);
      yield* Effect.yieldNow;
      assert.isTrue(
        waiting.every((waiter) => waiter.pollUnsafe() === undefined),
        "no rollback wakeups",
      );
      const [stored] = yield* sql.withTransaction(commit);
      assert.deepEqual(yield* erased, [{ thread_id: threadC }]);
      const nextCore = yield* core;
      assert.deepEqual(
        nextCore,
        previousCore.map((row) => ({
          ...row,
          revision: row.revision + (row.thread_id === threadU ? 0 : 1),
        })),
      );
      for (const [index, id] of [threadA, threadB].entries()) {
        assert.equal(yield* Fiber.join(waiting[index]!), "changed");
        const page = yield* events.readProjectChanges({
          projectId: projectOf(id),
          afterSequence: before,
          throughSequence: stored!.sequence,
          limit: 4,
        });
        assert.deepEqual(
          page.items.map((item) => item.threadId),
          [id],
        );
      }
      assert.isUndefined(waiting[2]!.pollUnsafe());

      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      yield* maintenance.pruneEventStore();
      const head = yield* events.latestApplicationSequence;
      const execution = yield* Effect.forkChild(
        events.awaitProjectChange({
          projectId: projectOf(threadU),
          afterSequence: head,
          execution: {
            prunedThrough: yield* events.prunedThroughSequence,
            coveredAfter: yield* events.executionEvidenceCoveredAfter,
          },
        }),
        { startImmediately: true },
      );
      yield* TestClock.adjust("1 day");
      assert.isUndefined(execution.pollUnsafe());
      yield* maintenance.pruneEventStore();
      assert.equal(yield* Fiber.join(execution), "changed");
      assert.equal(yield* events.prunedThroughSequence, head);
    }).pipe(Effect.provide(layerHost)),
);

it.effect(
  "detaching a direct provider to a node clears selection even when the node arrives later in the same thread",
  () =>
    Effect.gen(function* () {
      yield* write(threadCreatedEvent("node:create", makeThread(threadA, start)));
      yield* write(providerThreadUpdatedEvent("node:direct", provider(providerP, threadA, 1)));
      const detached = yield* write(
        providerThreadUpdatedEvent(
          "node:detached",
          provider(providerP, null, 2, { ownerNodeId: ownerNodeN }),
          at(2),
          threadC,
        ),
      );
      const state = yield* readState;
      assert.isNull(state.threadRows[0]!.active_provider_thread_id);
      assert.deepEqual(state.revisions[threadA], { thread: detached, execution: detached });
      yield* write(nodeUpdatedEvent("node:arrival", makeNode(threadA, ownerNodeN, at(3))));
      yield* write(
        snapshotEvent(
          "node:stale",
          makeThread(threadA, start, { activeProviderThreadId: providerP }),
        ),
      );
      const resolved = yield* readState;
      assert.equal(resolved.providerRows[0]!.evidence_owner_thread_id, threadA);
      assert.isNull(resolved.threadRows[0]!.active_provider_thread_id);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "invalidates incoming and departing execution records without exposing them to metadata readers",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: threads.map((id) =>
          threadCreatedEvent(`items:create:${id}`, makeThread(id, start)),
        ),
      });
      const node = (id: ThreadId, second: number) => ({
        ...nodeUpdatedEvent(`items:node:${second}`, makeNode(id, ownerNodeN, at(second))),
        threadId: threadC,
      });
      const initial = yield* readState;
      const first = yield* write(node(threadA, 1));
      assert.equal((yield* readState).revisions[threadA]!.execution, first);
      const moved = yield* write(node(threadB, 2));
      const state = yield* readState;
      for (const id of [threadA, threadB]) {
        assert.deepEqual(state.revisions[id], {
          thread: initial.revisions[id]!.thread,
          execution: moved,
        });
      }
      const request = (threadId: ThreadId, second: number) => ({
        id: EventId.make(`items:request:${second}`),
        type: "runtime-request.updated" as const,
        threadId,
        nodeId: ownerNodeN,
        occurredAt: at(second),
        payload: {
          id: RuntimeRequestId.make("request:items"),
          nodeId: ownerNodeN,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input" as const,
          status: "pending" as const,
          responseCapability: { type: "message" as const },
          createdAt: start,
          resolvedAt: null,
        },
      });
      const requested = yield* write(request(threadB, 3));
      const transferred = yield* write(request(threadA, 4));
      assert.deepEqual((yield* readState).revisions[threadB], {
        thread: requested,
        execution: transferred,
      });
      const messageId = MessageId.make("message:transfer");
      yield* write(messageUpdatedEvent("items:message", makeMessage(threadB, messageId, at(5))));
      const changed = yield* write({
        ...messageUpdatedEvent(
          "items:stream",
          makeMessage(threadA, messageId, at(6), { streaming: true, text: "fresh" }),
        ),
        threadId: threadC,
      });
      const messages = yield* readState;
      for (const id of [threadA, threadB]) {
        assert.deepEqual(messages.revisions[id], { thread: changed, execution: changed });
      }
      const sql = yield* SqlClient.SqlClient;
      assert.deepEqual(
        yield* sql`SELECT thread_id, json_extract(payload_json,'$.text') AS text FROM orchestration_v2_projection_messages`,
        [{ thread_id: threadA, text: "fresh" }],
      );
      assert.deepEqual(messages.revisions[threadU], initial.revisions[threadU]);
    }).pipe(Effect.provide(layerTest)),
);
