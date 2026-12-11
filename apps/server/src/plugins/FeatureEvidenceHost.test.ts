import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  OrchestrationV2ConversationMessageJson,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import type { FeatureEvidenceRecord } from "@t3tools/plugin-api/feature-evidence";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as FeatureEvidenceHost from "./FeatureEvidenceHost.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";

const scope = {
  environmentId: EnvironmentId.make("evidence-environment"),
  projectId: ProjectId.make("evidence-project"),
  threadId: ThreadId.make("evidence-thread"),
};
const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
const runId = RunId.make("evidence-run");
const providerInstanceId = ProviderInstanceId.make("evidence-provider");
const decodeMessage = Schema.decodeEffect(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);
const thread = (id = scope.threadId): OrchestrationV2AppThread => ({
  id,
  projectId: scope.projectId,
  title: "Evidence thread",
  createdBy: "user",
  creationSource: "web",
  providerInstanceId,
  modelSelection: { instanceId: providerInstanceId, model: "fixture" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  deletedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
});
const message = (
  id: string,
  text: string,
  threadId = scope.threadId,
): OrchestrationV2ConversationMessage => ({
  id: MessageId.make(id),
  createdBy: "agent",
  creationSource: "provider",
  threadId,
  runId,
  nodeId: null,
  role: "assistant",
  text,
  attachments: [],
  streaming: false,
  createdAt: now,
  updatedAt: now,
});
const event = (id: string, input: Pick<OrchestrationV2DomainEvent, "type" | "payload">) => ({
  id: EventId.make(id),
  threadId: scope.threadId,
  occurredAt: now,
  ...input,
});

const stores = Layer.mergeAll(
  ProjectStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  OrchestrationEventStore.layer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const layer = Layer.merge(FeatureEvidenceHost.layer, ContextDeliveryStore.layer).pipe(
  Layer.provideMerge(stores),
  Layer.provide(SecureRandom.layerWebCrypto),
  Layer.provide(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(scope.environmentId),
    }),
  ),
);

const commit = Effect.fn("EvidenceTest.commit")(function* (
  changes: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* events.appendAgentEvents({ events: changes });
      for (const change of changes) yield* projections.apply(change);
    }),
  );
});

const seed = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const project = yield* events.appendProjectEvent({
    eventId: EventId.make("evidence-project-created"),
    aggregateKind: "project",
    aggregateId: scope.projectId,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    occurredAt: DateTime.formatIso(now),
    type: "project.created",
    payload: {
      projectId: scope.projectId,
      title: "Evidence project",
      workspaceRoot: "/workspace/project",
      defaultModelSelection: null,
      scripts: [],
      createdAt: DateTime.formatIso(now),
      updatedAt: DateTime.formatIso(now),
    },
  });
  yield* projects.apply(project);
  yield* commit([
    {
      ...event("thread-created", { type: "thread.created", payload: thread() }),
      type: "thread.created",
      payload: thread(),
    },
  ]);
});

describe("scope-bound canonical feature evidence", () => {
  it.effect(
    "fences canonical revisions, pruning and deletion in the final context transaction",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        const deliveries = yield* ContextDeliveryStore.ContextDeliveryStore;
        const sql = yield* SqlClient.SqlClient;
        const evidence = host.bind({ scope, isCurrent: Effect.succeed(true) });
        const first = yield* evidence.readWorkspace;
        const source = { pluginId: "example/evidence", scope, revision: first.revision };
        expect(yield* deliveries.checkSources([source])).toEqual([]);
        yield* commit([
          {
            ...event("changed-message", {
              type: "message.updated",
              payload: message("message:changed", "Canonical edit."),
            }),
            type: "message.updated",
            payload: message("message:changed", "Canonical edit."),
          },
        ]);
        expect(yield* deliveries.checkSources([source])).toEqual([source]);
        const current = { ...source, revision: (yield* evidence.readWorkspace).revision };
        expect(yield* deliveries.checkSources([current])).toEqual([]);
        yield* sql`INSERT INTO orchestration_v2_projection_metadata (projection_name, schema_version, last_sequence, updated_at)
        VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 1, 500, '2026-12-01T00:00:00.000Z')
        ON CONFLICT (projection_name) DO UPDATE SET last_sequence = excluded.last_sequence`;
        expect(yield* deliveries.checkSources([current])).toEqual([current]);
        const pruned = { ...source, revision: (yield* evidence.readWorkspace).revision };
        expect(pruned.revision).toBe("core:500");
        expect(yield* deliveries.checkSources([pruned])).toEqual([]);
        yield* sql`UPDATE projection_projects SET deleted_at = '2026-12-01T00:00:00.000Z'
        WHERE project_id = ${scope.projectId}`;
        expect(yield* deliveries.checkSources([pruned])).toEqual([pruned]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "pages exact persisted sources and refuses mixed revisions, foreign ids and escaped cursors",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const foreignThreadId = ThreadId.make("foreign-thread");
        const large = message("message:b", "canonical output 🙂\n".repeat(2_000));
        yield* commit([
          {
            ...event("foreign-thread", {
              type: "thread.created",
              payload: thread(foreignThreadId),
            }),
            threadId: foreignThreadId,
            type: "thread.created",
            payload: thread(foreignThreadId),
          },
          {
            id: EventId.make("message-a"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "message.updated",
            payload: message("message:a", "first"),
          },
          {
            id: EventId.make("message-b"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "message.updated",
            payload: large,
          },
          {
            id: EventId.make("message-foreign"),
            threadId: foreignThreadId,
            occurredAt: now,
            type: "message.updated",
            payload: message("message:foreign", "private", foreignThreadId),
          },
          {
            id: EventId.make("run-created"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "run.created",
            payload: {
              id: runId,
              threadId: scope.threadId,
              ordinal: 1,
              providerInstanceId,
              modelSelection: { instanceId: providerInstanceId, model: "fixture" },
              providerThreadId: null,
              userMessageId: MessageId.make("message:a"),
              rootNodeId: null,
              activeAttemptId: null,
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            id: EventId.make("answer"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "turn-item.updated",
            payload: {
              id: TurnItemId.make("answer"),
              threadId: scope.threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 0,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "assistant_message",
              messageId: large.id,
              phase: "final_answer",
              text: large.text,
              streaming: false,
            },
          },
        ]);
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        let current = true;
        const evidence = host.bind({ scope, isCurrent: Effect.sync(() => current) });
        const first = yield* evidence.query({ kind: "message", runId, limit: 1 });
        expect(first.items.map((item) => item.id)).toEqual(["message:a"]);
        expect(first.completeness).toBe("more");
        const second = yield* evidence.query({
          kind: "message",
          runId,
          limit: 1,
          cursor: first.nextCursor!,
        });
        expect(second.items.map((item) => item.id)).toEqual([large.id]);
        expect(second.completeness).toBe("complete");
        expect(second.nextCursor).toBeNull();
        expect((yield* evidence.query({ kind: "run", runId, limit: 1 })).items[0]?.id).toBe(runId);
        expect((yield* evidence.query({ kind: "turn-item", runId, limit: 1 })).items[0]?.id).toBe(
          "answer",
        );

        let offset: number | null = 0;
        let json = "";
        let chunks = 0;
        while (offset !== null) {
          const chunk: FeatureEvidenceRecord = yield* evidence.readRecord({
            kind: "message",
            id: large.id,
            revision: first.revision,
            offset,
            limit: 8_192,
          });
          expect(new TextEncoder().encode(chunk.json).byteLength).toBeLessThanOrEqual(32_768);
          expect(chunk.completeness).toBe(chunk.nextOffset === null ? "complete" : "more");
          json += chunk.json;
          offset = chunk.nextOffset;
          chunks += 1;
        }
        expect(chunks).toBeGreaterThan(1);
        const decoded = yield* decodeMessage(json);
        expect(decoded.text).toBe(large.text);
        const foreign = yield* Effect.result(
          evidence.readRecord({
            kind: "message",
            id: "message:foreign",
            revision: first.revision,
            offset: 0,
            limit: 1,
          }),
        );
        expect(Result.isFailure(foreign) && foreign.failure.reason).toBe("not-found");
        const escaped = yield* Effect.result(
          host
            .bind({
              scope: { ...scope, threadId: foreignThreadId },
              isCurrent: Effect.succeed(true),
            })
            .query({ kind: "message", runId, limit: 1, cursor: first.nextCursor! }),
        );
        expect(Result.isFailure(escaped) && escaped.failure.reason).toBe("invalid-input");
        for (const invalidScope of [
          { ...scope, projectId: ProjectId.make("other-project") },
          { ...scope, environmentId: EnvironmentId.make("other-environment") },
        ]) {
          const refused = yield* Effect.result(
            host.bind({ scope: invalidScope, isCurrent: Effect.succeed(true) }).readWorkspace,
          );
          expect(Result.isFailure(refused) && refused.failure.reason).toBe("invalid-scope");
        }
        yield* commit([
          {
            id: EventId.make("edit-message"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "message.updated",
            payload: { ...large, text: "edited" },
          },
        ]);
        const stalePage = yield* Effect.result(
          evidence.query({ kind: "message", runId, limit: 1, cursor: first.nextCursor! }),
        );
        const staleRecord = yield* Effect.result(
          evidence.readRecord({
            kind: "message",
            id: large.id,
            revision: first.revision,
            offset: 0,
            limit: 1,
          }),
        );
        expect(Result.isFailure(stalePage) && stalePage.failure.reason).toBe("stale");
        expect(Result.isFailure(staleRecord) && staleRecord.failure.reason).toBe("stale");
        current = false;
        const closed = yield* Effect.result(evidence.readWorkspace);
        expect(Result.isFailure(closed) && closed.failure.reason).toBe("stale");
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "replays scoped lifecycle metadata through a fixed watermark and requires resync after pruning",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        const evidence = host.bind({ scope, isCurrent: Effect.succeed(true) });
        const baseline = yield* evidence.readWorkspace;
        const first = yield* evidence.readChanges({ afterSequence: 0, limit: 1 });
        expect(first.completeness).toBe("more");
        expect(first.items[0]?.subject).toBe("project");
        const moved = { ...thread(), worktreePath: "/workspace/worktree", branch: "feature" };
        yield* commit([
          {
            id: EventId.make("workspace-moved"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "thread.metadata-updated",
            payload: moved,
          },
        ]);
        const pinned = yield* evidence.readChanges({
          afterSequence: first.nextSequence,
          throughSequence: first.throughSequence,
          limit: 100,
        });
        expect(pinned.completeness).toBe("complete");
        expect(pinned.items.map((item) => item.eventType)).toEqual(["thread.created"]);
        const workspace = yield* evidence.readWorkspace;
        expect(workspace.cwd).toBe("/workspace/worktree");
        expect(workspace.revision).not.toBe(baseline.revision);
        const caughtUp = yield* evidence.readChanges({
          afterSequence: pinned.nextSequence,
          limit: 100,
        });
        expect(caughtUp.items.map((item) => item.eventType)).toEqual(["thread.metadata-updated"]);
        yield* commit([
          {
            id: EventId.make("thread-deleted"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "thread.deleted",
            payload: { ...moved, deletedAt: now },
          },
        ]);
        const tombstone = yield* evidence.readWorkspace;
        expect(tombstone.threadDeleted).toBe(true);
        const deletion = yield* evidence.readChanges({
          afterSequence: caughtUp.nextSequence,
          limit: 100,
        });
        expect(deletion.items.map((item) => item.eventType)).toEqual(["thread.deleted"]);
        const refused = yield* Effect.result(evidence.query({ kind: "message", limit: 1 }));
        expect(Result.isFailure(refused) && refused.failure.reason).toBe("invalid-scope");
        const sql = yield* SqlClient.SqlClient;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM orchestration_events WHERE sequence <= ${deletion.throughSequence}`;
            yield* sql`INSERT OR REPLACE INTO orchestration_v2_projection_metadata(projection_name, schema_version, last_sequence, updated_at)
          VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 1, ${deletion.throughSequence}, ${DateTime.formatIso(now)})`;
          }),
        );
        const expired = yield* evidence.readChanges({
          afterSequence: baseline.watermark,
          limit: 100,
        });
        expect(expired.completeness).toBe("resync-required");
        expect(expired.items).toEqual([]);
        expect(expired.nextSequence).toBe(baseline.watermark);
        expect((yield* evidence.readWorkspace).revision).toBe(tombstone.revision);
        const current = yield* evidence.readChanges({
          afterSequence: deletion.throughSequence,
          limit: 100,
        });
        expect(current.completeness).toBe("complete");
        expect(current.items).toEqual([]);
      }).pipe(Effect.provide(layer)),
  );
});
