import { assert, it } from "effect-rstest";
import { ProjectId, ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  makeProviderThread,
  providerThreadUpdatedEvent,
  makeThread,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";

const { layerDatabase, layerEventSink } = makePersistenceLayers();
const layerEvents = OrchestrationEventStore.layer.pipe(Layer.provideMerge(layerDatabase));
const layer = Layer.mergeAll(
  layerEvents,
  layerEventSink,
  ProjectionMaintenance.layerFromEventStore.pipe(Layer.provide(layerEvents)),
);

const p1 = ProjectId.make("evidence-prune:p1");
const p2 = ProjectId.make("evidence-prune:p2");
const p3 = ProjectId.make("evidence-prune:p3");
const threadId = ThreadId.make("evidence-prune:moving");

const writeThread = Effect.fn("test.writeThread")(function* (
  eventKey: string,
  type: "thread.created" | "thread.metadata-updated" | "thread.pinned" | "thread.deleted",
  thread: OrchestrationV2AppThread,
) {
  const sink = yield* EventSink.EventSinkV2;
  const { type: _, ...event } = threadCreatedEvent(eventKey, thread, thread.updatedAt);
  const [stored] = yield* sink.write({ events: [{ ...event, type }] });
  return stored!.sequence;
});

const remainingSequences = Effect.fn("test.remainingSequences")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly sequence: number }>`
    SELECT sequence FROM orchestration_events WHERE stream_id = ${threadId} ORDER BY sequence
  `;
  return rows.map((row) => row.sequence);
});

it.effect.each([false, true])(
  "retains the owner at each replay boundary and wakes execution readers (offline=%s)",
  (offline) =>
    Effect.gen(function* () {
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const prune = () => maintenance.pruneEventStore(Effect.void, { offline });
      const thread = makeThread(threadId, yield* DateTime.now, { projectId: p1 });
      const created = yield* writeThread("evidence:create", "thread.created", thread);
      yield* writeThread("evidence:pin", "thread.pinned", thread);
      const moved = yield* writeThread("evidence:move", "thread.metadata-updated", {
        ...thread,
        projectId: p2,
      });
      const movedFloor = yield* writeThread("evidence:p2-pin", "thread.pinned", {
        ...thread,
        projectId: p2,
      });
      yield* prune();

      const returned = yield* writeThread("evidence:return", "thread.metadata-updated", thread);
      const returnedFloor = yield* writeThread("evidence:p1-pin", "thread.pinned", thread);
      yield* TestClock.adjust("1 day");

      // At the head, an execution reader still needs new floors when pruning advances.
      const waiter = yield* Effect.forkChild(
        events.awaitProjectChange({
          projectId: p1,
          afterSequence: returnedFloor,
          execution: {
            prunedThrough: yield* events.prunedThroughSequence,
            coveredAfter: yield* events.executionEvidenceCoveredAfter,
          },
        }),
        { startImmediately: true },
      );
      assert.isUndefined(waiter.pollUnsafe());
      assert.equal((yield* prune()).deletedEventCount, 2);
      assert.equal(yield* Fiber.join(waiter), "changed");
      assert.equal(yield* events.prunedThroughSequence, movedFloor);
      assert.equal(yield* events.latestApplicationSequence, returnedFloor);
      assert.deepEqual(yield* remainingSequences(), [created, moved, returned, returnedFloor]);

      for (const [projectId, membership] of [
        [p1, "present"],
        [p2, "removed"],
      ] as const) {
        const page = yield* events.readProjectChanges({
          projectId,
          afterSequence: movedFloor,
          throughSequence: returned,
          limit: 10,
        });
        assert.isFalse(page.resync);
        assert.deepEqual(page.items, [
          {
            sequence: returned,
            subject: "thread",
            eventType: "thread.metadata-updated",
            threadId,
            membership,
          },
        ]);
      }

      yield* TestClock.adjust("1 day");
      yield* prune();
      assert.equal(yield* events.prunedThroughSequence, returnedFloor);
      assert.deepEqual(yield* remainingSequences(), [created, returnedFloor]);
    }).pipe(Effect.provide(Layer.fresh(layer))),
);

it.effect.each([false, true])(
  "reports the previous project after pruning between two thread moves (offline=%s)",
  (offline) =>
    Effect.gen(function* () {
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const prune = () => maintenance.pruneEventStore(Effect.void, { offline });
      const thread = makeThread(threadId, yield* DateTime.now, { projectId: p1 });
      yield* writeThread("moves:create", "thread.created", thread);
      yield* writeThread("moves:to-p2", "thread.metadata-updated", { ...thread, projectId: p2 });
      const floor = yield* writeThread("moves:pin", "thread.pinned", { ...thread, projectId: p2 });
      yield* prune();
      yield* TestClock.adjust("1 day");
      yield* prune();
      assert.equal(yield* events.prunedThroughSequence, floor);

      const toP3 = yield* writeThread("moves:to-p3", "thread.metadata-updated", {
        ...thread,
        projectId: p3,
      });
      const membership = Effect.fn("test.membership")(function* (projectId: ProjectId) {
        const page = yield* events.readProjectChanges({
          projectId,
          afterSequence: floor,
          throughSequence: toP3,
          limit: 10,
          includeExecutionInvalidations: true,
        });
        assert.isFalse(page.resync);
        return page.items.map((item) => item.membership);
      });
      assert.deepEqual(yield* membership(p2), ["removed"]);
      assert.deepEqual(yield* membership(p1), []);
      assert.deepEqual(yield* membership(p3), ["present"]);
    }).pipe(Effect.provide(Layer.fresh(layer))),
);

it.effect.each([false, true])(
  "resyncs across a legacy ownership gap and retains the first recovered owner (offline=%s)",
  (offline) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const prune = () => maintenance.pruneEventStore(Effect.void, { offline });
      const now = yield* DateTime.now;
      const thread = makeThread(threadId, now, { projectId: p1 });
      const inP2 = { ...thread, projectId: p2 };
      const created = yield* writeThread("evidence:create", "thread.created", thread);
      const lost = yield* writeThread("evidence:lost-move", "thread.metadata-updated", inP2);
      yield* sql`DELETE FROM orchestration_events WHERE sequence = ${lost}`;
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata
          (projection_name, schema_version, last_sequence, updated_at)
        VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 1, ${lost}, ${DateTime.formatIso(now)})
      `;

      const returned = yield* writeThread("evidence:return", "thread.metadata-updated", thread);
      const floor = yield* writeThread("evidence:pin", "thread.pinned", thread);
      yield* prune();
      assert.isTrue(
        (yield* events.readProjectChanges({
          projectId: p2,
          afterSequence: lost,
          throughSequence: returned,
          limit: 10,
        })).resync,
      );

      const movedAgain = yield* writeThread("evidence:move-again", "thread.metadata-updated", inP2);
      yield* TestClock.adjust("1 day");
      yield* prune();
      assert.deepEqual(yield* remainingSequences(), [created, returned, movedAgain]);
      const page = yield* events.readProjectChanges({
        projectId: p1,
        afterSequence: floor,
        throughSequence: movedAgain,
        limit: 10,
      });
      assert.isFalse(page.resync);
      assert.deepEqual(
        page.items.map((item) => item.membership),
        ["removed"],
      );
    }).pipe(Effect.provide(Layer.fresh(layer))),
);

it.effect.each([false, true])(
  "removes deliveries belonging to deleted threads (offline=%s)",
  (offline) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = yield* DateTime.now;
      const deleted = makeThread(ThreadId.make("evidence-prune:deleted"), now, { projectId: p1 });
      const active = makeThread(ThreadId.make("evidence-prune:active"), now, { projectId: p1 });
      for (const thread of [deleted, active]) {
        yield* writeThread(`evidence:create:${thread.id}`, "thread.created", thread);
        yield* sql`
          INSERT INTO plugin_context_deliveries (
            delivery_id, request_key, environment_id, project_id, thread_id, request_json,
            plan_json, plan_digest, status, created_at, updated_at
          ) VALUES (
            ${thread.id}, ${thread.id}, 'local', ${p1}, ${thread.id}, '{"prompt":"private prompt"}',
            '[{"items":[{"text":"private context"}]}]', 'digest', 'accepted',
            ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}
          )
        `;
      }
      yield* writeThread("evidence:delete", "thread.deleted", { ...deleted, deletedAt: now });
      yield* maintenance.pruneEventStore(Effect.void, { offline });
      assert.deepEqual(yield* sql`SELECT thread_id FROM plugin_context_deliveries`, [
        { thread_id: active.id },
      ]);
    }).pipe(Effect.provide(Layer.fresh(layer))),
);

it.effect("repairs an offline database without the federation tables and index", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const prune = () => maintenance.pruneEventStore(Effect.void, { offline: true });
    const now = yield* DateTime.now;
    const moving = makeThread(threadId, now, { projectId: p1 });
    const deleted = makeThread(ThreadId.make("evidence-prune:deleted"), now, { projectId: p1 });
    const created = yield* writeThread("evidence:create", "thread.created", moving);
    yield* writeThread("evidence:pin-base", "thread.pinned", moving);
    const inP2 = { ...moving, projectId: p2 };
    const moved = yield* writeThread("evidence:move", "thread.metadata-updated", inP2);
    yield* writeThread("evidence:create-deleted", "thread.created", deleted);
    yield* writeThread("evidence:delete", "thread.deleted", { ...deleted, deletedAt: now });
    const head = yield* writeThread("evidence:pin", "thread.pinned", inP2);

    yield* sql`DROP TABLE plugin_context_deliveries`;
    yield* sql`DROP INDEX idx_orchestration_events_thread_project_evidence`;
    yield* prune();
    yield* TestClock.adjust("1 day");
    const result = yield* prune();
    assert.isAbove(result.deletedEventCount, 0);
    assert.deepEqual(yield* remainingSequences(), [created, moved, head]);
  }).pipe(Effect.provide(Layer.fresh(layer))),
);

it.effect.each([false, true])(
  "preserves cross-project invalidations when the source stream is purged (offline=%s)",
  (offline) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sink = yield* EventSink.EventSinkV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = yield* DateTime.now;
      const source = makeThread(threadId, now, { projectId: p2 });
      const owner = makeThread(ThreadId.make("evidence-prune:owner"), now, { projectId: p1 });
      yield* writeThread("source:create", "thread.created", source);
      const before = yield* writeThread("owner:create", "thread.created", owner);
      const provider = makeProviderThread(owner.id, ProviderThreadId.make("provider:source"), now);
      const [assigned] = yield* sink.write({
        events: [providerThreadUpdatedEvent("source:provider", provider, now, source.id)],
      });
      const deleted = yield* writeThread("source:delete", "thread.deleted", {
        ...source,
        deletedAt: now,
      });
      yield* maintenance.pruneEventStore(Effect.void, { offline });
      assert.deepEqual(
        yield* sql`SELECT sequence FROM orchestration_events WHERE event_id = 'source:provider'`,
        [],
      );
      for (const execution of [false, true]) {
        const input = {
          projectId: p1,
          afterSequence: before,
          throughSequence: deleted,
          limit: 5,
          ...(execution ? { includeExecutionInvalidations: true as const } : {}),
        };
        const page = yield* events.readProjectChanges(input);
        assert.deepEqual(
          page.items.map((item) => [item.threadId, item.sequence]),
          [[owner.id, assigned!.sequence]],
        );
        const changes = yield* events.readScopeChanges({ ...input, threadId: owner.id });
        assert.deepEqual(
          changes.map((change) => change.sequence),
          [assigned!.sequence],
        );
        assert.equal(
          yield* events.awaitProjectChange({
            projectId: p1,
            afterSequence: before,
            ...(execution ? { execution: { prunedThrough: 0, coveredAfter: 0 } } : {}),
          }),
          "changed",
        );
      }
    }).pipe(Effect.provide(Layer.fresh(layer))),
);

it.effect("a rolled-back prune does not wake a parked project at the current head", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const head = yield* writeThread(
      "floor:create",
      "thread.created",
      makeThread(threadId, yield* DateTime.now, { projectId: p1 }),
    );
    const prune = maintenance.pruneEventStore();
    yield* prune;
    yield* TestClock.adjust("1 day");
    const waiter = yield* Effect.forkChild(
      events.awaitProjectChange({
        projectId: p1,
        afterSequence: head,
        execution: { prunedThrough: 0, coveredAfter: 0 },
      }),
      { startImmediately: true },
    );
    yield* sql
      .withTransaction(prune.pipe(Effect.andThen(Effect.fail("rollback"))))
      .pipe(Effect.flip);
    assert.equal(yield* events.prunedThroughSequence, 0);
    assert.isUndefined(waiter.pollUnsafe());
    yield* prune;
    assert.equal(yield* Fiber.join(waiter), "changed");
    assert.equal(yield* events.prunedThroughSequence, head);
  }).pipe(Effect.provide(Layer.fresh(layer))),
);

it.effect.each([false, true])(
  "resyncs a former project if deletion purges its removal (offline=%s)",
  (offline) =>
    Effect.gen(function* () {
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const thread = makeThread(threadId, yield* DateTime.now, { projectId: p1 });
      const prior = yield* writeThread("move:create", "thread.created", thread);
      const moved = { ...thread, projectId: p2 };
      yield* writeThread("move:leave", "thread.metadata-updated", moved);
      const deleted = yield* writeThread("move:deleted", "thread.deleted", {
        ...moved,
        deletedAt: yield* DateTime.now,
      });
      yield* maintenance.pruneEventStore(Effect.void, { offline });
      const read = (projectId: ProjectId) =>
        events.readProjectChanges({
          projectId,
          afterSequence: prior,
          throughSequence: deleted,
          limit: 10,
        });
      assert.isTrue((yield* read(p1)).resync);
      assert.equal(
        yield* events.awaitProjectChange({ projectId: p1, afterSequence: prior }),
        "changed",
      );
      assert.isFalse((yield* read(ProjectId.make("unrelated"))).resync);
      assert.deepEqual(
        (yield* read(p2)).items.map((row) => row.membership),
        ["removed"],
      );
    }).pipe(Effect.provide(Layer.fresh(layer))),
);
