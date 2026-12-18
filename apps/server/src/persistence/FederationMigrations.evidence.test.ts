import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { federationManifest } from "./FederationMigrations.ts";
import { BUILD_MIGRATION_HEAD, runMigrations } from "./Migrations.ts";
import * as OrchestrationEventStore from "./OrchestrationEventStore.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const projectId = ProjectId.make("project:metadata-revisions");
const thread = {
  /** Selected P, lost it to B, then gained P2 through an event on C. */
  a: ThreadId.make("thread:a"),
  /** Gains P through an event on C. */
  b: ThreadId.make("thread:b"),
  /** The coordinator stream that carries foreign ownership changes. */
  c: ThreadId.make("thread:c"),
  /** Selected P before A owned it; its projection still shows P. */
  x: ThreadId.make("thread:x"),
  /** Selected Q, which became node-owned before its node arrived. */
  d: ThreadId.make("thread:d"),
  /** Selected Q2, owned by a node that no retained source knows. */
  unknown: ThreadId.make("thread:unknown-owner"),
  /** Owns R, which detaches and returns through events on C. */
  e: ThreadId.make("thread:e"),
  unrelated: ThreadId.make("thread:unrelated"),
};
const provider = {
  p: "provider:p",
  p2: "provider:p2",
  q: "provider:q",
  q2: "provider:q2",
  r: "provider:r",
  unrelated: "provider:unrelated",
};
const node = { n: "node:n", n2: "node:n2", m: "node:m" };

interface SeededSequences {
  readonly ownedByA: number;
  readonly unrelatedOwned: number;
  readonly move: number;
  readonly nodeArrival: number;
  readonly detach: number;
  readonly returned: number;
  readonly newerSelection: number;
  readonly lastExecution: number;
  readonly streamMax: Readonly<Record<keyof typeof thread, number>>;
}

let eventCounter = 0;
const append = (streamId: string, eventType: string, payload: Record<string, unknown>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const id = ++eventCounter;
    const [row] = yield* sql<{ sequence: number }>`INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (${`event:${id}`}, 'thread', ${streamId}, ${id}, ${eventType},
        '2026-12-01T00:00:00.000Z', 'system', ${JSON.stringify(payload)}, '{}', 2)
      RETURNING sequence`;
    return row!.sequence;
  });

/** v2 history and the projection a v2 server left behind, before migration 150. */
const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const streamMax = {} as Record<keyof typeof thread, number>;
  const on = (key: keyof typeof thread, eventType: string, payload: Record<string, unknown>) =>
    append(thread[key], eventType, payload).pipe(
      Effect.tap((sequence) => Effect.sync(() => (streamMax[key] = sequence))),
    );
  const providerEvent = (
    stream: keyof typeof thread,
    id: string,
    appThreadId: string | null,
    ownerNodeId: string | null = null,
  ) => on(stream, "provider-thread.updated", { id, appThreadId, ownerNodeId, status: "active" });

  for (const key of Object.keys(thread) as Array<keyof typeof thread>) {
    yield* on(key, "thread.created", { id: thread[key], projectId, activeProviderThreadId: null });
  }
  yield* on("x", "thread.metadata-updated", { id: thread.x, activeProviderThreadId: provider.p });
  const ownedByA = yield* providerEvent("a", provider.p, thread.a);
  const unrelatedOwned = yield* providerEvent("unrelated", provider.unrelated, thread.unrelated);
  yield* providerEvent("e", provider.r, thread.e);
  yield* on("d", "thread.metadata-updated", { id: thread.d, activeProviderThreadId: provider.q });
  yield* on("unknown", "thread.metadata-updated", {
    id: thread.unknown,
    activeProviderThreadId: provider.q2,
  });
  yield* providerEvent("c", provider.q, null, node.n);
  yield* providerEvent("c", provider.q2, null, node.n2);
  const move = yield* providerEvent("c", provider.p, thread.b);
  const nodeArrival = yield* on("c", "node.updated", { id: node.n });
  const detach = yield* providerEvent("c", provider.r, null);
  const returned = yield* providerEvent("c", provider.r, thread.e);
  const newerSelection = yield* providerEvent("c", provider.p2, thread.a);
  const lastExecution = yield* on("c", "node.updated", { id: node.m });

  const selections: Record<keyof typeof thread, string | null> = {
    a: provider.p2,
    b: provider.p,
    c: null,
    x: provider.p,
    d: provider.q,
    unknown: provider.q2,
    e: provider.r,
    unrelated: provider.unrelated,
  };
  for (const key of Object.keys(thread) as Array<keyof typeof thread>) {
    yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
       active_provider_thread_id, created_at, updated_at, payload_json)
      VALUES (${thread[key]}, ${projectId}, ${key}, 'codex', 'full-access', 'default',
        ${selections[key]}, '2026-12-01', '2026-12-01',
        ${JSON.stringify({ id: thread[key], activeProviderThreadId: selections[key] })})`;
  }
  const providerRows: ReadonlyArray<readonly [string, string | null, string | null]> = [
    [provider.p, thread.b, null],
    [provider.p2, thread.a, null],
    [provider.q, null, node.n],
    [provider.q2, null, node.n2],
    [provider.r, thread.e, null],
    [provider.unrelated, thread.unrelated, null],
  ];
  for (const [id, threadId, ownerNodeId] of providerRows) {
    yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
      (provider_thread_id, thread_id, owner_node_id, provider, status, updated_at, payload_json)
      VALUES (${id}, ${threadId}, ${ownerNodeId}, 'codex', 'active', '2026-12-01', ${JSON.stringify({ id })})`;
  }
  for (const id of [node.n, node.m]) {
    yield* sql`INSERT INTO orchestration_v2_projection_nodes
      (node_id, thread_id, root_node_id, kind, status, payload_json)
      VALUES (${id}, ${thread.c}, ${id}, 'agent', 'completed', ${JSON.stringify({ id })})`;
  }
  return {
    ownedByA,
    unrelatedOwned,
    move,
    nodeArrival,
    detach,
    returned,
    newerSelection,
    lastExecution,
    streamMax,
  } satisfies SeededSequences;
});

/** Leaves the database at the federation entry before 150, as a v2 build would. */
const migrateBefore = (id: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD });
    yield* sql`CREATE TABLE federation_sql_migrations (
      migration_id INTEGER PRIMARY KEY, name TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`;
    yield* sql.unsafe(`CREATE TRIGGER pause_federation BEFORE INSERT ON federation_sql_migrations
      WHEN NEW.migration_id = ${id} BEGIN SELECT RAISE(ABORT, 'interrupted upgrade'); END`);
    assert.isTrue(Exit.isFailure(yield* Effect.exit(runMigrations())));
    yield* sql`DROP TRIGGER pause_federation`;
  });

const snapshot = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    changes: yield* sql`SELECT thread_id, sequence, metadata_sequence
      FROM orchestration_v2_execution_evidence_changes ORDER BY thread_id`,
    threads: yield* sql`SELECT thread_id, active_provider_thread_id, payload_json
      FROM orchestration_v2_projection_threads ORDER BY thread_id`,
    owners: yield* sql`SELECT provider_thread_id, evidence_owner_thread_id
      FROM orchestration_v2_projection_provider_threads ORDER BY provider_thread_id`,
    coveredAfter: yield* sql`SELECT last_sequence FROM orchestration_v2_projection_metadata
      WHERE projection_name = 'execution-evidence-covered-after'`,
    ledger: yield* sql`SELECT migration_id, name FROM federation_sql_migrations ORDER BY migration_id`,
  };
});

const revisions = Effect.gen(function* () {
  const store = yield* OrchestrationEventStore.OrchestrationEventStore;
  const read = (threadId: ThreadId) =>
    Effect.all({
      thread: store.scopeRevision({ projectId, threadId }),
      execution: store.scopeRevision({ projectId, threadId, includeExecutionInvalidations: true }),
    });
  return yield* Effect.all({
    a: read(thread.a),
    b: read(thread.b),
    unrelated: read(thread.unrelated),
  });
});

const withClient = (filename: string) =>
  Effect.provide(
    OrchestrationEventStore.layer.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename }))),
  );
/** The server's own startup path: preflight, pragmas, then any pending migration. */
const restartServer = (filename: string) =>
  Effect.provide(
    OrchestrationEventStore.layer.pipe(
      Layer.provideMerge(SqlitePersistence.layerFromPath(filename)),
      Layer.provide(NodeServices.layer),
    ),
  );

it.effect(
  "restores v2 metadata revisions for foreign selections and replays identically after restart and rollback",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "federation-evidence-" });
      const primary = path.join(directory, "primary.sqlite");
      const rollback = path.join(directory, "rollback.sqlite");
      const interrupted = path.join(directory, "interrupted.sqlite");

      const seq = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* migrateBefore(150);
        assert.deepEqual(
          (yield* sql<{ id: number }>`SELECT migration_id AS id FROM federation_sql_migrations
            ORDER BY migration_id`).map(({ id }) => id),
          federationManifest.filter(([id]) => id < 150).map(([id]) => id),
        );
        const seeded = yield* seed;
        yield* sql.unsafe(`VACUUM INTO '${rollback}'`);
        yield* sql.unsafe(`VACUUM INTO '${interrupted}'`);
        assert.deepEqual(
          (yield* runMigrations()).map(([id]) => id),
          federationManifest.filter(([id]) => id >= 150).map(([id]) => id),
        );
        return seeded;
      }).pipe(withClient(primary));

      const migrated = yield* Effect.all({ rows: snapshot, revisions }).pipe(withClient(primary));
      const change = (threadId: ThreadId, sequence: number, metadata: number | null) => ({
        thread_id: threadId,
        sequence,
        metadata_sequence: metadata,
      });
      assert.deepEqual(
        migrated.rows.changes,
        [
          // 150 marks every evidence owner at the coverage point; 155 adds only the
          // v2-visible selection or departure, never the latest execution sequence.
          change(thread.a, seq.lastExecution, seq.newerSelection),
          change(thread.b, seq.lastExecution, seq.move),
          change(thread.c, seq.lastExecution, null),
          change(thread.d, seq.nodeArrival, seq.nodeArrival),
          change(thread.e, seq.lastExecution, seq.returned),
          change(thread.unrelated, seq.lastExecution, null),
          change(thread.x, seq.ownedByA, seq.ownedByA),
        ].toSorted((left, right) => left.thread_id.localeCompare(right.thread_id)),
      );
      const selected = Object.fromEntries(
        migrated.rows.threads.map((row) => [
          row.thread_id as string,
          {
            column: row.active_provider_thread_id,
            payload: JSON.parse(row.payload_json as string).activeProviderThreadId,
          },
        ]),
      );
      const expectSelection = (threadId: ThreadId, providerId: string | null) =>
        assert.deepEqual(selected[threadId], { column: providerId, payload: providerId });
      // Foreign stale selections with a known owner are cleared.
      expectSelection(thread.x, null);
      expectSelection(thread.d, null);
      // The owner's selection, the newer selection, a returned provider and unrelated threads stay.
      expectSelection(thread.a, provider.p2);
      expectSelection(thread.b, provider.p);
      expectSelection(thread.e, provider.r);
      expectSelection(thread.unrelated, provider.unrelated);
      // Nothing proves Q2 foreign, and no revision records a change, so the selection stays.
      expectSelection(thread.unknown, provider.q2);

      // Thread-kind revisions move past each stream's own head for foreign metadata changes.
      assert.isAbove(seq.newerSelection, seq.streamMax.a);
      assert.isAbove(seq.move, seq.streamMax.b);
      assert.deepEqual(migrated.revisions, {
        a: { thread: seq.newerSelection, execution: seq.lastExecution },
        b: { thread: seq.move, execution: seq.lastExecution },
        // Execution-only invalidation stays out of the thread-kind revision.
        unrelated: { thread: seq.unrelatedOwned, execution: seq.lastExecution },
      });
      const changes = yield* Effect.gen(function* () {
        const store = yield* OrchestrationEventStore.OrchestrationEventStore;
        const read = (threadId: ThreadId, includeExecutionInvalidations?: true) =>
          store
            .readScopeChanges({
              projectId,
              threadId,
              afterSequence: 0,
              throughSequence: seq.lastExecution,
              limit: 100,
              ...(includeExecutionInvalidations ? { includeExecutionInvalidations } : {}),
            })
            .pipe(
              Effect.map((rows) =>
                rows.filter(({ eventType }) => eventType.endsWith(".invalidated")),
              ),
            );
        return {
          a: yield* read(thread.a),
          unrelated: yield* read(thread.unrelated),
          unrelatedExecution: yield* read(thread.unrelated, true),
        };
      }).pipe(withClient(primary));
      assert.deepEqual(changes, {
        a: [
          {
            sequence: seq.newerSelection,
            subject: "thread",
            eventType: "thread.invalidated",
            entityId: null,
          },
        ],
        unrelated: [],
        unrelatedExecution: [
          {
            sequence: seq.lastExecution,
            subject: "thread",
            eventType: "execution-evidence.invalidated",
            entityId: null,
          },
        ],
      });

      // Restart through the server's startup path: nothing pending, nothing rewritten.
      const restarted = yield* Effect.gen(function* () {
        assert.deepEqual(yield* runMigrations(), []);
        return yield* Effect.all({ rows: snapshot, revisions });
      }).pipe(restartServer(primary));
      assert.deepEqual(restarted, migrated);

      // A copy taken before 150 replays to the same rows, also when 155 is interrupted once.
      const replayed = yield* Effect.gen(function* () {
        yield* runMigrations();
        return yield* Effect.all({ rows: snapshot, revisions });
      }).pipe(withClient(rollback));
      assert.deepEqual(replayed, migrated);
      const resumed = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TRIGGER pause_federation BEFORE INSERT ON federation_sql_migrations
          WHEN NEW.migration_id = 155 BEGIN SELECT RAISE(ABORT, 'interrupted upgrade'); END`;
        assert.isTrue(Exit.isFailure(yield* Effect.exit(runMigrations())));
        yield* sql`DROP TRIGGER pause_federation`;
        return yield* Effect.all({ rows: snapshot, revisions });
      }).pipe(withClient(interrupted));
      assert.deepEqual(
        resumed.rows.ledger.map(({ migration_id }) => migration_id),
        federationManifest.filter(([id]) => id < 155).map(([id]) => id),
      );
      const afterResume = yield* Effect.gen(function* () {
        yield* runMigrations();
        return yield* Effect.all({ rows: snapshot, revisions });
      }).pipe(restartServer(interrupted));
      assert.deepEqual(afterResume, migrated);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
