import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  OrchestrationV2ExecutionNodeJson,
  OrchestrationV2ProviderThreadJson,
  OrchestrationV2RuntimeRequestJson,
  OrchestrationV2SubagentJson,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import type {
  FeatureEvidence,
  FeatureEvidenceKind,
  FeatureEvidenceRecord,
} from "@t3tools/plugin-api/feature-evidence";
import { materializeReplayTranscriptWorkspace } from "@t3tools/provider-testing/replayTranscript";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexOrchestratorReplayHarness } from "../orchestration-v2/Adapters/CodexAdapter.testkit.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { findReplayFixture, runReplayFixture } from "../../testkit/ProviderReplayFixtures.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionReplay from "../../testkit/ProjectionReplay.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";
import * as FeatureEvidenceHost from "./FeatureEvidenceHost.ts";

const scope = {
  environmentId: EnvironmentId.make("execution-evidence-environment"),
  projectId: ProjectId.make("execution-evidence-project"),
  threadId: ThreadId.make("execution-evidence-thread"),
};
const now = DateTime.makeUnsafe("2026-12-11T00:00:00.000Z");
const providerInstanceId = ProviderInstanceId.make("execution-evidence-provider");
const runId = RunId.make("execution-evidence-run");
const rootNodeId = NodeId.make("execution-evidence-root");
const stores = Layer.mergeAll(
  ProjectStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  OrchestrationEventStore.layer,
);
const evidenceLayers = Layer.merge(FeatureEvidenceHost.layer, ContextDeliveryStore.layer).pipe(
  Layer.provide(SecureRandom.layerWebCrypto),
  Layer.provide(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(scope.environmentId),
    }),
  ),
  Layer.provideMerge(stores),
);
const layer = evidenceLayers.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const commit = Effect.fn("ExecutionEvidenceTest.commit")(function* (
  changes: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const stored = yield* sql.withTransaction(
    Effect.gen(function* () {
      const stored = yield* events.appendAgentEvents({ events: changes });
      for (const change of changes) yield* projections.apply(change);
      return stored;
    }),
  );
  yield* events.publishCommitted(stored);
});
const createProject = Effect.fn("ExecutionEvidenceTest.createProject")(function* (
  projectId: ProjectId,
) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const event = yield* events.appendProjectEvent({
    eventId: EventId.make(`project:${projectId}`),
    aggregateKind: "project",
    aggregateId: projectId,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    occurredAt: DateTime.formatIso(now),
    type: "project.created",
    payload: {
      projectId,
      title: "Execution evidence",
      workspaceRoot: "/workspace/execution-evidence",
      defaultModelSelection: null,
      scripts: [],
      createdAt: DateTime.formatIso(now),
      updatedAt: DateTime.formatIso(now),
    },
  });
  yield* projects.apply(event);
});
const thread = (id: ThreadId): OrchestrationV2AppThread => ({
  id,
  projectId: scope.projectId,
  title: "Execution evidence",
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
const node = (id: NodeId): OrchestrationV2ExecutionNode => ({
  id,
  threadId: scope.threadId,
  runId,
  parentNodeId: rootNodeId,
  rootNodeId,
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
const subagent = (id: NodeId): OrchestrationV2Subagent => ({
  id,
  threadId: scope.threadId,
  runId,
  parentNodeId: rootNodeId,
  origin: "provider_native",
  createdBy: "agent",
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId,
  providerThreadId: null,
  childThreadId: null,
  nativeTaskRef: null,
  prompt: "Continue independent work",
  title: "Worker",
  model: null,
  status: "running",
  result: null,
  startedAt: now,
  completedAt: null,
  updatedAt: now,
});
const providerThread = (
  id: ProviderThreadId,
  appThreadId: ThreadId | null,
  ownerNodeId: NodeId | null,
): OrchestrationV2ProviderThread => ({
  id,
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId,
  providerSessionId: null,
  appThreadId,
  ownerNodeId,
  nativeThreadRef: null,
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  pendingBackgroundTasks: [{ taskId: "native-background", kind: "command", awaited: true }],
  createdAt: now,
  updatedAt: now,
});
const event = (
  id: string,
  value: Pick<OrchestrationV2DomainEvent, "type" | "payload">,
  threadId = scope.threadId,
) => ({ id: EventId.make(id), threadId, occurredAt: now, ...value });
const readJson = Effect.fn("ExecutionEvidenceTest.readJson")(function* (
  evidence: FeatureEvidence["Service"],
  kind: FeatureEvidenceKind,
  id: string,
  revision: string,
) {
  let json = "";
  let offset: number | null = 0;
  while (offset !== null) {
    const record: FeatureEvidenceRecord = yield* evidence.readRecord({
      kind,
      id,
      revision,
      offset,
      limit: 8_192,
    });
    json += record.json;
    offset = record.nextOffset;
  }
  return json;
});

describe("execution evidence", () => {
  it.effect("fences v3 reads at the migration coverage boundary without invalidating v2", () =>
    Effect.gen(function* () {
      yield* createProject(scope.projectId);
      yield* commit([
        {
          id: EventId.make("thread-before-coverage"),
          threadId: scope.threadId,
          occurredAt: now,
          type: "thread.created",
          payload: thread(scope.threadId),
        },
      ]);
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const deliveries = yield* ContextDeliveryStore.ContextDeliveryStore;
      const evidence = host.bind({ scope, version: "3", isCurrent: Effect.succeed(true) });
      const before = {
        pluginId: "example/execution",
        scope,
        evidenceVersion: "3" as const,
        revision: (yield* evidence.readWorkspace).revision,
      };
      yield* createProject(ProjectId.make("later-unrelated-project"));
      expect(yield* deliveries.checkSources([before])).toEqual([]);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_metadata
        SET last_sequence = (SELECT MAX(sequence) FROM orchestration_events)
        WHERE projection_name = 'execution-evidence-covered-after'`;
      const fresh = { ...before, revision: (yield* evidence.readWorkspace).revision };
      expect(fresh.revision).not.toBe(before.revision);
      expect(
        yield* deliveries.checkSources([before, fresh, { ...before, evidenceVersion: "2" }]),
      ).toEqual([before]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps recorded nested approvals with their canonical owner through resolution", () =>
    Effect.gen(function* () {
      const fixture = findReplayFixture("subagent_v2_nested_approval")!;
      const result = yield* runReplayFixture({
        fixtureName: fixture.name,
        buildInput: fixture.buildInput,
        driver: fixture.providers.find((provider) => provider.driver === "codex")!,
        harness: CodexOrchestratorReplayHarness,
        materializeWorkspace: (transcript, workspace) =>
          Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
      }).pipe(Effect.provide(NodeCrypto.layerSecureRandom));
      yield* Effect.gen(function* () {
        const pendingIndex = result.domainEvents.findIndex(
          (event) => event.type === "runtime-request.updated" && event.payload.status === "pending",
        );
        const pending = result.domainEvents[pendingIndex]!;
        if (pending.type !== "runtime-request.updated") throw new Error("missing recorded request");
        const owner = result.projections.get(pending.threadId)!;
        const child = owner.subagents[0]!;
        yield* createProject(owner.thread.projectId);
        yield* commit(result.domainEvents.slice(0, pendingIndex + 1));
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        const evidence = host.bind({
          scope: { ...scope, projectId: owner.thread.projectId, threadId: owner.thread.id },
          version: "3",
          isCurrent: Effect.succeed(true),
        });
        const page = yield* evidence.query({ kind: "runtime-request", activeOnly: true, limit: 1 });
        expect(page.items.map((item) => item.id)).toEqual([pending.payload.id]);
        const request = yield* readJson(
          evidence,
          "runtime-request",
          pending.payload.id,
          page.revision,
        ).pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestrationV2RuntimeRequestJson)),
          ),
        );
        expect(request.status).toBe("pending");
        expect(request.responseCapability.type).toBe("live");
        const approval = yield* readJson(evidence, "node", request.nodeId, page.revision).pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestrationV2ExecutionNodeJson)),
          ),
        );
        expect(approval.threadId).toBe(owner.thread.id);
        expect(approval.parentNodeId).toBe(child.id);
        const delegated = yield* readJson(evidence, "subagent", child.id, page.revision).pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestrationV2SubagentJson)),
          ),
        );
        expect(delegated.childThreadId).toBe(child.childThreadId);
        const childEvidence = host.bind({
          scope: { ...scope, projectId: owner.thread.projectId, threadId: child.childThreadId! },
          version: "3",
          isCurrent: Effect.succeed(true),
        });
        expect(
          (yield* childEvidence.query({ kind: "runtime-request", activeOnly: true, limit: 10 }))
            .items,
        ).toEqual([]);
        expect(
          (yield* childEvidence
            .readRecord({
              kind: "runtime-request",
              id: request.id,
              revision: (yield* childEvidence.readWorkspace).revision,
              offset: 0,
              limit: 100,
            })
            .pipe(Effect.flip)).reason,
        ).toBe("not-found");
        yield* commit(result.domainEvents.slice(pendingIndex + 1));
        expect(
          (yield* evidence.query({ kind: "runtime-request", activeOnly: true, limit: 10 })).items,
        ).toEqual([]);
        expect(
          (yield* evidence
            .readRecord({
              kind: "runtime-request",
              id: request.id,
              revision: page.revision,
              offset: 0,
              limit: 100,
            })
            .pipe(Effect.flip)).reason,
        ).toBe("stale");
        const settled = yield* evidence.query({ kind: "runtime-request", limit: 10 });
        const resolved = yield* readJson(
          evidence,
          "runtime-request",
          request.id,
          settled.revision,
        ).pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestrationV2RuntimeRequestJson)),
          ),
        );
        expect(resolved.status).toBe("resolved");
        expect(resolved.decision).toBe("accept");
      }).pipe(Effect.provide(Layer.fresh(layer)));
    }),
  );

  it.effect(
    "bounds concurrent actor and native background reads without upgrading older declarations",
    () =>
      Effect.gen(function* () {
        yield* createProject(scope.projectId);
        const childId = ThreadId.make("execution-evidence-child");
        const firstId = NodeId.make("actor-a");
        const secondId = NodeId.make("actor-b");
        const rootProvider = providerThread(
          ProviderThreadId.make("provider-root"),
          scope.threadId,
          null,
        );
        const ownedProvider = providerThread(
          ProviderThreadId.make("provider-owned"),
          null,
          firstId,
        );
        const childProvider = providerThread(
          ProviderThreadId.make("provider-child"),
          childId,
          firstId,
        );
        yield* commit([
          {
            ...event("root", { type: "thread.created", payload: thread(scope.threadId) }),
            type: "thread.created",
            payload: thread(scope.threadId),
          },
          {
            ...event("child", { type: "thread.created", payload: thread(childId) }, childId),
            type: "thread.created",
            payload: thread(childId),
          },
          {
            id: EventId.make("completed-root-run"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "run.updated",
            payload: {
              id: runId,
              threadId: scope.threadId,
              ordinal: 1,
              providerInstanceId,
              modelSelection: { instanceId: providerInstanceId, model: "fixture" },
              providerThreadId: rootProvider.id,
              userMessageId: MessageId.make("background-run-message"),
              rootNodeId,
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
            id: EventId.make("completed-root-node"),
            threadId: scope.threadId,
            occurredAt: now,
            type: "node.updated",
            payload: {
              ...node(rootNodeId),
              parentNodeId: null,
              kind: "root_turn",
              status: "completed",
              completedAt: now,
            },
          },
          ...[firstId, secondId].flatMap((id): OrchestrationV2DomainEvent[] => [
            {
              ...event(`node:${id}`, { type: "node.updated", payload: node(id) }),
              type: "node.updated",
              payload: node(id),
            },
            {
              ...event(`subagent:${id}`, { type: "subagent.updated", payload: subagent(id) }),
              type: "subagent.updated",
              payload: subagent(id),
            },
          ]),
          ...[rootProvider, ownedProvider, childProvider].map(
            (payload): OrchestrationV2DomainEvent => ({
              ...event(
                `provider:${payload.id}`,
                { type: "provider-thread.updated", payload },
                payload.appThreadId ?? scope.threadId,
              ),
              type: "provider-thread.updated",
              payload,
            }),
          ),
        ]);
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        let current = true;
        const evidence = host.bind({ scope, version: "3", isCurrent: Effect.sync(() => current) });
        expect((yield* evidence.query({ kind: "run", activeOnly: true, limit: 10 })).items).toEqual(
          [],
        );
        const first = yield* evidence.query({ kind: "subagent", activeOnly: true, limit: 1 });
        expect(first.items.map((item) => item.id)).toEqual([firstId]);
        expect(first.completeness).toBe("more");
        const second = yield* evidence.query({
          kind: "subagent",
          activeOnly: true,
          limit: 1,
          cursor: first.nextCursor!,
        });
        expect(second.items.map((item) => item.id)).toEqual([secondId]);
        expect(second.completeness).toBe("complete");
        expect(
          (yield* evidence
            .query({ kind: "subagent", limit: 1, cursor: first.nextCursor! })
            .pipe(Effect.flip)).reason,
        ).toBe("invalid-input");
        const providers = yield* evidence.query({
          kind: "provider-thread",
          activeOnly: true,
          limit: 10,
        });
        expect(providers.items.map((item) => item.id)).toEqual([ownedProvider.id, rootProvider.id]);
        const background = yield* readJson(
          evidence,
          "provider-thread",
          rootProvider.id,
          providers.revision,
        ).pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestrationV2ProviderThreadJson)),
          ),
        );
        expect(background.status).toBe("idle");
        expect(background.pendingBackgroundTasks).toMatchObject([
          { taskId: "native-background", kind: "command", awaited: true },
        ]);
        expect(
          (yield* evidence
            .readRecord({
              kind: "provider-thread",
              id: childProvider.id,
              revision: providers.revision,
              offset: 0,
              limit: 100,
            })
            .pipe(Effect.flip)).reason,
        ).toBe("not-found");
        expect(
          (yield* evidence.query({ kind: "provider-thread", runId, limit: 1 }).pipe(Effect.flip))
            .reason,
        ).toBe("invalid-input");
        expect(
          (yield* evidence.query({ kind: "message", activeOnly: true, limit: 1 }).pipe(Effect.flip))
            .reason,
        ).toBe("invalid-input");
        const older = host.bind({ scope, version: "2", isCurrent: Effect.succeed(true) });
        expect((yield* older.query({ kind: "node", limit: 1 }).pipe(Effect.flip)).reason).toBe(
          "undeclared",
        );
        expect(
          (yield* older.query({ kind: "run", activeOnly: true, limit: 1 }).pipe(Effect.flip))
            .reason,
        ).toBe("undeclared");
        expect(
          (yield* older
            .readRecord({
              kind: "node",
              id: firstId,
              revision: first.revision,
              offset: 0,
              limit: 10,
            })
            .pipe(Effect.flip)).reason,
        ).toBe("undeclared");
        const legacyWorker = host.bindProject({
          projectId: scope.projectId,
          workerId: "legacy",
          isCurrent: Effect.succeed(true),
        });
        expect(
          (yield* (yield* legacyWorker.thread(scope.threadId))
            .query({ kind: "subagent", limit: 1 })
            .pipe(Effect.flip)).reason,
        ).toBe("undeclared");
        const worker = host.bindProject({
          projectId: scope.projectId,
          workerId: "execution",
          version: "2",
          isCurrent: Effect.sync(() => current),
        });
        const workerThread = yield* worker.thread(scope.threadId);
        expect(
          (yield* workerThread.query({ kind: "subagent", activeOnly: true, limit: 10 })).items,
        ).toHaveLength(2);
        current = false;
        expect(
          (yield* evidence.query({ kind: "subagent", limit: 1 }).pipe(Effect.flip)).reason,
        ).toBe("stale");
        expect(
          (yield* workerThread.query({ kind: "provider-thread", limit: 1 }).pipe(Effect.flip))
            .reason,
        ).toBe("stale");
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "keeps a newer provider when an older one moves, ignores placeholders and clears a detached selection",
    () =>
      Effect.gen(function* () {
        yield* createProject(scope.projectId);
        const other = ThreadId.make("provider-destination");
        for (const id of [scope.threadId, other]) {
          yield* commit([
            {
              id: EventId.make(`create-${id}`),
              threadId: id,
              occurredAt: now,
              type: "thread.created",
              payload: thread(id),
            },
          ]);
        }
        const first = providerThread(ProviderThreadId.make("previous"), scope.threadId, null);
        const latest = {
          ...providerThread(ProviderThreadId.make("latest"), scope.threadId, null),
          lastRunOrdinal: 2,
        };
        const apply = (id: string, payload: OrchestrationV2ProviderThread) =>
          commit([
            {
              id: EventId.make(id),
              threadId: other,
              occurredAt: now,
              type: "provider-thread.updated",
              payload,
            },
          ]);
        const store = yield* ProjectionStore.ProjectionStoreV2;
        yield* apply("first", first);
        yield* apply("latest", latest);
        expect((yield* store.findThread(scope.threadId))?.activeProviderThreadId).toBe(latest.id);
        yield* apply("move-previous", { ...first, appThreadId: other });
        expect((yield* store.findThread(scope.threadId))?.activeProviderThreadId).toBe(latest.id);
        expect((yield* store.findThread(other))?.activeProviderThreadId).toBe(first.id);
        yield* apply("queued", {
          ...first,
          id: ProviderThreadId.make("placeholder"),
          status: "not_loaded",
        });
        expect((yield* store.findThread(scope.threadId))?.activeProviderThreadId).toBe(latest.id);
        yield* apply("detach", { ...latest, appThreadId: null });
        expect((yield* store.findThread(scope.threadId))?.activeProviderThreadId).toBeNull();
        expect((yield* store.findThread(other))?.activeProviderThreadId).toBe(first.id);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("reconciles active pointers for node-only providers on foreign streams", () =>
    Effect.gen(function* () {
      yield* createProject(scope.projectId);
      const other = ThreadId.make("foreign-stream");
      const sql = yield* SqlClient.SqlClient;
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const older = host.bind({ scope, version: "2", isCurrent: Effect.succeed(true) });
      const current = host.bind({ scope, version: "3", isCurrent: Effect.succeed(true) });
      const owner = node(NodeId.make("late-owner"));
      const provider = providerThread(ProviderThreadId.make("node-provider"), null, owner.id);
      const selected = { ...thread(scope.threadId), activeProviderThreadId: provider.id };
      yield* commit([
        {
          id: EventId.make("create-owner"),
          threadId: scope.threadId,
          occurredAt: now,
          type: "thread.created",
          payload: selected,
        },
      ]);
      const send = (id: string, payload: OrchestrationV2ProviderThread) =>
        commit([
          {
            id: EventId.make(id),
            threadId: other,
            occurredAt: now,
            type: "provider-thread.updated",
            payload,
          },
        ]);
      yield* commit([
        {
          id: EventId.make("create-foreign"),
          threadId: other,
          occurredAt: now,
          type: "thread.created",
          payload: thread(other),
        },
      ]);
      yield* send("node-only", provider);
      const before = yield* older.readWorkspace;
      expect((yield* current.query({ kind: "provider-thread", limit: 1 })).items).toEqual([]);
      yield* commit([
        {
          id: EventId.make("owner-arrived"),
          threadId: other,
          occurredAt: now,
          type: "node.updated",
          payload: owner,
        },
      ]);
      const pointers = sql`SELECT active_provider_thread_id AS indexed,
        json_extract(payload_json, '$.activeProviderThreadId') AS serialized
        FROM orchestration_v2_projection_threads WHERE thread_id = ${scope.threadId}`;
      expect((yield* current.query({ kind: "provider-thread", limit: 1 })).items[0]?.id).toBe(
        provider.id,
      );
      expect(yield* pointers).toEqual([{ indexed: null, serialized: null }]);
      expect((yield* older.readWorkspace).revision).not.toBe(before.revision);
      expect(
        (yield* older.readChanges({ afterSequence: before.watermark, limit: 1 })).items,
      ).toMatchObject([{ eventType: "thread.invalidated" }]);

      yield* commit([
        {
          id: EventId.make("restored-thread"),
          threadId: scope.threadId,
          occurredAt: now,
          type: "thread.metadata-updated",
          payload: selected,
        },
      ]);
      const restored = yield* older.readWorkspace;
      expect(yield* pointers).toEqual([{ indexed: null, serialized: null }]);
      yield* send("direct-attachment", { ...provider, appThreadId: scope.threadId });
      expect(yield* pointers).toEqual([{ indexed: provider.id, serialized: provider.id }]);
      yield* send("transfer", { ...provider, appThreadId: other });
      expect(yield* pointers).toEqual([{ indexed: null, serialized: null }]);
      expect((yield* older.readWorkspace).revision).not.toBe(restored.revision);
      expect((yield* current.query({ kind: "provider-thread", limit: 1 })).items).toEqual([]);

      const replacement = providerThread(
        ProviderThreadId.make("replacement"),
        scope.threadId,
        null,
      );
      yield* send("replacement", replacement);
      yield* commit([
        {
          id: EventId.make("stale-selection"),
          threadId: scope.threadId,
          occurredAt: now,
          type: "thread.metadata-updated",
          payload: { ...selected, title: "Updated title" },
        },
      ]);
      expect(yield* pointers).toEqual([{ indexed: replacement.id, serialized: replacement.id }]);
      const workspace = yield* older.readWorkspace;
      expect(workspace.threadTitle).toBe("Updated title");
      expect(
        JSON.parse(yield* readJson(older, "thread", scope.threadId, workspace.revision)),
      ).toMatchObject({ activeProviderThreadId: replacement.id });

      const arriving = { ...provider, id: ProviderThreadId.make("provider-after-node") };
      yield* commit([
        {
          id: EventId.make("select-before-provider-arrives"),
          threadId: scope.threadId,
          occurredAt: now,
          type: "thread.metadata-updated",
          payload: { ...selected, activeProviderThreadId: arriving.id },
        },
      ]);
      expect(yield* pointers).toEqual([{ indexed: arriving.id, serialized: arriving.id }]);
      yield* send("provider-after-node", arriving);
      expect(yield* pointers).toEqual([{ indexed: null, serialized: null }]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each(["early selection", "established provider"] as const)(
    "keeps cross-project revisions and delivery current after rollback and replay with %s",
    (scenario) =>
      Effect.gen(function* () {
        const earlySelection = scenario === "early selection";
        const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
          prefix: "provider-transfer-",
        });
        const filename = (yield* Path.Path).join(directory, "state.sqlite");
        const persisted = evidenceLayers.pipe(
          Layer.provideMerge(SqlitePersistence.layerFromPath(filename)),
          Layer.provide(NodeServices.layer),
        );
        const withReplay = ProjectionReplay.layer.pipe(
          Layer.provide(EventStore.layerFromOrchestrationEventStore),
          Layer.provideMerge(persisted),
        );
        const destination = {
          ...scope,
          projectId: ProjectId.make("transfer-destination-project"),
          threadId: ThreadId.make("transfer-destination-thread"),
        };
        const foreign = {
          projectId: ProjectId.make("transfer-source-project"),
          threadId: ThreadId.make("transfer-source-thread"),
        };
        const original = providerThread(
          ProviderThreadId.make("transfer-provider"),
          scope.threadId,
          null,
        );
        const changes = (id: string, appThreadId: ThreadId | null) => ({
          id: EventId.make(id),
          threadId: foreign.threadId,
          occurredAt: now,
          type: "provider-thread.updated" as const,
          payload: { ...original, appThreadId },
        });
        const readers = Effect.gen(function* () {
          const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
          return [scope, destination].map((owner) => ({
            scope: owner,
            older: host.bind({ scope: owner, version: "2", isCurrent: Effect.succeed(true) }),
            current: host.bind({ scope: owner, version: "3", isCurrent: Effect.succeed(true) }),
            feeds: (["1", "2"] as const).map((version) =>
              host.bindProject({
                projectId: owner.projectId,
                workerId: "transfer",
                version,
                isCurrent: Effect.succeed(true),
              }),
            ),
          }));
        });
        const snapshot = Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const owners = yield* readers;
          return yield* Effect.forEach(owners, (owner) =>
            Effect.gen(function* () {
              const older = yield* owner.older.readWorkspace;
              const current = yield* owner.current.readWorkspace;
              const input = {
                kind: "provider-thread",
                id: original.id,
                offset: 0,
                limit: 256,
              } as const;
              expect(
                (yield* owner.older
                  .readRecord({ ...input, revision: older.revision })
                  .pipe(Effect.flip)).reason,
              ).toBe("undeclared");
              const indexed = yield* sql`SELECT active_provider_thread_id AS selected
            FROM orchestration_v2_projection_threads WHERE thread_id = ${owner.scope.threadId}`;
              const json = yield* readJson(
                owner.older,
                "thread",
                owner.scope.threadId,
                older.revision,
              );
              expect(indexed).toEqual([{ selected: JSON.parse(json).activeProviderThreadId }]);
              const providers = yield* owner.current.query({
                kind: "provider-thread",
                limit: 10,
              });
              return {
                older,
                current,
                json,
                providers: yield* Effect.forEach(providers.items, (item) =>
                  readJson(owner.current, "provider-thread", item.id, current.revision).pipe(
                    Effect.map((json) => ({ ...item, json })),
                  ),
                ),
              };
            }),
          );
        });

        const transferred = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const events = yield* OrchestrationEventStore.OrchestrationEventStore;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const deliveries = yield* ContextDeliveryStore.ContextDeliveryStore;
          for (const owner of [scope, destination, foreign]) {
            yield* createProject(owner.projectId);
            yield* commit([
              {
                id: EventId.make(`create-${owner.threadId}`),
                threadId: owner.threadId,
                occurredAt: now,
                type: "thread.created",
                payload: {
                  ...thread(owner.threadId),
                  projectId: owner.projectId,
                  activeProviderThreadId: earlySelection && owner === scope ? original.id : null,
                },
              },
            ]);
          }
          if (!earlySelection) yield* commit([changes("attach", scope.threadId)]);
          const owners = yield* readers;
          const checkpoints = yield* Effect.forEach(owners, ({ feeds }) =>
            Effect.forEach(feeds, (feed) => feed.readChanges({ limit: 1 })),
          );
          const before = yield* snapshot;
          expect(JSON.parse(before[0]!.json).activeProviderThreadId).toBe(original.id);
          yield* commit([changes("transfer", destination.threadId)]);
          const after = yield* snapshot;
          expect(after.map(({ providers }) => providers.map(({ id }) => id))).toEqual([
            [],
            [original.id],
          ]);
          expect(after.map(({ json }) => JSON.parse(json).activeProviderThreadId)).toEqual([
            null,
            original.id,
          ]);
          for (const [index, owner] of owners.entries()) {
            const previous = [
              { evidenceVersion: "2" as const, revision: before[index]!.older.revision },
              { evidenceVersion: "3" as const, revision: before[index]!.current.revision },
            ].map((revision) => ({
              pluginId: "example/execution",
              scope: owner.scope,
              ...revision,
            }));
            const fresh = [
              { ...previous[0]!, revision: after[index]!.older.revision },
              { ...previous[1]!, revision: after[index]!.current.revision },
            ];
            expect(yield* deliveries.checkSources([...previous, ...fresh])).toEqual(previous);
            for (const [feedIndex, feed] of owner.feeds.entries()) {
              const start = checkpoints[index]![feedIndex]!;
              const rows = [];
              let page = yield* feed.readChanges({ cursor: start.cursor, limit: 1 });
              const watermark = page.watermark;
              rows.push(...page.items);
              while (page.completeness === "more") {
                page = yield* feed.readChanges({ cursor: page.cursor, limit: 1 });
                expect(page.watermark).toBe(watermark);
                rows.push(...page.items);
              }
              expect(page.completeness).toBe("complete");
              expect(rows).toMatchObject([
                {
                  threadId: owner.scope.threadId,
                  eventType:
                    feedIndex === 0 ? "thread.invalidated" : "execution-evidence.invalidated",
                  membership: "present",
                },
              ]);
            }
          }

          const rolledBack = changes("rolled-back-detach", null);
          const outcome = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* events.appendAgentEvents({ events: [rolledBack] });
                yield* projections.apply(rolledBack);
                return yield* Effect.fail("rollback");
              }),
            )
            .pipe(Effect.flip);
          expect(outcome).toBe("rollback");
          expect(yield* snapshot).toEqual(after);
          return after;
        }).pipe(Effect.provide(persisted));

        yield* Effect.gen(function* () {
          expect(yield* snapshot).toEqual(transferred);
          const replay = yield* ProjectionReplay.ProjectionReplay;
          expect((yield* replay.rebuild).valid).toBe(true);
          expect(yield* snapshot).toEqual(transferred);
        }).pipe(Effect.provide(withReplay));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("invalidates departed execution owners and catches up coalesced pages", () =>
    Effect.gen(function* () {
      yield* createProject(scope.projectId);
      const otherProjectId = ProjectId.make("other-execution-project");
      yield* createProject(otherProjectId);
      const childId = ThreadId.make("execution-evidence-child");
      const sourceId = ThreadId.make("other-project-source");
      for (const payload of [
        thread(scope.threadId),
        thread(childId),
        { ...thread(sourceId), projectId: otherProjectId },
      ]) {
        yield* commit([
          {
            id: EventId.make(`thread:${payload.id}`),
            threadId: payload.id,
            occurredAt: now,
            type: "thread.created",
            payload,
          },
        ]);
      }
      const original = providerThread(
        ProviderThreadId.make("provider-reassigned"),
        scope.threadId,
        null,
      );
      yield* commit([
        {
          id: EventId.make("provider-original"),
          threadId: scope.threadId,
          occurredAt: now,
          type: "provider-thread.updated",
          payload: original,
        },
      ]);
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const older = host.bind({ scope, version: "2", isCurrent: Effect.succeed(true) });
      const oldRevision = (yield* older.readWorkspace).revision;
      const evidence = host.bind({ scope, version: "3", isCurrent: Effect.succeed(true) });
      const baseline = yield* evidence.readWorkspace;
      const deliveries = yield* ContextDeliveryStore.ContextDeliveryStore;
      const collected = {
        pluginId: "example/execution",
        scope,
        evidenceVersion: "3" as const,
        revision: baseline.revision,
      };
      expect(yield* deliveries.checkSources([collected])).toEqual([]);
      const legacyWorker = host.bindProject({
        projectId: scope.projectId,
        workerId: "owners",
        isCurrent: Effect.succeed(true),
      });
      const legacyCursor = (yield* legacyWorker.readChanges({ limit: 1 })).cursor;
      const worker = host.bindProject({
        projectId: scope.projectId,
        workerId: "owners",
        version: "2",
        isCurrent: Effect.succeed(true),
      });
      for (const reader of [legacyWorker, worker]) {
        const checkpoint = yield* reader.readChanges({ limit: 1 });
        const previous = JSON.parse(checkpoint.cursor);
        delete previous.metadataVersion;
        const stale = JSON.stringify(previous);
        expect((yield* reader.awaitChange(stale).pipe(Effect.flip)).reason).toBe("stale");
        expect((yield* reader.readChanges({ cursor: stale, limit: 1 })).completeness).toBe(
          "resync-required",
        );
      }
      const resync = yield* worker.readChanges({ cursor: legacyCursor, limit: 1 });
      expect(resync.completeness).toBe("resync-required");
      yield* commit([
        {
          id: EventId.make("provider-moved"),
          threadId: sourceId,
          occurredAt: now,
          type: "provider-thread.updated",
          payload: { ...original, appThreadId: childId },
        },
      ]);
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      expect((yield* projections.findThread(scope.threadId))?.activeProviderThreadId).toBeNull();
      expect((yield* projections.findThread(childId))?.activeProviderThreadId).toBe(original.id);
      expect((yield* older.readWorkspace).revision).not.toBe(oldRevision);
      expect(
        (yield* older
          .readRecord({
            kind: "thread",
            id: scope.threadId,
            revision: oldRevision,
            offset: 0,
            limit: 128,
          })
          .pipe(Effect.flip)).reason,
      ).toBe("stale");
      expect(
        (yield* older.readChanges({ afterSequence: baseline.watermark, limit: 1 })).items,
      ).toMatchObject([{ eventType: "thread.invalidated" }]);
      const legacyFirst = yield* legacyWorker.readChanges({ cursor: legacyCursor, limit: 1 });
      const legacyNext = yield* legacyWorker.readChanges({ cursor: legacyFirst.cursor, limit: 1 });
      expect([...legacyFirst.items, ...legacyNext.items].map((row) => row.threadId)).toEqual([
        childId,
        scope.threadId,
      ]);
      expect(
        yield* deliveries.checkSources([
          { ...collected, evidenceVersion: "2", revision: oldRevision },
        ]),
      ).toHaveLength(1);
      expect((yield* evidence.readWorkspace).revision).not.toBe(baseline.revision);
      const refreshed = { ...collected, revision: (yield* evidence.readWorkspace).revision };
      expect(yield* deliveries.checkSources([collected, refreshed])).toEqual([collected]);
      expect((yield* evidence.query({ kind: "provider-thread", limit: 10 })).items).toEqual([]);
      const invalidations = yield* evidence.readChanges({
        afterSequence: baseline.watermark,
        limit: 10,
      });
      expect(invalidations.items).toMatchObject([
        { subject: "thread", eventType: "execution-evidence.invalidated" },
      ]);
      const first = yield* worker.readChanges({ cursor: resync.cursor, limit: 1 });
      expect(first.completeness).toBe("more");
      expect(first.items.map((item) => item.threadId)).toEqual([childId]);
      const second = yield* worker.readChanges({ cursor: first.cursor, limit: 1 });
      expect(second.items.map((item) => item.threadId)).toEqual([scope.threadId]);
      expect(second.items[0]?.sequence).toBe(first.items[0]?.sequence);
      const completed = yield* worker.readChanges({ cursor: second.cursor, limit: 1 });
      expect(completed.items).toEqual([]);
      expect(completed.completeness).toBe("complete");

      // Both latest invalidations move beyond the first page's watermark before it is resumed.
      yield* commit([
        {
          id: EventId.make("provider-returned"),
          threadId: sourceId,
          occurredAt: now,
          type: "provider-thread.updated",
          payload: original,
        },
      ]);
      expect((yield* projections.findThread(childId))?.activeProviderThreadId).toBeNull();
      expect((yield* projections.findThread(scope.threadId))?.activeProviderThreadId).toBe(
        original.id,
      );
      const overwritten = yield* worker.readChanges({ cursor: first.cursor, limit: 1 });
      expect(overwritten.watermark).toBe(first.watermark);
      expect(overwritten.completeness).toBe("complete");
      expect(overwritten.items).toEqual([]);
      const next = yield* worker.readChanges({ cursor: overwritten.cursor, limit: 1 });
      const nextSecond = yield* worker.readChanges({ cursor: next.cursor, limit: 1 });
      const final = yield* worker.readChanges({ cursor: nextSecond.cursor, limit: 1 });
      expect([...next.items, ...nextSecond.items].map((item) => item.threadId)).toEqual([
        childId,
        scope.threadId,
      ]);
      expect(next.items[0]!.sequence).toBeGreaterThan(first.watermark);
      expect(final.completeness).toBe("complete");
      expect(
        (yield* evidence
          .readRecord({
            kind: "provider-thread",
            id: original.id,
            revision: baseline.revision,
            offset: 0,
            limit: 100,
          })
          .pipe(Effect.flip)).reason,
      ).toBe("stale");
      const returned = yield* evidence.query({
        kind: "provider-thread",
        activeOnly: true,
        limit: 10,
      });
      expect(returned.items.map((item) => item.id)).toEqual([original.id]);
      expect(
        (yield* legacyWorker.readChanges({ cursor: final.cursor, limit: 1 }).pipe(Effect.flip))
          .reason,
      ).toBe("invalid-input");

      const detachedNode = node(NodeId.make("node-without-provider"));
      yield* commit([
        {
          id: EventId.make("detached-node-created"),
          threadId: scope.threadId,
          occurredAt: now,
          type: "node.updated",
          payload: detachedNode,
        },
      ]);
      const beforeNodeMove = yield* evidence.readWorkspace;
      yield* commit([
        {
          id: EventId.make("detached-node-moved"),
          threadId: childId,
          occurredAt: now,
          type: "node.updated",
          payload: { ...detachedNode, threadId: childId },
        },
      ]);
      expect((yield* evidence.query({ kind: "node", limit: 10 })).items).toEqual([]);
      expect(
        (yield* evidence
          .readRecord({
            kind: "node",
            id: detachedNode.id,
            revision: beforeNodeMove.revision,
            offset: 0,
            limit: 100,
          })
          .pipe(Effect.flip)).reason,
      ).toBe("stale");
      expect(
        (yield* evidence.readChanges({ afterSequence: beforeNodeMove.watermark, limit: 10 })).items,
      ).toMatchObject([{ subject: "thread", eventType: "execution-evidence.invalidated" }]);
      const childEvidence = host.bind({
        scope: { ...scope, threadId: childId },
        version: "3",
        isCurrent: Effect.succeed(true),
      });
      expect(
        (yield* childEvidence.query({ kind: "node", limit: 10 })).items.map((item) => item.id),
      ).toEqual([detachedNode.id]);
    }).pipe(Effect.provide(layer)),
  );
});
