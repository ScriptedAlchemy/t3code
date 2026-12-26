import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "effect-rstest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as OrchestrationEventStore from "./OrchestrationEventStore.ts";
import * as SqlitePersistence from "./Sqlite.ts";

// Each test migrates its own scratch database so floors and change rows never leak between cases.
const layerTest = OrchestrationEventStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const projectP = ProjectId.make("project:scope-p");
const projectQ = ProjectId.make("project:scope-q");
const threadA = ThreadId.make("thread:scope-a");
const threadB = ThreadId.make("thread:scope-b");
const threadC = ThreadId.make("thread:scope-c");
const threadD = ThreadId.make("thread:scope-d");

let eventCounter = 0;

const append = Effect.fn("test.append")(function* (input: {
  readonly kind: "project" | "thread";
  readonly streamId: string;
  readonly eventType: string;
  readonly payload?: Record<string, unknown>;
}) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly sequence: number }>`
    INSERT INTO orchestration_events (
      event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
      command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
      application_event_version
    )
    VALUES (
      ${`event:scope-revision:${++eventCounter}`}, ${input.kind}, ${input.streamId},
      COALESCE((SELECT MAX(stream_version) + 1 FROM orchestration_events
        WHERE aggregate_kind = ${input.kind} AND stream_id = ${input.streamId}), 0),
      ${input.eventType}, '2026-12-18T00:00:00.000Z', NULL, NULL, NULL, 'server',
      ${JSON.stringify(input.payload ?? {})}, '{}', 2
    )
    RETURNING sequence
  `;
  return rows[0]!.sequence;
});

const createThread = (threadId: ThreadId, projectId: ProjectId) =>
  append({
    kind: "thread",
    streamId: threadId,
    eventType: "thread.created",
    payload: { id: threadId, projectId },
  });

/** Upsert the coalesced change row the execution-evidence projection writes for an owner. */
const recordEvidenceChange = Effect.fn("test.recordEvidenceChange")(function* (
  threadId: ThreadId,
  change: { readonly sequence: number; readonly metadataSequence?: number },
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_execution_evidence_changes (thread_id, sequence, metadata_sequence)
    VALUES (${threadId}, ${change.sequence}, ${change.metadataSequence ?? null})
    ON CONFLICT(thread_id) DO UPDATE SET
      sequence = MAX(sequence, excluded.sequence),
      metadata_sequence = CASE WHEN excluded.metadata_sequence IS NULL THEN metadata_sequence
        ELSE MAX(COALESCE(metadata_sequence, 0), excluded.metadata_sequence) END
  `;
});

const setProjectionFloor = Effect.fn("test.setProjectionFloor")(function* (
  projectionName: string,
  lastSequence: number,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_metadata
      (projection_name, schema_version, last_sequence, updated_at)
    VALUES (${projectionName}, 1, ${lastSequence}, '2026-12-18T00:00:00.000Z')
    ON CONFLICT(projection_name) DO UPDATE SET last_sequence = excluded.last_sequence
  `;
});

const revisions = Effect.fn("test.revisions")(function* (threadId: ThreadId, projectId = projectP) {
  const store = yield* OrchestrationEventStore.OrchestrationEventStore;
  return {
    thread: yield* store.scopeRevision({ projectId, threadId }),
    execution: yield* store.scopeRevision({
      projectId,
      threadId,
      includeExecutionInvalidations: true,
    }),
  };
});

/** Records every SQL statement the effect sends to SQLite. */
const captureStatements = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const statements: Array<string> = [];
    const result = yield* effect.pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) =>
        Effect.sync(() => {
          statements.push(statement.compile()[0]);
          return statement;
        }),
      ),
    );
    return { result, statements };
  });

it("formats core evidence revisions by kind", () => {
  assert.strictEqual(OrchestrationEventStore.evidenceRevision(7, "linked-pr"), "core:7");
  assert.strictEqual(OrchestrationEventStore.evidenceRevision(7, "thread"), "core:2:7");
  assert.strictEqual(OrchestrationEventStore.evidenceRevision(7, "execution"), "core:2:7");
});

it.effect("follows an evidence owner moved from A to B by stream C, then unlinked", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    yield* createThread(threadA, projectP);
    yield* createThread(threadB, projectP);
    const createdC = yield* createThread(threadC, projectP);
    const createdD = yield* createThread(threadD, projectP);
    assert.strictEqual(yield* store.executionEvidenceCoveredAfter, 0);
    assert.deepEqual(yield* revisions(threadA), { thread: 1, execution: 1 });

    // Stream C reassigns a provider record selected by A to B. Both owners change on C's sequence.
    const moved = yield* append({
      kind: "thread",
      streamId: threadC,
      eventType: "provider-thread.updated",
      payload: { id: "provider:moved", appThreadId: threadB },
    });
    yield* recordEvidenceChange(threadA, { sequence: moved, metadataSequence: moved });
    yield* recordEvidenceChange(threadB, { sequence: moved, metadataSequence: moved });
    assert.deepEqual(yield* revisions(threadA), { thread: moved, execution: moved });
    assert.deepEqual(yield* revisions(threadB), { thread: moved, execution: moved });
    assert.deepEqual(yield* revisions(threadC), { thread: moved, execution: moved });
    assert.deepEqual(yield* revisions(threadD), { thread: createdD, execution: createdD });

    // An execution-only change on C reaches B's execution scope but not its thread scope.
    const executionOnly = yield* append({
      kind: "thread",
      streamId: threadC,
      eventType: "provider-thread.updated",
      payload: { id: "provider:moved", appThreadId: threadB, status: "active" },
    });
    yield* recordEvidenceChange(threadB, { sequence: executionOnly });
    assert.deepEqual(yield* revisions(threadB), { thread: moved, execution: executionOnly });
    assert.deepEqual(yield* revisions(threadA), { thread: moved, execution: moved });

    // C unlinks the record from B and clears B's selection. A does not change again.
    const unlinked = yield* append({
      kind: "thread",
      streamId: threadC,
      eventType: "provider-thread.updated",
      payload: { id: "provider:moved", appThreadId: null },
    });
    yield* recordEvidenceChange(threadB, { sequence: unlinked, metadataSequence: unlinked });
    assert.deepEqual(yield* revisions(threadB), { thread: unlinked, execution: unlinked });
    assert.deepEqual(yield* revisions(threadA), { thread: moved, execution: moved });
    assert.isAbove(unlinked, createdC);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("advances on project scope changes and ignores unrelated threads and projects", () =>
  Effect.gen(function* () {
    const createdA = yield* createThread(threadA, projectP);
    yield* createThread(threadD, projectP);
    yield* createThread(threadB, projectQ);

    // Another thread's own events and change rows stay out of A's scope.
    const unrelated = yield* append({
      kind: "thread",
      streamId: threadD,
      eventType: "message.updated",
      payload: { id: "message:unrelated" },
    });
    yield* recordEvidenceChange(threadD, { sequence: unrelated, metadataSequence: unrelated });
    assert.deepEqual(yield* revisions(threadA), { thread: createdA, execution: createdA });

    // A different project's events stay out of A's scope.
    yield* append({
      kind: "project",
      streamId: projectQ,
      eventType: "project.meta-updated",
      payload: { id: projectQ },
    });
    assert.deepEqual(yield* revisions(threadA), { thread: createdA, execution: createdA });

    const projectChange = yield* append({
      kind: "project",
      streamId: projectP,
      eventType: "project.meta-updated",
      payload: { id: projectP },
    });
    assert.deepEqual(yield* revisions(threadA), {
      thread: projectChange,
      execution: projectChange,
    });
    assert.deepEqual(yield* revisions(threadB, projectQ), {
      thread: projectChange - 1,
      execution: projectChange - 1,
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("raises both kinds to the pruned-through floor and only execution to covered-after", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const createdA = yield* createThread(threadA, projectP);

    yield* setProjectionFloor("execution-evidence-covered-after", 40);
    assert.strictEqual(yield* store.executionEvidenceCoveredAfter, 40);
    assert.deepEqual(yield* revisions(threadA), { thread: createdA, execution: 40 });

    yield* setProjectionFloor(OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH, 25);
    assert.deepEqual(yield* revisions(threadA), { thread: 25, execution: 40 });

    yield* setProjectionFloor(OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH, 60);
    assert.strictEqual(yield* store.prunedThroughSequence, 60);
    assert.deepEqual(yield* revisions(threadA), { thread: 60, execution: 60 });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reads scope changes with synthetic invalidations for foreign-stream changes", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const createdA = yield* createThread(threadA, projectP);
    const createdB = yield* createThread(threadB, projectP);
    yield* createThread(threadC, projectP);
    const projectChange = yield* append({
      kind: "project",
      streamId: projectP,
      eventType: "project.meta-updated",
      payload: { id: projectP },
    });
    const selectionChange = yield* append({
      kind: "thread",
      streamId: threadC,
      eventType: "provider-thread.updated",
      payload: { id: "provider:foreign", appThreadId: threadA },
    });
    const message = yield* append({
      kind: "thread",
      streamId: threadA,
      eventType: "message.updated",
      payload: { messageId: "message:a" },
    });
    const executionChange = yield* append({
      kind: "thread",
      streamId: threadC,
      eventType: "provider-thread.updated",
      payload: { id: "provider:foreign", appThreadId: threadA, status: "active" },
    });
    yield* append({ kind: "thread", streamId: threadD, eventType: "message.updated" });
    yield* append({ kind: "project", streamId: projectQ, eventType: "project.meta-updated" });
    const run = yield* append({
      kind: "thread",
      streamId: threadA,
      eventType: "run.updated",
      payload: { runId: "run:a" },
    });
    yield* recordEvidenceChange(threadA, {
      sequence: executionChange,
      metadataSequence: selectionChange,
    });
    // Migration 150 seeds owner rows at the application watermark, which can be a project event.
    yield* recordEvidenceChange(threadD, { sequence: projectChange });
    // A change written on B's own stream is already one of B's events.
    const ownChange = yield* append({
      kind: "thread",
      streamId: threadB,
      eventType: "provider-thread.updated",
      payload: { id: "provider:own", appThreadId: threadB },
    });
    yield* recordEvidenceChange(threadB, { sequence: ownChange, metadataSequence: ownChange });
    const head = yield* store.latestApplicationSequence;

    const read = (
      input: Partial<{ afterSequence: number; throughSequence: number; limit: number }> & {
        readonly threadId?: ThreadId;
        readonly includeExecutionInvalidations?: true;
      },
    ) =>
      store.readScopeChanges({
        projectId: projectP,
        threadId: input.threadId ?? threadA,
        afterSequence: input.afterSequence ?? 0,
        throughSequence: input.throughSequence ?? head,
        limit: input.limit ?? 100,
        ...(input.includeExecutionInvalidations ? { includeExecutionInvalidations: true } : {}),
      });

    const created = {
      sequence: createdA,
      subject: "thread",
      eventType: "thread.created",
      entityId: threadA,
    } as const;
    const project = {
      sequence: projectChange,
      subject: "project",
      eventType: "project.meta-updated",
      entityId: projectP,
    } as const;
    const ownMessage = {
      sequence: message,
      subject: "thread",
      eventType: "message.updated",
      entityId: "message:a",
    } as const;
    const ownRun = {
      sequence: run,
      subject: "thread",
      eventType: "run.updated",
      entityId: "run:a",
    } as const;

    assert.deepEqual(yield* read({}), [
      created,
      project,
      {
        sequence: selectionChange,
        subject: "thread",
        eventType: "thread.invalidated",
        entityId: null,
      },
      ownMessage,
      ownRun,
    ]);
    assert.deepEqual(yield* read({ includeExecutionInvalidations: true }), [
      created,
      project,
      ownMessage,
      {
        sequence: executionChange,
        subject: "thread",
        eventType: "execution-evidence.invalidated",
        entityId: null,
      },
      ownRun,
    ]);

    // Pages are bounded by limit and by the after/through window.
    assert.deepEqual(yield* read({ limit: 2 }), [created, project]);
    assert.deepEqual(
      (yield* read({ afterSequence: projectChange, limit: 2 })).map((row) => row.sequence),
      [selectionChange, message],
    );
    assert.deepEqual(
      (yield* read({ throughSequence: selectionChange })).map((row) => row.sequence),
      [createdA, projectChange, selectionChange],
    );

    assert.deepEqual(
      (yield* read({ threadId: threadB })).map((row) => [row.sequence, row.eventType]),
      [
        [createdB, "thread.created"],
        [projectChange, "project.meta-updated"],
        [ownChange, "provider-thread.updated"],
      ],
    );
    assert.deepEqual(
      yield* read({
        threadId: threadD,
        throughSequence: projectChange,
        includeExecutionInvalidations: true,
      }),
      [project],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("computes revisions and scope changes in one SQL statement", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    yield* createThread(threadA, projectP);
    const moved = yield* append({
      kind: "thread",
      streamId: threadC,
      eventType: "provider-thread.updated",
    });
    yield* recordEvidenceChange(threadA, { sequence: moved, metadataSequence: moved });

    for (const includeExecutionInvalidations of [false, true]) {
      const scope = {
        projectId: projectP,
        threadId: threadA,
        ...(includeExecutionInvalidations ? { includeExecutionInvalidations: true as const } : {}),
      };
      const revision = yield* captureStatements(store.scopeRevision(scope));
      assert.strictEqual(revision.result, moved);
      assert.lengthOf(revision.statements, 1);
      const [statement] = revision.statements;
      for (const table of [
        "orchestration_events",
        "orchestration_v2_projection_metadata",
        "orchestration_v2_execution_evidence_changes",
      ]) {
        assert.include(statement, table);
      }

      const changes = yield* captureStatements(
        store.readScopeChanges({ ...scope, afterSequence: 0, throughSequence: moved, limit: 10 }),
      );
      assert.lengthOf(changes.result, 2);
      assert.lengthOf(changes.statements, 1);
    }
  }).pipe(Effect.provide(layerTest)),
);
