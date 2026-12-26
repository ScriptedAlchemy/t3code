import { assert, it } from "effect-rstest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import { federationManifest } from "../FederationMigrations.ts";
import { BUILD_MIGRATION_HEAD, runMigrations } from "../Migrations.ts";
import * as OrchestrationEventStore from "../OrchestrationEventStore.ts";

const memory = NodeSqliteClient.layer({ filename: ":memory:" });
const now = "2026-12-18T00:00:00.000Z";
const P1 = ProjectId.make("owners-project-one");
const P2 = ProjectId.make("owners-project-two");
const [A, B, C, D, E, N] = ["a", "b", "c", "d", "e", "n"].map((id) =>
  ThreadId.make(`owners-thread-${id}`),
) as [ThreadId, ThreadId, ThreadId, ThreadId, ThreadId, ThreadId];

/** Stops the federation ledger before `id`, so every earlier entry commits and `id` rolls back. */
const migrateFederationBefore = Effect.fn("migrateFederationBefore")(function* (id: number) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`CREATE TRIGGER stop_federation BEFORE INSERT ON federation_sql_migrations
    WHEN NEW.migration_id = ${id} BEGIN SELECT RAISE(ABORT, 'stop before ${id}'); END`);
  assert.isTrue(Exit.isFailure(yield* Effect.exit(runMigrations())));
  yield* sql`DROP TRIGGER stop_federation`;
  const [ledger] = yield* sql<{ readonly latest: number }>`
    SELECT MAX(migration_id) AS latest FROM federation_sql_migrations`;
  assert.equal(ledger?.latest, federationManifest.findLast(([entry]) => entry < id)?.[0]);
});

const migrateToBefore150 = Effect.fn("migrateToBefore150")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD });
  yield* sql`CREATE TABLE federation_sql_migrations (
    migration_id INTEGER PRIMARY KEY, name TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP
  )`;
  yield* migrateFederationBefore(150);
});

const finishAfter150 = Effect.fn("finishAfter150")(function* (floor: number) {
  const sql = yield* SqlClient.SqlClient;
  // Inspect 150 in isolation. Current scope reads also need the metadata column added by 151.
  assert.deepEqual(
    yield* sql`SELECT last_sequence FROM orchestration_v2_projection_metadata
      WHERE projection_name = 'execution-evidence-covered-after'`,
    [{ last_sequence: floor }],
  );
  assert.deepEqual(
    yield* runMigrations(),
    federationManifest.filter(([id]) => id > 150),
  );
});

const event = Effect.fn("seedEvent")(function* (
  aggregateKind: "project" | "thread",
  streamId: string,
  eventType: string,
  payload: Record<string, unknown>,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ readonly sequence: number }>`
    INSERT INTO orchestration_events
      (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
        actor_kind, payload_json, metadata_json, application_event_version)
    VALUES (lower(hex(randomblob(16))), ${aggregateKind}, ${streamId},
      (SELECT COUNT(*) FROM orchestration_events
        WHERE aggregate_kind = ${aggregateKind} AND stream_id = ${streamId}),
      ${eventType}, ${now}, 'server', ${JSON.stringify(payload)}, '{}',
      ${aggregateKind === "thread" ? 2 : 1})
    RETURNING sequence`;
  return row!.sequence;
});

const providerEvent = (
  streamId: ThreadId,
  id: string,
  appThreadId: ThreadId | null,
  ownerNodeId: string | null,
) =>
  event("thread", streamId, "provider-thread.updated", {
    id,
    appThreadId,
    ownerNodeId,
    status: "active",
    updatedAt: now,
  });

const seedThread = Effect.fn("seedThread")(function* (threadId: ThreadId, projectId: ProjectId) {
  const sql = yield* SqlClient.SqlClient;
  yield* event("thread", threadId, "thread.created", { id: threadId, projectId });
  yield* sql`INSERT INTO orchestration_v2_projection_threads
    (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json)
    VALUES (${threadId}, ${projectId}, 'fixture', 'codex', 'full-access', 'default',
      ${now}, ${now}, '{}')`;
});

const seedProvider = Effect.fn("seedProvider")(function* (
  id: string,
  threadId: ThreadId | null,
  ownerNodeId: string | null,
  status: string,
  pendingBackgroundTasks: ReadonlyArray<string> = [],
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
    (provider_thread_id, thread_id, owner_node_id, provider, status, updated_at, payload_json)
    VALUES (${id}, ${threadId}, ${ownerNodeId}, 'codex', ${status}, ${now},
      ${JSON.stringify({ id, pendingBackgroundTasks })})`;
});

interface ProviderRow {
  readonly provider_thread_id: string;
  readonly thread_id: string | null;
  readonly owner_node_id: string | null;
  readonly status: string;
  readonly payload_json: string;
}

const retainedProviderRows = Effect.fn("retainedProviderRows")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<ProviderRow>`SELECT provider_thread_id, thread_id, owner_node_id, status, payload_json
    FROM orchestration_v2_projection_provider_threads ORDER BY provider_thread_id`;
});

const providerRows = Effect.fn("providerRows")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<ProviderRow & { readonly evidence_owner_thread_id: string | null }>`
    SELECT provider_thread_id, evidence_owner_thread_id, thread_id, owner_node_id, status, payload_json
    FROM orchestration_v2_projection_provider_threads ORDER BY provider_thread_id`;
});

const evidenceState = Effect.fn("evidenceState")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    providers: yield* providerRows(),
    changes:
      yield* sql`SELECT * FROM orchestration_v2_execution_evidence_changes ORDER BY thread_id`,
    metadata:
      yield* sql`SELECT projection_name, last_sequence FROM orchestration_v2_projection_metadata
      ORDER BY projection_name`,
    schema: yield* sql`SELECT type, name, sql FROM sqlite_master ORDER BY type, name`,
  };
});

it.effect(
  "backfills exact owners, keeps departed owners covered, and isolates execution reads by project",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* migrateToBefore150();

      yield* event("project", P1, "project.created", { id: P1 });
      yield* event("project", P2, "project.created", { id: P2 });
      for (const [threadId, projectId] of [
        [A, P1],
        [B, P1],
        [C, P1],
        [E, P1],
        [N, P1],
        [D, P2],
      ] as const) {
        yield* seedThread(threadId, projectId);
      }
      yield* sql`INSERT INTO orchestration_v2_projection_nodes
        (node_id, thread_id, root_node_id, kind, status, payload_json)
        VALUES ('owners-node', ${N}, 'owners-node', 'subagent', 'running', '{}')`;
      yield* event("thread", N, "node.updated", { id: "owners-node", threadId: N });

      // Retained history: a provider attached to A then moved to B; another attached to A then detached.
      const attachedToA = yield* providerEvent(A, "moved", A, null);
      yield* providerEvent(A, "detached", A, null);
      const detached = yield* providerEvent(A, "detached", null, null);
      const movedToB = yield* providerEvent(B, "moved", B, null);
      const viaNode = yield* providerEvent(N, "via-node", null, "owners-node");
      yield* providerEvent(N, "orphan", null, "owners-missing-node");
      const direct = yield* providerEvent(E, "direct", E, "owners-node");
      const foreign = yield* providerEvent(D, "foreign", D, null);
      const secondB = yield* providerEvent(B, "second-b", B, null);
      const unrelatedMessage = yield* event("thread", C, "message.updated", { id: "c-message" });
      // The newest retained event belongs to B, so the floor is not any departed owner's own event.
      const latest = yield* event("thread", B, "message.updated", { id: "b-message" });
      assert.isAbove(latest, unrelatedMessage);
      // A later v1 thread row is not evidence and must not raise the floor.
      yield* sql`INSERT INTO orchestration_events
        (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          actor_kind, payload_json, metadata_json, application_event_version)
        VALUES ('owners-legacy', 'thread', 'owners-legacy-thread', 0, 'thread.created', ${now},
          'server', '{}', '{}', 1)`;

      yield* seedProvider("moved", B, null, "active");
      yield* seedProvider("second-b", B, null, "idle", ["background-task"]);
      yield* seedProvider("third-b", B, null, "idle");
      yield* seedProvider("detached", null, null, "idle");
      yield* seedProvider("via-node", null, "owners-node", "active");
      yield* seedProvider("orphan", null, "owners-missing-node", "active");
      yield* seedProvider("direct", E, "owners-node", "active");
      yield* seedProvider("foreign", D, null, "active");
      const before = yield* retainedProviderRows();

      yield* migrateFederationBefore(151);

      // 1. Direct thread first, else the owner node's thread; unknown nodes and detached rows stay unowned.
      const after = yield* providerRows();
      assert.deepEqual(
        after.map(({ provider_thread_id, evidence_owner_thread_id }) => [
          provider_thread_id,
          evidence_owner_thread_id,
        ]),
        [
          ["detached", null],
          ["direct", E],
          ["foreign", D],
          ["moved", B],
          ["orphan", null],
          ["second-b", B],
          ["third-b", B],
          ["via-node", N],
        ],
      );
      assert.deepEqual(
        after.map(({ evidence_owner_thread_id: _owner, ...row }) => row),
        before,
      );

      // The active-owner index holds active rows and idle rows with background work only.
      assert.deepEqual(
        yield* sql`SELECT provider_thread_id
          FROM orchestration_v2_projection_provider_threads
            INDEXED BY orchestration_v2_projection_provider_threads_evidence_active_idx
          WHERE evidence_owner_thread_id = ${B} AND (status = 'active' OR CASE WHEN json_valid(payload_json)
            THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0 ELSE 0 END)
          ORDER BY provider_thread_id`,
        [{ provider_thread_id: "moved" }, { provider_thread_id: "second-b" }],
      );

      // 2. One change row per current owner at the covered-after floor; departed and unrelated threads get none.
      assert.deepEqual(
        yield* sql`SELECT thread_id, sequence FROM orchestration_v2_execution_evidence_changes
          ORDER BY thread_id`,
        [B, D, E, N].sort().map((thread_id) => ({ thread_id, sequence: latest })),
      );
      yield* finishAfter150(latest);
      yield* Effect.gen(function* () {
        const store = yield* OrchestrationEventStore.OrchestrationEventStore;
        assert.equal(yield* store.executionEvidenceCoveredAfter, latest);
        const retained = new Map<ThreadId, number>([
          [A, Math.max(attachedToA, detached)],
          [B, Math.max(movedToB, secondB)],
          [D, foreign],
          [E, direct],
          [N, viaNode],
        ]);
        for (const [threadId, projectId] of [
          [A, P1],
          [B, P1],
          [C, P1],
          [D, P2],
          [E, P1],
          [N, P1],
        ] as const) {
          const revision = yield* store.scopeRevision({
            projectId,
            threadId,
            includeExecutionInvalidations: true,
          });
          assert.equal(revision, latest);
          assert.isAtLeast(revision, retained.get(threadId) ?? 0);
        }
        // A's own stream stops at its detach; only the floor covers the move away from it.
        assert.isAbove(movedToB, detached);
        assert.isAtLeast(
          yield* store.scopeRevision({
            projectId: P1,
            threadId: A,
            includeExecutionInvalidations: true,
          }),
          movedToB,
        );
      }).pipe(Effect.provide(OrchestrationEventStore.layer));

      // 3. Later federation entries run once; rerunning the migrator changes nothing.
      const settled = yield* evidenceState();
      // Later entries keep the owners and floor 150 recorded.
      assert.deepEqual(
        yield* sql`SELECT thread_id, sequence FROM orchestration_v2_execution_evidence_changes
          ORDER BY thread_id`,
        [B, D, E, N].sort().map((thread_id) => ({ thread_id, sequence: latest })),
      );
      assert.deepEqual(yield* runMigrations(), []);
      assert.deepEqual(yield* evidenceState(), settled);
      assert.deepEqual(
        settled.providers.map(({ provider_thread_id, evidence_owner_thread_id }) => [
          provider_thread_id,
          evidence_owner_thread_id,
        ]),
        after.map(({ provider_thread_id, evidence_owner_thread_id }) => [
          provider_thread_id,
          evidence_owner_thread_id,
        ]),
      );

      // 4. Execution reads at the floor stay inside their project and owner.
      yield* Effect.gen(function* () {
        const store = yield* OrchestrationEventStore.OrchestrationEventStore;
        const page = (projectId: ProjectId) =>
          store.readProjectChanges({
            projectId,
            afterSequence: latest - 1,
            throughSequence: latest,
            limit: 50,
            includeExecutionInvalidations: true,
          });
        assert.deepEqual((yield* page(P2)).items, [
          {
            sequence: latest,
            subject: "thread",
            eventType: "execution-evidence.invalidated",
            threadId: D,
            membership: "present",
          },
        ]);
        assert.deepEqual(
          (yield* page(P1)).items.map(({ eventType, threadId }) => [threadId, eventType]),
          [
            [B, "message.updated"],
            [E, "execution-evidence.invalidated"],
            [N, "execution-evidence.invalidated"],
          ],
        );
        const scope = (projectId: ProjectId, threadId: ThreadId) =>
          store.readScopeChanges({
            projectId,
            threadId,
            afterSequence: latest - 1,
            throughSequence: latest,
            limit: 50,
            includeExecutionInvalidations: true,
          });
        assert.deepEqual(yield* scope(P2, D), [
          {
            sequence: latest,
            subject: "thread",
            eventType: "execution-evidence.invalidated",
            entityId: null,
          },
        ]);
        assert.deepEqual(yield* scope(P1, A), []);
        assert.deepEqual(yield* scope(P1, C), []);
        // Without execution invalidations, C's revision is still only its own history.
        assert.equal(yield* store.scopeRevision({ projectId: P1, threadId: C }), unrelatedMessage);
      }).pipe(Effect.provide(OrchestrationEventStore.layer));
    }).pipe(Effect.provide(memory)),
);

it.effect("raises the floor to a pruned log so no owner revision falls below lost evidence", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* migrateToBefore150();
    yield* event("project", P1, "project.created", { id: P1 });
    yield* seedThread(B, P1);
    const retained = yield* providerEvent(B, "moved", B, null);
    yield* seedProvider("moved", B, null, "active");
    const prunedThrough = retained + 100;
    yield* sql`INSERT INTO orchestration_v2_projection_metadata
      (projection_name, schema_version, last_sequence, updated_at)
      VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 1, ${prunedThrough}, ${now})`;

    yield* migrateFederationBefore(151);
    assert.deepEqual(
      yield* sql`SELECT thread_id, sequence FROM orchestration_v2_execution_evidence_changes`,
      [{ thread_id: B, sequence: prunedThrough }],
    );
    yield* finishAfter150(prunedThrough);
    yield* Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      assert.equal(yield* store.executionEvidenceCoveredAfter, prunedThrough);
      assert.equal(
        yield* store.scopeRevision({
          projectId: P1,
          threadId: B,
          includeExecutionInvalidations: true,
        }),
        prunedThrough,
      );
    }).pipe(Effect.provide(OrchestrationEventStore.layer));
  }).pipe(Effect.provide(memory)),
);
