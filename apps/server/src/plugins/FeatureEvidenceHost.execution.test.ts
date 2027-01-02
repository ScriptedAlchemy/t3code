import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "effect-rstest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2ExecutionNodeJson,
  OrchestrationV2ProviderThreadJson,
  OrchestrationV2RuntimeRequestJson,
  OrchestrationV2SubagentJson,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  FeatureEvidence,
  FeatureEvidenceKind,
  FeatureEvidenceRecord,
} from "@t3tools/plugin-api/feature-evidence";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { materializeReplayTranscriptWorkspace } from "@t3tools/provider-testing/replayTranscript";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  makeDynamicToolItem,
  makeMessage,
  makeRun,
  makeTurnItem,
  nodeUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProviderEventIngestor from "../orchestration-v2/ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import { makeStepRetention } from "../orchestration-v2/StepRetention.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { ClaudeOrchestratorReplayHarness } from "../orchestration-v2/Adapters/ClaudeAdapter.testkit.ts";
import { CodexOrchestratorReplayHarness } from "../orchestration-v2/Adapters/CodexAdapter.testkit.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { findReplayFixture, runReplayFixture } from "../../testkit/ProviderReplayFixtures.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";
import * as DomainStore from "./DomainStore.ts";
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
  DomainStore.layer,
  ProjectStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  OrchestrationEventStore.layer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const layer = FeatureEvidenceHost.layer.pipe(
  Layer.provideMerge(stores),
  Layer.provide(SecureRandom.layerWebCrypto),
  Layer.provide(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(scope.environmentId),
    }),
  ),
);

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
  yield* events.publishCommitted([event]);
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
  it.effect("invalidates paged evidence and project workers when idle tools expire", () =>
    Effect.gen(function* () {
      yield* createProject(scope.projectId);
      const { threadId, projectId } = scope;
      const created = thread(threadId);
      yield* commit([
        {
          id: EventId.make("created"),
          threadId,
          occurredAt: now,
          type: "thread.created",
          payload: created,
        },
        ...[0, 1].map((ordinal) =>
          turnItemUpdatedEvent(
            `event:tool:${ordinal}`,
            makeDynamicToolItem(threadId, TurnItemId.make(`tool:${ordinal}`), now, { ordinal }),
          ),
        ),
      ]);
      const events = yield* OrchestrationEventStore.OrchestrationEventStore;
      const retention = makeStepRetention(
        yield* SqlClient.SqlClient,
        events.invalidateRetainedSteps,
      );
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const isCurrent = Effect.succeed(true);
      const evidence = host.bind({ scope, version: "3", isCurrent });
      const worker = host.bindProject({ projectId, workerId: "tools", version: "2", isCurrent });
      const cursor = (yield* worker.readChanges({ limit: 20 })).cursor;
      const query = { kind: "turn-item", turnItemFilter: "finished-tools", limit: 1 } as const;
      const page = yield* evidence.query(query);
      expect(page.nextCursor).toBeTruthy();
      const legacy = host.bind({ scope, version: "2", isCurrent });
      const domains = yield* DomainStore.DomainStore;
      const revision = domains.coreRevisions([threadId]);
      const before = yield* revision;
      const baseline = yield* evidence.readWorkspace;
      expect(yield* retention.deleteIdleSteps(DateTime.add(now, { days: 31 }), Effect.void)).toBe(
        2,
      );
      expect(
        (yield* evidence.query({ ...query, cursor: page.nextCursor! }).pipe(Effect.flip)).reason,
      ).toBe("stale");
      expect(
        (yield* evidence
          .readRecord({
            kind: "turn-item",
            id: page.items[0]!.id,
            offset: 0,
            limit: 32,
            revision: page.revision,
          })
          .pipe(Effect.flip)).reason,
      ).toBe("stale");
      expect(
        (yield* legacy.readChanges({ afterSequence: baseline.watermark, limit: 10 })).items,
      ).toMatchObject([{ eventType: "thread.invalidated" }]);
      expect((yield* revision)[0]!.revision).toBeGreaterThan(before[0]!.revision);
      const changes = yield* evidence.readChanges({ afterSequence: baseline.watermark, limit: 10 });
      expect(changes.items).toMatchObject([{ eventType: "execution-evidence.invalidated" }]);
      expect((yield* worker.readChanges({ cursor, limit: 10 })).items).toMatchObject([
        { threadId },
      ]);
      yield* commit([
        {
          id: EventId.make("renamed"),
          threadId,
          occurredAt: now,
          type: "thread.metadata-updated",
          payload: { ...created, title: "After retention" },
        },
      ]);
      expect(yield* events.latestApplicationSequence).toBeGreaterThan(changes.items[0]!.sequence);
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
        const grandchild = result.projections.get(child.childThreadId!)!.subagents[0]!;
        expect(request.initiatorThreadId).toBe(grandchild.childThreadId);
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
      // The reassigned provider also clears the departed thread's active selection, which is
      // visible thread metadata, so every declaration observes a new revision.
      expect((yield* older.readWorkspace).revision).not.toBe(oldRevision);
      expect((yield* evidence.readWorkspace).revision).not.toBe(baseline.revision);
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

describe("steps whose progress T3 saves in batches", () => {
  const layerSink = EventSink.layer.pipe(Layer.provide(EventStore.layer), Layer.provide(stores));
  const layerProgress = ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ProviderInstanceRegistry.layerEmpty,
        GitVcsDriver.layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "evidence-progress-" })),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
        IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
        ThreadCommandExecutor.layer,
      ),
    ),
    Layer.provideMerge(layerSink),
    Layer.provideMerge(layer),
  );
  const claude = ProviderDriverKind.make("claudeAgent");
  const providerThreadId = ProviderThreadId.make("claude-thread");
  const providerTurnId = ProviderTurnId.make("claude-turn");
  const encodeNode = Schema.encodeEffect(Schema.fromJsonString(OrchestrationV2ExecutionNodeJson));
  const decodeNode = Schema.decodeEffect(Schema.fromJsonString(OrchestrationV2ExecutionNodeJson));

  /** A running turn, with what the Claude adapter reports for a tool call: its node, then its item. */
  const claudeRun = Effect.gen(function* () {
    yield* createProject(scope.projectId);
    const { threadId } = scope;
    const sink = yield* EventSink.EventSinkV2;
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const attemptId = RunAttemptId.make("claude-attempt");
    const started = yield* sink.write({
      events: [
        threadCreatedEvent("created", thread(threadId)),
        runEvent(
          "run-created",
          "run.created",
          makeRun(threadId, runId, now, {
            status: "running",
            rootNodeId,
            activeAttemptId: attemptId,
            providerThreadId,
          }),
        ),
        {
          id: EventId.make("attempt-created"),
          threadId,
          occurredAt: now,
          type: "run-attempt.created",
          payload: {
            id: attemptId,
            runId,
            rootNodeId,
            attemptOrdinal: 1,
            providerInstanceId,
            providerThreadId,
            providerTurnId,
            reason: "initial",
            status: "running",
            startedAt: now,
            completedAt: null,
          },
        },
        nodeUpdatedEvent("root", {
          ...node(rootNodeId),
          parentNodeId: null,
          kind: "root_turn",
          countsForRun: true,
          providerThreadId,
        }),
      ],
    });
    const ingest = (event: Parameters<typeof ingestor.ingestNormalized>[0]["event"]) =>
      ingestor.ingestNormalized({
        providerSessionId: ProviderSessionId.make("claude-session"),
        providerInstanceId,
        threadId,
        runId,
        event,
      });
    const report = Effect.fn("ExecutionEvidenceTest.report")(function* (
      id: string,
      type: "file_change" | "command_execution",
      status: "running" | "completed",
    ) {
      const nodeId = NodeId.make(`node:${id}`);
      const itemId = TurnItemId.make(`item:${id}`);
      const completedAt = status === "running" ? null : DateTime.add(now, { seconds: 1 });
      const shared = {
        runId,
        nativeItemRef: { driver: claude, nativeId: id, strength: "strong" as const },
        providerThreadId,
        providerTurnId,
        status,
        startedAt: now,
        completedAt,
      };
      const fields = { ...shared, nodeId, updatedAt: completedAt ?? now };
      yield* ingest({
        type: "node.updated",
        driver: claude,
        node: { ...node(nodeId), ...shared, kind: "tool_call" },
      });
      yield* ingest({
        type: "turn_item.updated",
        driver: claude,
        turnItem:
          type === "file_change"
            ? makeTurnItem(threadId, itemId, now, { ...fields, type, fileName: "src/edited.ts" })
            : makeTurnItem(threadId, itemId, now, { ...fields, type, input: "ls", output: "" }),
      });
      return { nodeId, itemId };
    });
    const say = (text: string) =>
      ingest({
        type: "message.updated",
        driver: claude,
        message: makeMessage(threadId, MessageId.make("answer"), now, {
          runId,
          role: "assistant",
          streaming: true,
          text,
        }),
      });
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
    const isCurrent = Effect.succeed(true);
    const bind = (version: "2" | "3") => host.bind({ scope, version, isCurrent });
    return {
      threadId,
      report,
      say,
      startedAt: started.find(({ event }) => event.type === "run.created")!.sequence,
      /** T3's own thread view. It saves the thread's batch before it reads. */
      threadView: projections.getThreadProjection(threadId),
      bind,
      evidence: bind("3"),
      worker: host.bindProject({
        projectId: scope.projectId,
        workerId: "follower",
        version: "2",
        isCurrent,
      }),
    };
  });

  it.effect("answers with the nodes T3's own readers rebuild", () =>
    Effect.gen(function* () {
      const { report, threadView, evidence } = yield* claudeRun;
      const edit = yield* report("edit", "file_change", "completed");
      const command = yield* report("command", "command_execution", "completed");
      const running = yield* report("running-edit", "file_change", "running");
      const shown = new Map((yield* threadView).nodes.map((entry) => [entry.id, entry]));
      const sql = yield* SqlClient.SqlClient;
      const stored = yield* sql`SELECT node_id FROM orchestration_v2_projection_nodes`;
      // T3 stores the root alone, so every other node below is a rebuilt one.
      expect(stored).toEqual([{ node_id: rootNodeId }]);

      const ids = [edit, command, running].map(({ nodeId }) => nodeId);
      const list = Effect.fn(function* (filter: { activeOnly?: true; runId?: RunId }) {
        const found: Array<{ id: string; characters: number }> = [];
        let cursor: string | null = null;
        do {
          const page: Effect.Success<ReturnType<typeof evidence.query>> = yield* evidence.query({
            kind: "node",
            ...filter,
            limit: 2,
            ...(cursor === null ? {} : { cursor }),
          });
          found.push(...page.items);
          cursor = page.nextCursor;
        } while (cursor !== null);
        return found;
      });
      for (const filter of [{}, { runId }]) {
        const listed = yield* list(filter);
        expect(listed.map(({ id }) => id).toSorted()).toEqual([rootNodeId, ...ids].toSorted());
        for (const { id, characters } of listed) {
          const json = yield* encodeNode(shown.get(NodeId.make(id))!);
          expect(characters).toBe(json.length);
        }
      }
      expect((yield* list({ activeOnly: true })).map(({ id }) => id).toSorted()).toEqual(
        [rootNodeId, running.nodeId].toSorted(),
      );
      expect(yield* list({ runId: RunId.make("another-run") })).toEqual([]);

      const { revision } = yield* evidence.readWorkspace;
      for (const id of ids) {
        const json = yield* readJson(evidence, "node", id, revision);
        expect(yield* decodeNode(json)).toEqual(shown.get(id));
      }
      const batch = yield* evidence.readRecords!({ kind: "node", ids: [...ids, "gone"], revision });
      expect(batch.records.map(({ id }) => id)).toEqual(ids);
      expect(batch.omitted).toEqual([{ id: "gone", reason: "not-found" }]);
    }).pipe(Effect.provide(layerProgress)),
  );

  it.effect("names every step that changed since the run began", () =>
    Effect.gen(function* () {
      const { report, threadView, startedAt, bind, worker } = yield* claudeRun;
      const { cursor } = yield* worker.readChanges({ limit: 100 });
      const edit = yield* report("edit", "file_change", "running");
      yield* threadView;
      const command = yield* report("command", "command_execution", "completed");
      yield* report("edit", "file_change", "completed");
      yield* threadView;
      for (const version of ["3", "2"] as const) {
        const reader = bind(version);
        const { watermark } = yield* reader.readWorkspace;
        // One change a page: changes saved together must not share a position.
        const changes: Array<{ sequence: number; eventType: string; entityId: string | null }> = [];
        let afterSequence = startedAt;
        for (let more = true; more;) {
          const page = yield* reader.readChanges({
            afterSequence,
            throughSequence: watermark,
            limit: 1,
          });
          changes.push(...page.items);
          afterSequence = page.nextSequence;
          more = page.completeness === "more";
        }
        const steps = changes.filter(({ eventType }) => eventType === "turn-item.updated");
        expect(steps.map(({ entityId }) => entityId).toSorted()).toEqual(
          [edit.itemId, command.itemId].toSorted(),
        );
        // A change without a name makes a plugin give up on the history it read.
        expect(changes.filter(({ eventType }) => eventType.endsWith(".invalidated"))).toEqual([]);
        const sequences = changes.map(({ sequence }) => sequence);
        expect(sequences).toEqual([...new Set(sequences)].toSorted((a, b) => a - b));
      }
      const followed = [];
      for (let next: string | undefined = cursor; next !== undefined;) {
        const page: Effect.Success<ReturnType<typeof worker.readChanges>> =
          yield* worker.readChanges({ cursor: next, limit: 1 });
        followed.push(...page.items);
        next = page.completeness === "more" ? page.cursor : undefined;
      }
      expect(followed.map(({ eventType }) => eventType).toSorted()).toEqual([
        "node.updated",
        "node.updated",
        "turn-item.updated",
        "turn-item.updated",
      ]);
    }).pipe(Effect.provide(layerProgress)),
  );

  it.effect(
    "keeps the changes of one thread out of another's feed, and after what that one read",
    () =>
      Effect.gen(function* () {
        const { report, evidence, startedAt } = yield* claudeRun;
        const sink = yield* EventSink.EventSinkV2;
        const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
        const edit = yield* report("edit", "file_change", "running");
        const sibling = ThreadId.make("sibling-thread");
        yield* sink.write({ events: [threadCreatedEvent("sibling", thread(sibling))] });
        const other = host.bind({
          scope: { ...scope, threadId: sibling },
          version: "3",
          isCurrent: Effect.succeed(true),
        });
        // The edit was reported before this position, and is saved by the next read.
        const { watermark } = yield* other.readWorkspace;
        const { items } = yield* evidence.readChanges({ afterSequence: watermark, limit: 100 });
        expect(items.map(({ entityId }) => entityId)).toEqual([edit.nodeId, edit.itemId]);
        const all = { afterSequence: startedAt, limit: 100 };
        expect((yield* other.readChanges(all)).items).toMatchObject([{ entityId: sibling }]);
      }).pipe(Effect.provide(layerProgress)),
  );

  it.effect("shows a step within the gap, to every read that starts a snapshot", () =>
    Effect.gen(function* () {
      const { report, evidence, bind, worker, threadId } = yield* claudeRun;
      const itemsOf = (version: "2" | "3") =>
        bind(version)
          .query({ kind: "turn-item", limit: 100 })
          .pipe(Effect.map(({ items }) => items.map(({ id }) => id)));
      // Nothing was saved lately, so the first step shows at once.
      const edit = yield* report("edit", "file_change", "running");
      expect(yield* itemsOf("3")).toEqual([edit.itemId]);

      // The next one waits for the gap, so a busy agent does not make each read stale.
      const before = yield* evidence.readWorkspace;
      const command = yield* report("command", "command_execution", "running");
      expect((yield* evidence.readWorkspace).revision).toBe(before.revision);
      yield* TestClock.adjust("5 seconds");
      // A read bound to a snapshot keeps it.
      const bound = { kind: "turn-item", limit: 100, revision: before.revision } as const;
      expect((yield* evidence.query(bound)).items).toHaveLength(1);
      expect((yield* evidence.query(bound)).items).toHaveLength(1);
      // While a plugin uses a snapshot, no read ends it. Once it rests, the next one saves.
      expect(yield* itemsOf("2")).toEqual([edit.itemId]);
      yield* TestClock.adjust("1 second");
      expect(yield* itemsOf("2")).toEqual([command.itemId, edit.itemId].toSorted());
      expect((yield* evidence.query(bound).pipe(Effect.flip)).reason).toBe("stale");

      const after = yield* evidence.readWorkspace;
      yield* report("edit", "file_change", "completed");
      yield* TestClock.adjust("5 seconds");
      const changed = yield* evidence.readChanges({ afterSequence: after.watermark, limit: 100 });
      expect(changed.items.map(({ entityId }) => entityId)).toContain(edit.itemId);

      // The project feed saves first too, with no worker waiting.
      const { cursor } = yield* worker.readChanges({ limit: 100 });
      yield* report("command", "command_execution", "completed");
      yield* TestClock.adjust("5 seconds");
      expect((yield* worker.readChanges({ cursor, limit: 100 })).items).toContainEqual(
        expect.objectContaining({ threadId, eventType: "turn-item.updated" }),
      );
    }).pipe(Effect.provide(layerProgress)),
  );

  it.effect("wakes a waiting worker for a step, and not for text that streams", () =>
    Effect.gen(function* () {
      const { report, worker, evidence, say } = yield* claudeRun;
      const first = yield* worker.readChanges({ limit: 100 });
      const waiting = yield* worker.awaitChange(first.cursor).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* report("edit", "file_change", "running");
      yield* Fiber.join(waiting).pipe(Effect.timeout("5 seconds"), TestClock.withLive);
      const { cursor } = yield* worker.readChanges({ cursor: first.cursor, limit: 100 });

      // Saving each delta would undo T3's batches, and the save would wake the worker that read it.
      const { revision } = yield* evidence.readWorkspace;
      yield* say("one");
      yield* say("one two");
      yield* TestClock.adjust("5 seconds");
      expect((yield* evidence.readWorkspace).revision).toBe(revision);
      expect((yield* worker.readChanges({ cursor, limit: 100 })).items).toEqual([]);
    }).pipe(Effect.provide(layerProgress)),
  );

  it.effect("forgets what a run reported once T3 stops reading it", () =>
    Effect.gen(function* () {
      const { report, evidence } = yield* claudeRun;
      const sink = yield* EventSink.EventSinkV2;
      const revision = evidence.readWorkspace.pipe(Effect.map((workspace) => workspace.revision));
      // T3 saves the whole batch 10 seconds after its first record, so stay within that.
      const savesAfter = Effect.fn(function* (wait: "6 seconds" | "2 seconds") {
        const before = yield* revision;
        yield* report("edit", "file_change", "running");
        yield* TestClock.adjust(wait);
        return (yield* revision) !== before;
      });
      yield* report("edit", "file_change", "running");
      expect(yield* savesAfter("6 seconds")).toBe(false);
      yield* sink.consumeProviderEvents(
        Stream.empty,
        () => Effect.void,
        Effect.succeed(true),
        runId,
      );
      expect(yield* savesAfter("2 seconds")).toBe(true);
    }).pipe(Effect.provide(layerProgress)),
  );

  it.effect("lists one node for two items that name it, and seeks records by id", () =>
    Effect.gen(function* () {
      const { report, threadView, evidence } = yield* claudeRun;
      const first = yield* report("first", "file_change", "completed");
      const second = yield* report("second", "command_execution", "completed");
      yield* threadView;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET node_id = ${first.nodeId}
        WHERE turn_item_id = ${second.itemId}`;
      const page = yield* evidence.query({ kind: "node", limit: 100 });
      expect(page.items.map(({ id }) => id)).toEqual([rootNodeId, first.nodeId]);
      const { records } = yield* evidence.readRecords!({
        kind: "node",
        ids: [first.nodeId],
        revision: page.revision,
      });
      const shown = (yield* threadView).nodes.find(({ id }) => id === first.nodeId);
      expect(yield* Effect.forEach(records, ({ json }) => decodeNode(json))).toEqual([shown]);

      // A thread holds many more nodes than one call asks for. Explain the query the read ran.
      const { queries, trace } = traceSqlRouting();
      yield* trace(
        evidence.readRecords!({ kind: "node", ids: [first.nodeId], revision: page.revision }),
      );
      const batch = queries.find(({ query }) => query.includes("AS MATERIALIZED"))!;
      const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${batch.query}`);
      const nodeTable = plan.filter(({ detail }) =>
        /(SEARCH|SCAN) orchestration_v2_projection_nodes/.test(detail),
      );
      expect(nodeTable.length).toBeGreaterThan(0);
      for (const { detail } of nodeTable) expect(detail).toContain("(node_id=?)");
    }).pipe(Effect.provide(layerProgress)),
  );

  it.effect(
    "starts each page of nodes where the last one ended, over stored and rebuilt ones",
    () =>
      Effect.gen(function* () {
        const { report, threadView, evidence, threadId } = yield* claudeRun;
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const other = RunId.make("a-run");
        const stored = [null, null, other, other, other, runId, runId].map((owner, index) => ({
          ...node(NodeId.make(`stored:${9 - index}`)),
          runId: owner,
        }));
        yield* sink.write({ events: stored.map((entry) => nodeUpdatedEvent(entry.id, entry)) });
        for (const id of ["a", "b", "c"]) yield* report(id, "file_change", "completed");
        const shown = (yield* threadView).nodes;
        const list = Effect.fn(function* (filter: { runId?: RunId }, limit: number) {
          const ids: Array<string> = [];
          let cursor: string | null = null;
          do {
            const page: Effect.Success<ReturnType<typeof evidence.query>> = yield* evidence.query({
              kind: "node",
              ...filter,
              limit,
              ...(cursor === null ? {} : { cursor }),
            });
            ids.push(...page.items.map(({ id }) => id));
            cursor = page.nextCursor;
          } while (cursor !== null);
          return ids;
        });
        const { queries, trace } = traceSqlRouting();
        for (const limit of [1, 2, 3, 100]) {
          expect((yield* trace(list({}, limit))).toSorted()).toEqual(
            shown.map(({ id }) => id).toSorted(),
          );
          expect((yield* list({ runId }, limit)).toSorted()).toEqual(
            shown.flatMap((entry) => (entry.runId === runId ? [entry.id] : [])).toSorted(),
          );
        }
        // The keys a page seeks by, so that no page reads the ones before it.
        const seeks = new Set<string>();
        for (const query of new Set(queries.map((entry) => entry.query)))
          if (/LIMIT \?/.test(query) && /projection_(nodes|turn_items)/.test(query))
            for (const { detail } of yield* sql.unsafe<{ detail: string }>(
              `EXPLAIN QUERY PLAN ${query}`,
            )) {
              expect(detail).not.toContain("TEMP B-TREE");
              for (const [, keys] of detail.matchAll(/\((thread_id=.*>.*)\)$/g)) seeks.add(keys!);
            }
        expect([...seeks].toSorted()).toEqual([
          "thread_id=? AND (ordinal,turn_item_id)>(?,?)",
          "thread_id=? AND run_id=? AND rowid>?",
          "thread_id=? AND run_id>?",
        ]);
        expect(threadId).toBe(scope.threadId);
      }).pipe(Effect.provide(layerProgress)),
  );

  it.effect("names no record until a plugin reads evidence, and then admits the gap", () =>
    Effect.gen(function* () {
      yield* createProject(scope.projectId);
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const run = makeRun(scope.threadId, runId, now, { status: "running", rootNodeId });
      yield* sink.write({
        events: [
          threadCreatedEvent("created", thread(scope.threadId)),
          runEvent("run", "run.created", run),
        ],
      });
      const save = Effect.fn(function* (id: string) {
        const item = makeDynamicToolItem(scope.threadId, TurnItemId.make(id), now, { runId });
        yield* sink.write({ events: [turnItemUpdatedEvent(id, item)] });
        yield* sink.flushProviderEvents([scope.threadId]);
      });
      yield* save("before");
      expect(yield* sql`SELECT * FROM orchestration_v2_progress_changes`).toEqual([]);
      const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
      const bind = (version: "2" | "3") =>
        host.bind({ scope, version, isCurrent: Effect.succeed(true) });
      const [current, older] = [bind("3"), bind("2")];
      yield* save("after");
      const read = (reader: FeatureEvidence["Service"]) =>
        reader
          .readChanges({ afterSequence: 0, limit: 100 })
          .pipe(
            Effect.map(({ items }) =>
              items.slice(-2).map(({ eventType, entityId }) => [eventType, entityId]),
            ),
          );
      const named = ["turn-item.updated", "after"];
      expect(yield* read(current)).toEqual([["execution-evidence.invalidated", null], named]);
      expect(yield* read(older)).toEqual([["thread.invalidated", null], named]);
    }).pipe(Effect.provide(layerProgress)),
  );

  // T3's thread view rebuilds steps in TypeScript, and its narrower reads in the SQL plugins share.
  it.effect.each(["tool_call_read_only", "subagent", "thread_rollback"])(
    "agrees with the thread view on the nodes of a recorded run: %s",
    (fixtureName) =>
      Effect.gen(function* () {
        const fixture = findReplayFixture(fixtureName)!;
        const result = yield* runReplayFixture({
          fixtureName: fixture.name,
          buildInput: fixture.buildInput,
          driver: fixture.providers.find((provider) => provider.driver === "claudeAgent")!,
          harness: ClaudeOrchestratorReplayHarness,
          materializeWorkspace: (transcript, workspace) =>
            Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
        }).pipe(Effect.provide(NodeCrypto.layerSecureRandom));
        yield* Effect.gen(function* () {
          const threads = [...result.projections.values()].map((projection) => projection.thread);
          yield* createProject(threads[0]!.projectId);
          const sink = yield* EventSink.EventSinkV2;
          for (const change of result.domainEvents) yield* sink.write({ events: [change] });
          const sql = yield* SqlClient.SqlClient;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
          const compare = Effect.fn(function* () {
            let rebuilt = 0;
            for (const { id, projectId } of threads) {
              const shown = (yield* projections.getThreadProjection(id)).nodes;
              const evidence = host.bind({
                scope: { ...scope, projectId, threadId: id },
                version: "3",
                isCurrent: Effect.succeed(true),
              });
              const page = yield* evidence.query({ kind: "node", limit: 100 });
              expect(page.completeness).toBe("complete");
              const ids = page.items.map((item) => item.id);
              const records =
                ids.length === 0
                  ? []
                  : (yield* evidence.readRecords!({ kind: "node", ids, revision: page.revision }))
                      .records;
              const served = yield* Effect.forEach(records, ({ json }) => decodeNode(json));
              const byId = (nodes: ReadonlyArray<OrchestrationV2ExecutionNode>) =>
                nodes.toSorted((a, b) => (a.id < b.id ? -1 : 1));
              expect(byId(served)).toEqual(byId(shown));
              const [stored] = yield* sql<{ count: number }>`
                SELECT COUNT(*) AS count FROM orchestration_v2_projection_nodes WHERE thread_id = ${id}`;
              rebuilt += served.length - stored!.count;
            }
            return rebuilt;
          });
          expect(yield* compare()).toBeGreaterThan(0);
          yield* sql`DELETE FROM orchestration_v2_projection_nodes WHERE kind = 'root_turn'`;
          expect(yield* compare(), "a run without a saved root").toBeGreaterThan(0);
          yield* sql`DELETE FROM orchestration_v2_projection_run_attempts`;
          yield* sql`DELETE FROM orchestration_v2_projection_runs`;
          expect(yield* compare(), "a deleted run").toBe(0);
        }).pipe(Effect.provide(layerProgress));
      }),
  );
});
