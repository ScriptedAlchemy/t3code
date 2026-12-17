import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { BUILD_MIGRATION_HEAD, runMigrations } from "../Migrations.ts";
import * as OrchestrationEventStore from "../OrchestrationEventStore.ts";
import * as SqlitePersistence from "../Sqlite.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("150_ExecutionEvidenceOwners", (it) => {
  it.effect(
    "backfills exact owners from retained projections and establishes pruning-aware coverage",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD });
        yield* sql`INSERT INTO orchestration_v2_projection_nodes
        (node_id, thread_id, root_node_id, kind, status, payload_json)
        VALUES ('owner-node', 'node-owner', 'owner-node', 'subagent', 'completed', '{}')`;
        for (const [id, threadId, ownerNodeId] of [
          ["direct", "direct-owner", "owner-node"],
          ["fallback", null, "owner-node"],
          ["unresolved", null, "missing-node"],
        ] as const) {
          yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, owner_node_id, provider, status, updated_at, payload_json)
          VALUES (${id}, ${threadId}, ${ownerNodeId}, 'fixture', 'idle',
            '2026-12-11T00:00:00.000Z', '{"pendingBackgroundTasks":[]}')`;
        }
        yield* sql`INSERT INTO orchestration_events
        (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          actor_kind, payload_json, metadata_json, application_event_version)
        VALUES ('retained', 'thread', 'source', 0, 'provider-thread.updated',
          '2026-12-11T00:00:00.000Z', 'server', '{}', '{}', 2)`;
        yield* sql`INSERT INTO orchestration_v2_projection_metadata
        (projection_name, schema_version, last_sequence, updated_at)
        VALUES ('event-log-pruned-through', 1, 100, '2026-12-11T00:00:00.000Z')`;

        yield* runMigrations();
        assert.deepEqual(
          yield* sql`SELECT provider_thread_id, evidence_owner_thread_id, payload_json
          FROM orchestration_v2_projection_provider_threads ORDER BY provider_thread_id`,
          [
            {
              provider_thread_id: "direct",
              evidence_owner_thread_id: "direct-owner",
              payload_json: '{"pendingBackgroundTasks":[]}',
            },
            {
              provider_thread_id: "fallback",
              evidence_owner_thread_id: "node-owner",
              payload_json: '{"pendingBackgroundTasks":[]}',
            },
            {
              provider_thread_id: "unresolved",
              evidence_owner_thread_id: null,
              payload_json: '{"pendingBackgroundTasks":[]}',
            },
          ],
        );
        assert.deepEqual(
          yield* sql`SELECT thread_id, sequence FROM orchestration_v2_execution_evidence_changes ORDER BY thread_id`,
          [
            { thread_id: "direct-owner", sequence: 100 },
            { thread_id: "node-owner", sequence: 100 },
          ],
        );
        assert.deepEqual(
          yield* sql`SELECT last_sequence FROM orchestration_v2_projection_metadata
          WHERE projection_name = 'execution-evidence-covered-after'`,
          [{ last_sequence: 100 }],
        );
      }),
  );
});

const runtime = Layer.mergeAll(
  OrchestrationEventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const now = DateTime.makeUnsafe("2026-12-11T00:00:00.000Z");
const firstOwner = ThreadId.make("provider-evidence-a");
const secondOwner = ThreadId.make("provider-evidence-b");
const thirdOwner = ThreadId.make("provider-evidence-c");
const source = ThreadId.make("provider-evidence-source");
const ownerNodeId = NodeId.make("provider-evidence-owner-node");
const providerId = ProviderThreadId.make("provider-evidence-provider");
const node = (threadId: ThreadId): OrchestrationV2ExecutionNode => ({
  id: ownerNodeId,
  threadId,
  runId: null,
  parentNodeId: null,
  rootNodeId: ownerNodeId,
  kind: "subagent",
  status: "running",
  countsForRun: false,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  runtimeRequestId: null,
  checkpointScopeId: null,
  startedAt: now,
  completedAt: null,
});
const provider = (appThreadId: ThreadId | null): OrchestrationV2ProviderThread => ({
  id: providerId,
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("provider-evidence-instance"),
  providerSessionId: null,
  appThreadId,
  ownerNodeId,
  nativeThreadRef: null,
  nativeConversationHeadRef: null,
  status: "active",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
});
const change = (
  id: string,
  payload: OrchestrationV2ExecutionNode | OrchestrationV2ProviderThread,
): OrchestrationV2DomainEvent =>
  "ownerNodeId" in payload
    ? {
        id: EventId.make(id),
        type: "provider-thread.updated",
        threadId: source,
        occurredAt: now,
        payload,
      }
    : {
        id: EventId.make(id),
        type: "node.updated",
        threadId: payload.threadId,
        occurredAt: now,
        payload,
      };
const commit = Effect.fn("ExecutionEvidenceOwnersTest.commit")(function* (
  event: OrchestrationV2DomainEvent,
) {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const [stored] = yield* events.appendAgentEvents({ events: [event] });
      yield* projections.apply(event);
      return stored!.sequence;
    }),
  );
});

it.layer(runtime)("Execution evidence ownership maintenance", (it) => {
  it.effect(
    "tracks late and reassigned node ownership without overriding a direct owner or ordinary node updates",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const rows = (threadId: ThreadId) =>
          projections.readEvidenceRecords({
            threadId,
            kind: "provider-thread",
            activeOnly: true,
            limit: 10,
          });
        yield* commit(change("provider-before-node", provider(null)));
        assert.deepEqual(yield* rows(firstOwner), []);
        const appeared = yield* commit(change("late-owner-node", node(firstOwner)));
        assert.equal((yield* rows(firstOwner))[0]?.id, providerId);
        yield* commit(change("ordinary-node-status", { ...node(firstOwner), status: "waiting" }));
        assert.deepEqual(
          yield* sql`SELECT thread_id, sequence FROM orchestration_v2_execution_evidence_changes ORDER BY thread_id`,
          [{ thread_id: firstOwner, sequence: appeared }],
        );
        const foreignNodeUpdate = yield* commit({
          ...change("foreign-node-status", { ...node(firstOwner), status: "waiting" }),
          threadId: source,
        });
        assert.deepEqual(
          yield* sql`SELECT thread_id, sequence FROM orchestration_v2_execution_evidence_changes ORDER BY thread_id`,
          [{ thread_id: firstOwner, sequence: foreignNodeUpdate }],
        );
        assert.equal((yield* rows(firstOwner))[0]?.id, providerId);

        const moved = yield* commit(change("move-owner-node", node(secondOwner)));
        assert.deepEqual(yield* rows(firstOwner), []);
        assert.equal((yield* rows(secondOwner))[0]?.id, providerId);
        assert.deepEqual(
          yield* sql`SELECT thread_id, sequence FROM orchestration_v2_execution_evidence_changes ORDER BY thread_id`,
          [
            { thread_id: firstOwner, sequence: moved },
            { thread_id: secondOwner, sequence: moved },
          ],
        );
        const direct = yield* commit(change("direct-owner-wins", provider(firstOwner)));
        const nodeMoved = yield* commit(change("move-irrelevant-owner-node", node(thirdOwner)));
        assert.equal((yield* rows(firstOwner))[0]?.id, providerId);
        assert.deepEqual(yield* rows(thirdOwner), []);
        assert.deepEqual(
          yield* sql`SELECT thread_id, sequence FROM orchestration_v2_execution_evidence_changes ORDER BY thread_id`,
          [
            { thread_id: firstOwner, sequence: direct },
            { thread_id: secondOwner, sequence: nodeMoved },
            { thread_id: thirdOwner, sequence: nodeMoved },
          ],
        );
      }),
  );

  it.effect(
    "rolls ownership and invalidation back together and never regresses an existing sequence on replay",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const events = yield* OrchestrationEventStore.OrchestrationEventStore;
        const initial = change("rollback-initial", provider(firstOwner));
        yield* commit(initial);
        const latest = yield* commit(
          change("rollback-latest", { ...provider(firstOwner), status: "idle" }),
        );
        assert.equal(
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* commit(change("rolled-back-move", provider(secondOwner)));
                return yield* Effect.fail("rollback");
              }),
            )
            .pipe(Effect.flip),
          "rollback",
        );
        assert.deepEqual(
          yield* sql`SELECT evidence_owner_thread_id FROM orchestration_v2_projection_provider_threads
          WHERE provider_thread_id = ${providerId}`,
          [{ evidence_owner_thread_id: firstOwner }],
        );
        assert.equal(yield* events.latestApplicationSequence, latest);
        yield* sql.withTransaction(projections.apply(initial));
        assert.deepEqual(
          yield* sql`SELECT sequence FROM orchestration_v2_execution_evidence_changes WHERE thread_id = ${firstOwner}`,
          [{ sequence: latest }],
        );
      }),
  );

  it.effect("invalidates departed subagent and request owners without provider references", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      const projectId = ProjectId.make("execution-evidence-owners-project");
      const task: OrchestrationV2Subagent = {
        id: NodeId.make("unattached-task"),
        threadId: firstOwner,
        runId: null,
        parentNodeId: ownerNodeId,
        origin: "provider_native",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("execution-owner-instance"),
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Inspect the source",
        title: null,
        model: null,
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      };
      yield* commit({
        id: EventId.make("unattached-task-created"),
        type: "subagent.updated",
        threadId: firstOwner,
        occurredAt: now,
        payload: task,
      });
      const movedTask = yield* commit({
        id: EventId.make("unattached-task-moved"),
        type: "subagent.updated",
        threadId: secondOwner,
        occurredAt: now,
        payload: { ...task, threadId: secondOwner },
      });
      assert.deepEqual(
        yield* projections.readEvidenceRecords({
          kind: "subagent",
          threadId: firstOwner,
          limit: 10,
        }),
        [],
      );
      assert.equal(
        (yield* projections.readEvidenceRecords({
          kind: "subagent",
          threadId: secondOwner,
          limit: 10,
        }))[0]?.id,
        task.id,
      );
      assert.equal(
        yield* events.scopeRevision({
          projectId,
          threadId: firstOwner,
          includeExecutionInvalidations: true,
        }),
        movedTask,
      );
      const foreignTaskUpdate = yield* commit({
        id: EventId.make("unattached-task-foreign-update"),
        type: "subagent.updated",
        threadId: source,
        occurredAt: now,
        payload: { ...task, threadId: secondOwner, status: "waiting" },
      });
      assert.equal(
        yield* events.scopeRevision({
          projectId,
          threadId: secondOwner,
          includeExecutionInvalidations: true,
        }),
        foreignTaskUpdate,
      );
      assert.equal(yield* events.scopeRevision({ projectId, threadId: secondOwner }), movedTask);
      assert.deepEqual(
        yield* events.readScopeChanges({
          projectId,
          threadId: secondOwner,
          afterSequence: movedTask,
          throughSequence: foreignTaskUpdate,
          limit: 1,
          includeExecutionInvalidations: true,
        }),
        [
          {
            sequence: foreignTaskUpdate,
            subject: "thread",
            eventType: "execution-evidence.invalidated",
            entityId: null,
          },
        ],
      );

      const request: OrchestrationV2RuntimeRequest = {
        id: RuntimeRequestId.make("moved-request"),
        nodeId: task.id,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "command",
        status: "pending",
        responseCapability: { type: "not_resumable", reason: "Recorded fixture" },
        createdAt: now,
        resolvedAt: null,
      };
      const createdRequest = yield* commit({
        id: EventId.make("request-owner-created"),
        type: "runtime-request.updated",
        threadId: firstOwner,
        occurredAt: now,
        payload: request,
      });
      const movedRequest = yield* commit({
        id: EventId.make("request-owner-moved"),
        type: "runtime-request.updated",
        threadId: secondOwner,
        occurredAt: now,
        payload: request,
      });
      assert.equal(
        yield* events.scopeRevision({
          projectId,
          threadId: firstOwner,
          includeExecutionInvalidations: true,
        }),
        movedRequest,
      );
      assert.equal(
        yield* events.scopeRevision({ projectId, threadId: firstOwner }),
        createdRequest,
      );
      assert.deepEqual(
        yield* events.readScopeChanges({
          projectId,
          threadId: firstOwner,
          afterSequence: createdRequest,
          throughSequence: movedRequest,
          limit: 1,
          includeExecutionInvalidations: true,
        }),
        [
          {
            sequence: movedRequest,
            subject: "thread",
            eventType: "execution-evidence.invalidated",
            entityId: null,
          },
        ],
      );
      assert.deepEqual(
        yield* events.readScopeChanges({
          projectId,
          threadId: secondOwner,
          afterSequence: createdRequest,
          throughSequence: movedRequest,
          limit: 1,
          includeExecutionInvalidations: true,
        }),
        [
          {
            sequence: movedRequest,
            subject: "thread",
            eventType: "runtime-request.updated",
            entityId: request.id,
          },
        ],
      );

      assert.equal(
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* commit({
                id: EventId.make("request-owner-rollback"),
                type: "runtime-request.updated",
                threadId: firstOwner,
                occurredAt: now,
                payload: request,
              });
              return yield* Effect.fail("rollback");
            }),
          )
          .pipe(Effect.flip),
        "rollback",
      );
      assert.deepEqual(
        yield* projections.readEvidenceRecords({
          kind: "runtime-request",
          threadId: firstOwner,
          limit: 10,
        }),
        [],
      );
      assert.equal(
        (yield* projections.readEvidenceRecords({
          kind: "runtime-request",
          threadId: secondOwner,
          limit: 10,
        }))[0]?.id,
        request.id,
      );
      yield* commit({
        id: EventId.make("request-owner-resolved"),
        type: "runtime-request.updated",
        threadId: secondOwner,
        occurredAt: now,
        payload: { ...request, status: "resolved", resolvedAt: now },
      });
      assert.deepEqual(
        yield* sql`SELECT sequence FROM orchestration_v2_execution_evidence_changes
        WHERE thread_id IN (${firstOwner}, ${secondOwner}) ORDER BY thread_id`,
        [{ sequence: movedRequest }, { sequence: movedRequest }],
      );
    }),
  );
});
