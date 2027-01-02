import { assert, describe, it } from "effect-rstest";
import { EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { makeMessage, makeThread, messageUpdatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as OrchestrationEventStore from "./OrchestrationEventStore.ts";
import * as SqlitePersistence from "./Sqlite.ts";

// The project change feed over a fully migrated in-memory database: events are appended through
// the store, projection rows and coalesced invalidations are written as the projection would.
const layer = OrchestrationEventStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const now = DateTime.makeUnsafe("2026-12-18T00:00:00.000Z");
const P = ProjectId.make("project-changes:p");
const Q = ProjectId.make("project-changes:q");
const R = ProjectId.make("project-changes:r");
// Ids sort a < b < c < d < e, the order rows sharing a sequence are paged in.
const [A, B, C, D, E] = ["a", "b", "c", "d", "e"].map((id) =>
  ThreadId.make(`project-changes:thread-${id}`),
) as [ThreadId, ThreadId, ThreadId, ThreadId, ThreadId];

let eventCounter = 0;

const store = OrchestrationEventStore.OrchestrationEventStore;

/** The projection row the change feed joins for current ownership. */
const projectThread = Effect.fn("test.projectThread")(function* (
  threadId: ThreadId,
  projectId: ProjectId,
  deleted = false,
) {
  const sql = yield* SqlClient.SqlClient;
  const deletedAt = deleted ? "2026-12-18T00:00:00.000Z" : null;
  yield* sql`INSERT INTO orchestration_v2_projection_threads
    (thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
     interaction_mode, active_provider_thread_id, created_at, updated_at, archived_at, deleted_at,
     payload_json)
    VALUES (${threadId}, ${projectId}, ${threadId}, 'codex', 'codex', 'full-access', 'default',
      NULL, '2026-12-18', '2026-12-18', NULL, ${deletedAt}, '{}')
    ON CONFLICT(thread_id) DO UPDATE SET project_id = excluded.project_id,
      deleted_at = excluded.deleted_at`;
});

const append = Effect.fn("test.appendThreadEvent")(function* (
  type: "thread.created" | "thread.metadata-updated" | "thread.deleted" | "thread.pinned",
  threadId: ThreadId,
  projectId: ProjectId,
) {
  const events = yield* store;
  const payload = makeThread(threadId, now, {
    projectId,
    ...(type === "thread.deleted" ? { deletedAt: now } : {}),
  });
  const base = {
    id: EventId.make(`project-changes:event:${++eventCounter}`),
    threadId,
    occurredAt: now,
    payload,
  };
  const event: OrchestrationV2DomainEvent =
    type === "thread.created" ? { ...base, type } : { ...base, type };
  const [stored] = yield* events.appendAgentEvents({ events: [event] });
  return stored!;
});

const appendProjectRow = Effect.fn("test.appendProjectRow")(function* (projectId: ProjectId) {
  const sql = yield* SqlClient.SqlClient;
  const id = ++eventCounter;
  const [row] = yield* sql<{ readonly sequence: number }>`INSERT INTO orchestration_events
      (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind,
       payload_json, metadata_json, application_event_version)
    VALUES (${`project-changes:project-event:${id}`}, 'project', ${projectId}, ${id},
      'project.meta-updated', '2026-12-18T00:00:00.000Z', 'server',
      ${JSON.stringify({ projectId, title: "Renamed", updatedAt: "2026-12-18T00:00:00.000Z" })},
      '{}', 1)
    RETURNING sequence`;
  return row!.sequence;
});

/** What the projection writes when an event on another stream changes this thread's evidence. */
const invalidate = Effect.fn("test.invalidate")(function* (
  threadId: ThreadId,
  sequence: number,
  metadataSequence: number | null,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_execution_evidence_changes
      (thread_id, sequence, metadata_sequence)
    VALUES (${threadId}, ${sequence}, ${metadataSequence})
    ON CONFLICT(thread_id) DO UPDATE SET sequence = excluded.sequence,
      metadata_sequence = excluded.metadata_sequence`;
});

const writeMetadata = Effect.fn("test.writeMetadata")(function* (name: string, sequence: number) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_metadata
      (projection_name, schema_version, last_sequence, updated_at)
    VALUES (${name}, 1, ${sequence}, '2026-12-18T00:00:00.000Z')
    ON CONFLICT(projection_name) DO UPDATE SET last_sequence = excluded.last_sequence`;
});

/** Durable prune: the floor first, then the events it covers. */
const pruneThrough = Effect.fn("test.pruneThrough")(function* (sequence: number) {
  const sql = yield* SqlClient.SqlClient;
  yield* writeMetadata(OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH, sequence);
  yield* sql`DELETE FROM orchestration_events WHERE sequence <= ${sequence}`;
});

const commit = Effect.fn("test.commit")(function* (stored: OrchestrationV2StoredEvent) {
  const events = yield* store;
  yield* events.publishCommitted([stored]);
  return stored.sequence;
});

type FeedInput = Parameters<
  OrchestrationEventStore.OrchestrationEventStore["Service"]["readProjectChanges"]
>[0];
type FeedItem = Effect.Success<
  ReturnType<OrchestrationEventStore.OrchestrationEventStore["Service"]["readProjectChanges"]>
>["items"][number];

const tuple = (item: FeedItem): ReadonlyArray<unknown> => [
  item.sequence,
  item.subject,
  item.eventType,
  item.threadId,
  item.membership,
];

/** Pages from a fixed boundary to its end, running `betweenPages` after each non-final page. */
const readAll = Effect.fn("test.readAll")(function* (
  input: Omit<FeedInput, "afterThreadId">,
  betweenPages: Effect.Effect<
    unknown,
    Effect.Error<ReturnType<typeof append>>,
    OrchestrationEventStore.OrchestrationEventStore
  > = Effect.void,
) {
  const events = yield* store;
  const items: Array<FeedItem> = [];
  let cursor: { readonly afterSequence: number; readonly afterThreadId?: string } = {
    afterSequence: input.afterSequence,
  };
  let pages = 0;
  let resync = false;
  while (true) {
    const page = yield* events.readProjectChanges({ ...input, ...cursor });
    pages++;
    items.push(...page.items);
    resync ||= page.resync;
    if (!page.more) {
      assert.equal(page.nextSequence, input.throughSequence);
      assert.isUndefined(page.nextThreadId);
      return { items: items.map(tuple), pages, resync };
    }
    assert.isDefined(page.nextThreadId);
    cursor = { afterSequence: page.nextSequence, afterThreadId: page.nextThreadId! };
    yield* betweenPages;
  }
});

const isPending = (fiber: Fiber.Fiber<unknown, unknown>) =>
  Effect.gen(function* () {
    // A woken waiter resumes ahead of this fiber once it yields.
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;
    return fiber.pollUnsafe() === undefined;
  });

describe("OrchestrationEventStore project changes", () => {
  it.effect(
    "pages a fixed boundary once through rows that share an invalidation source sequence",
    () =>
      Effect.gen(function* () {
        const events = yield* store;
        for (const [threadId, projectId] of [
          [A, P],
          [B, P],
          [C, Q],
          [D, P],
        ] as const) {
          yield* projectThread(threadId, projectId);
        }
        const a = yield* append("thread.created", A, P);
        const b = yield* append("thread.created", B, P);
        yield* append("thread.created", C, Q);
        const d = yield* append("thread.created", D, P);
        const projectSequence = yield* appendProjectRow(P);
        // One event on C's stream changes A and B (metadata and execution) and D (execution only).
        const foreign = yield* append("thread.pinned", C, Q);
        yield* invalidate(A, foreign.sequence, foreign.sequence);
        yield* invalidate(B, foreign.sequence, foreign.sequence);
        yield* invalidate(D, foreign.sequence, null);
        const tail = yield* append("thread.pinned", A, P);
        const throughSequence = tail.sequence;

        const expected = (eventType: string) => [
          [a.sequence, "thread", "thread.created", A, "present"],
          [b.sequence, "thread", "thread.created", B, "present"],
          [d.sequence, "thread", "thread.created", D, "present"],
          [projectSequence, "project", "project.meta-updated", null, "present"],
          [foreign.sequence, "thread", eventType, A, "present"],
          [foreign.sequence, "thread", eventType, B, "present"],
          ...(eventType === "execution-evidence.invalidated"
            ? [[foreign.sequence, "thread", eventType, D, "present"]]
            : []),
          [tail.sequence, "thread", "thread.pinned", A, "present"],
        ];

        // Commits past the boundary while paging stay out of this read.
        const later = append("thread.pinned", B, P);
        for (const execution of [false, true]) {
          for (const limit of [1, 2, 3, 50]) {
            const result = yield* readAll(
              {
                projectId: P,
                afterSequence: 0,
                throughSequence,
                limit,
                ...(execution ? { includeExecutionInvalidations: true as const } : {}),
              },
              later,
            );
            assert.deepEqual(
              result.items,
              expected(execution ? "execution-evidence.invalidated" : "thread.invalidated"),
              `execution=${execution} limit=${limit}`,
            );
            assert.isFalse(result.resync);
            // Q's rows take page slots and are filtered out: one row per page at limit 1.
            if (limit === 1) assert.equal(result.pages, execution ? 10 : 9);
          }
        }

        // A page that ends inside the shared sequence resumes after that row's thread.
        const at = (afterThreadId?: string) =>
          events.readProjectChanges({
            projectId: P,
            afterSequence: afterThreadId === undefined ? projectSequence : foreign.sequence,
            ...(afterThreadId === undefined ? {} : { afterThreadId }),
            throughSequence,
            limit: 1,
          });
        const first = yield* at();
        assert.deepEqual(first.items.map(tuple), [
          [foreign.sequence, "thread", "thread.invalidated", A, "present"],
        ]);
        assert.deepEqual(
          [first.nextSequence, first.nextThreadId, first.more],
          [foreign.sequence, A, true],
        );
        const second = yield* at(A);
        assert.deepEqual(second.items.map(tuple), [
          [foreign.sequence, "thread", "thread.invalidated", B, "present"],
        ]);
        assert.equal(second.nextThreadId, B);
        const third = yield* at(B);
        // C's own event belongs to Q; it still advances the cursor.
        assert.deepEqual(third.items, []);
        assert.deepEqual(
          [third.nextSequence, third.nextThreadId, third.more],
          [foreign.sequence, C, true],
        );
        const last = yield* at(C);
        assert.deepEqual(last.items.map(tuple), [
          [tail.sequence, "thread", "thread.pinned", A, "present"],
        ]);
        assert.deepEqual(
          [last.nextSequence, last.nextThreadId, last.more],
          [throughSequence, undefined, false],
        );
      }).pipe(Effect.provide(Layer.fresh(layer))),
  );

  it.effect(
    "reports saved progress beyond an already-consumed durable cursor, not in shell replay",
    () =>
      Effect.gen(function* () {
        const events = yield* store;
        const sql = yield* SqlClient.SqlClient;
        events.recent.live = true;
        events.nameProgressChanges();
        yield* projectThread(A, P);
        yield* events.publishCommitted([yield* append("thread.created", A, P)]);
        const message = makeMessage(A, MessageId.make("project-changes:message"), now);
        const first = events.recent.head + 1;
        const progress = [
          { sequence: first, commandId: null, event: messageUpdatedEvent("progress-1", message) },
          {
            sequence: first + 1,
            commandId: null,
            event: messageUpdatedEvent("progress-2", message),
          },
        ];
        yield* events.publishCommitted(progress);
        const unrelated = yield* events.appendAgentEvents({
          events: [
            {
              id: EventId.make("project-changes:unrelated"),
              threadId: B,
              occurredAt: now,
              type: "thread.created",
              payload: makeThread(B, now, { projectId: Q }),
            },
          ],
          firstSequence: first + 2,
        });
        yield* events.publishCommitted(unrelated);
        const afterSequence = yield* events.latestEvidenceSequence;
        const applicationHead = yield* events.latestApplicationSequence;
        assert.equal(afterSequence, applicationHead);
        const watch = yield* events
          .awaitProjectChange({
            projectId: P,
            afterSequence,
            execution: {
              prunedThrough: 0,
              coveredAfter: yield* events.executionEvidenceCoveredAfter,
            },
          })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* sql.withTransaction(
          events.recordProgressChanges(
            events.recent.reserveSequence(events.recent.allocationHead + 1),
            progress.slice(1),
          ),
        );
        assert.equal(yield* Fiber.join(watch), "changed");
        const throughSequence = yield* events.latestEvidenceSequence;
        assert.isAbove(throughSequence, afterSequence);
        for (const execution of [{ includeExecutionInvalidations: true }, {}] as const) {
          const page = yield* events.readProjectChanges({
            projectId: P,
            afterSequence,
            throughSequence,
            ...execution,
            limit: 10,
          });
          assert.deepEqual(
            page.items.map(({ sequence, threadId, eventType }) => ({
              sequence,
              threadId,
              eventType,
            })),
            [{ sequence: throughSequence, threadId: A, eventType: "message.updated" }],
          );
        }
        assert.equal(yield* events.latestApplicationSequence, applicationHead);
        assert.deepEqual(events.recent.all(first - 1, applicationHead), [
          ...progress,
          ...unrelated,
        ]);
        assert.equal(events.recent.shellRejectedThrough, -1);
      }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layer))),
  );

  it.effect("wakes workers of every version, and of owners a save changed without a name", () =>
    Effect.gen(function* () {
      const events = yield* store;
      const sql = yield* SqlClient.SqlClient;
      events.nameProgressChanges();
      yield* projectThread(A, P);
      yield* projectThread(B, Q);
      yield* append("thread.created", A, P);
      const afterSequence = yield* events.latestEvidenceSequence;
      const execution = {
        prunedThrough: 0,
        coveredAfter: yield* events.executionEvidenceCoveredAfter,
      };
      const wait = (input: { projectId: typeof P; execution?: typeof execution }) =>
        events
          .awaitProjectChange({ afterSequence, ...input })
          .pipe(Effect.forkScoped({ startImmediately: true }));
      const waiting = [
        yield* wait({ projectId: P }),
        yield* wait({ projectId: P, execution }),
        yield* wait({ projectId: Q, execution }),
      ];
      const message = makeMessage(A, MessageId.make("project-changes:owner"), now);
      const revision = events.recent.reserveSequence(afterSequence + 1);
      yield* sql.withTransaction(
        Effect.gen(function* () {
          // A node that moves a provider thread marks the other thread's owner at this position.
          yield* sql`INSERT INTO orchestration_v2_execution_evidence_changes (thread_id, sequence)
            VALUES (${B}, ${revision})`;
          yield* events.recordProgressChanges(revision, [
            { sequence: 1, commandId: null, event: messageUpdatedEvent("owner", message) },
          ]);
        }),
      );
      for (const fiber of waiting)
        assert.equal(
          yield* Fiber.join(fiber).pipe(Effect.timeout("2 seconds"), TestClock.withLive),
          "changed",
        );
    }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layer))),
  );

  it.effect("reports removed membership to the old owner after moves and deletes", () =>
    Effect.gen(function* () {
      yield* projectThread(A, P);
      yield* projectThread(B, P);
      yield* projectThread(C, Q);
      const aCreated = yield* append("thread.created", A, P);
      const bCreated = yield* append("thread.created", B, P);
      const cCreated = yield* append("thread.created", C, Q);

      yield* projectThread(A, Q);
      const aMoved = yield* append("thread.metadata-updated", A, Q);
      yield* projectThread(B, P, true);
      const bDeleted = yield* append("thread.deleted", B, P);
      yield* projectThread(C, P);
      const cMoved = yield* append("thread.metadata-updated", C, P);
      const throughSequence = cMoved.sequence;

      const read = (projectId: ProjectId, afterSequence: number) =>
        readAll({ projectId, afterSequence, throughSequence, limit: 2 });

      // An incremental reader sees A leave, B deleted and C arrive.
      const incremental = yield* read(P, cCreated.sequence);
      assert.deepEqual(incremental.items, [
        [aMoved.sequence, "thread", "thread.metadata-updated", A, "removed"],
        [bDeleted.sequence, "thread", "thread.deleted", B, "removed"],
        [cMoved.sequence, "thread", "thread.metadata-updated", C, "present"],
      ]);
      assert.isFalse(incremental.resync);
      assert.deepEqual((yield* read(Q, cCreated.sequence)).items, [
        [aMoved.sequence, "thread", "thread.metadata-updated", A, "present"],
        [cMoved.sequence, "thread", "thread.metadata-updated", C, "removed"],
      ]);

      // Membership is the thread's current ownership, whichever event is read.
      assert.deepEqual((yield* read(P, 0)).items, [
        [aCreated.sequence, "thread", "thread.created", A, "removed"],
        [bCreated.sequence, "thread", "thread.created", B, "removed"],
        [cCreated.sequence, "thread", "thread.created", C, "present"],
        ...incremental.items,
      ]);
      // An unrelated project sees none of it.
      assert.deepEqual((yield* read(R, 0)).items, []);
    }).pipe(Effect.provide(Layer.fresh(layer))),
  );

  it.effect("asks every project to resync when a move's previous owner was pruned", () =>
    Effect.gen(function* () {
      const events = yield* store;
      yield* projectThread(A, P);
      yield* projectThread(B, P);
      yield* projectThread(E, P);
      yield* append("thread.created", A, P);
      yield* append("thread.created", E, P);
      const floor = (yield* append("thread.pinned", A, P)).sequence;
      const bCreated = yield* append("thread.created", B, P);
      yield* pruneThrough(floor);

      // A's creation in P is gone, so P cannot tell that A left it.
      yield* projectThread(A, Q);
      const aMoved = yield* append("thread.metadata-updated", A, Q);
      const read = (projectId: ProjectId, afterSequence: number, throughSequence: number) =>
        readAll({ projectId, afterSequence, throughSequence, limit: 10 });
      const forP = yield* read(P, bCreated.sequence, aMoved.sequence);
      assert.deepEqual(forP.items, []);
      assert.isTrue(forP.resync);
      const forR = yield* read(R, bCreated.sequence, aMoved.sequence);
      assert.deepEqual(forR.items, []);
      assert.isTrue(forR.resync);
      const forQ = yield* read(Q, bCreated.sequence, aMoved.sequence);
      assert.deepEqual(forQ.items, [
        [aMoved.sequence, "thread", "thread.metadata-updated", A, "present"],
      ]);
      assert.isTrue(forQ.resync);
      assert.equal(
        yield* events.awaitProjectChange({ projectId: R, afterSequence: bCreated.sequence }),
        "changed",
      );

      // B's creation is retained, so its rename names its previous owner.
      const bRenamed = yield* append("thread.metadata-updated", B, P);
      const renamed = yield* read(P, aMoved.sequence, bRenamed.sequence);
      assert.deepEqual(renamed.items, [
        [bRenamed.sequence, "thread", "thread.metadata-updated", B, "present"],
      ]);
      assert.isFalse(renamed.resync);

      // Live: a known-owner change leaves R parked; an unknown-owner move wakes it.
      const waiter = yield* Effect.forkChild(
        events.awaitProjectChange({ projectId: R, afterSequence: bRenamed.sequence }),
      );
      assert.isTrue(yield* isPending(waiter));
      yield* commit(yield* append("thread.pinned", B, P));
      assert.isTrue(yield* isPending(waiter));
      yield* projectThread(E, Q);
      yield* commit(yield* append("thread.metadata-updated", E, Q));
      assert.equal(yield* Fiber.join(waiter), "changed");
    }).pipe(Effect.provide(Layer.fresh(layer))),
  );

  it.effect("returns ahead, changed and stale, and routes live commits by project", () =>
    Effect.gen(function* () {
      const events = yield* store;
      yield* projectThread(A, P);
      yield* projectThread(C, Q);
      const aCreated = yield* append("thread.created", A, P);
      const head = (yield* append("thread.created", C, Q)).sequence;

      assert.equal(
        yield* events.awaitProjectChange({ projectId: P, afterSequence: head + 1 }),
        "ahead",
      );
      assert.equal(yield* events.awaitProjectChange({ projectId: P, afterSequence: 0 }), "changed");

      // Only Q changed after A's creation, so P waits for a commit of its own.
      const behind = yield* Effect.forkChild(
        events.awaitProjectChange({ projectId: P, afterSequence: aCreated.sequence }),
      );
      assert.isTrue(yield* isPending(behind));
      yield* commit(yield* append("thread.pinned", C, Q));
      assert.isTrue(yield* isPending(behind));
      const aPinned = yield* commit(yield* append("thread.pinned", A, P));
      assert.equal(yield* Fiber.join(behind), "changed");

      // Execution positions are stale when either floor moved or the cursor precedes coverage.
      const prunedThrough = yield* events.prunedThroughSequence;
      const coveredAfter = yield* events.executionEvidenceCoveredAfter;
      const executionAt = (afterSequence: number, floors = { prunedThrough, coveredAfter }) =>
        events.awaitProjectChange({ projectId: P, afterSequence, execution: floors });
      assert.equal(
        yield* executionAt(aPinned, { prunedThrough: prunedThrough + 1, coveredAfter }),
        "stale",
      );
      assert.equal(
        yield* executionAt(aPinned, { prunedThrough, coveredAfter: coveredAfter + 1 }),
        "stale",
      );
      yield* writeMetadata("execution-evidence-covered-after", aCreated.sequence);
      assert.equal(
        yield* executionAt(aCreated.sequence - 1, {
          prunedThrough,
          coveredAfter: aCreated.sequence,
        }),
        "stale",
      );
      const floors = { prunedThrough, coveredAfter: aCreated.sequence };
      assert.equal(yield* executionAt(aPinned + 1, floors), "ahead");

      // An execution-only invalidation from Q's stream wakes P's execution reader, not its
      // thread reader.
      const execution = yield* Effect.forkChild(executionAt(aPinned, floors));
      const thread = yield* Effect.forkChild(
        events.awaitProjectChange({ projectId: P, afterSequence: aPinned }),
      );
      assert.isTrue(yield* isPending(execution));
      assert.isTrue(yield* isPending(thread));
      const foreign = yield* append("thread.pinned", C, Q);
      yield* invalidate(A, foreign.sequence, null);
      yield* commit(foreign);
      assert.equal(yield* Fiber.join(execution), "changed");
      assert.isTrue(yield* isPending(thread));
      assert.deepEqual(
        (yield* events.readProjectChanges({
          projectId: P,
          afterSequence: aPinned,
          throughSequence: foreign.sequence,
          limit: 10,
          includeExecutionInvalidations: true,
        })).items.map(tuple),
        [[foreign.sequence, "thread", "execution-evidence.invalidated", A, "present"]],
      );

      // A durable prune past the cursor wakes the thread reader; the old execution floors are
      // stale afterwards and a cursor under the floor reports a change.
      const parkedExecution = yield* Effect.forkChild(executionAt(foreign.sequence, floors));
      assert.isTrue(yield* isPending(parkedExecution));
      yield* pruneThrough(foreign.sequence);
      yield* events.publishPrune(foreign.sequence);
      assert.equal(yield* Fiber.join(thread), "changed");
      assert.equal(yield* Fiber.join(parkedExecution), "changed");
      assert.equal(yield* executionAt(foreign.sequence, floors), "stale");
      assert.equal(
        yield* events.awaitProjectChange({ projectId: P, afterSequence: aPinned }),
        "changed",
      );
    }).pipe(Effect.provide(Layer.fresh(layer))),
  );

  it.effect("does not miss a commit that lands between registration and the SQLite check", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const events = yield* store;
      yield* projectThread(A, P);
      const head = (yield* append("thread.created", A, P)).sequence;

      const inserted = yield* Deferred.make<number>();
      const release = yield* Deferred.make<void>();
      const writer = yield* Effect.forkChild(
        sql.withTransaction(
          Effect.gen(function* () {
            const stored = yield* append("thread.pinned", A, P);
            yield* Deferred.succeed(inserted, stored.sequence);
            yield* Deferred.await(release);
          }),
        ),
      );
      const committed = yield* Deferred.await(inserted);

      // The waiter registers at once, then its SQLite check waits on the open write transaction.
      const waiter = yield* Effect.forkChild(
        events.awaitProjectChange({ projectId: P, afterSequence: head }),
        { startImmediately: true },
      );
      assert.isTrue(yield* isPending(waiter));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(writer);
      assert.equal(yield* events.latestApplicationSequence, committed);
      // Nothing published this commit; the check after registration still reports it.
      assert.equal(yield* Fiber.join(waiter), "changed");
    }).pipe(Effect.provide(Layer.fresh(layer))),
  );
});
