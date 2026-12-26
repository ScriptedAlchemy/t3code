import {
  EventId,
  MessageId,
  ProjectId,
  ProviderSessionId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { assert, it } from "effect-rstest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as OrchestrationEventStore from "./OrchestrationEventStore.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const layerTest = OrchestrationEventStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const now = DateTime.makeUnsafe("2026-12-18T00:00:00.000Z");
const timestamp = DateTime.formatIso(now);
const projectId = ProjectId.make("pr-evidence-project");
const otherProjectId = ProjectId.make("pr-evidence-other-project");
const threadId = ThreadId.make("pr-evidence-thread");
const otherThreadId = ThreadId.make("pr-evidence-other-thread");
const providerInstanceId = ProviderInstanceId.make("pr-evidence-provider");
const scope = { projectId, threadId };
const link: ThreadPullRequestLink = {
  host: "github.com",
  repository: "example/repo",
  number: 7,
  url: "https://github.com/example/repo/pull/7",
  source: "manual",
  linkedAt: timestamp,
  snapshot: null,
  stack: null,
};
const thread: OrchestrationV2AppThread = {
  id: threadId,
  projectId,
  title: "PR evidence thread",
  createdBy: "user",
  creationSource: "web",
  providerInstanceId,
  modelSelection: { instanceId: providerInstanceId, model: "fixture" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  branch: "feature",
  worktreePath: null,
  pullRequests: [link],
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  deletedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
};

const eventHeader = { threadId, occurredAt: now };
const created: OrchestrationV2DomainEvent = {
  ...eventHeader,
  id: EventId.make("pr-evidence-created"),
  type: "thread.created",
  payload: thread,
};

it.effect("advances linked PR evidence on authorization changes and ABA transitions", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const revision = store.linkedPullRequestRevision(scope);
    const assertRevision = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
      const [appended] = yield* store.appendAgentEvents({ events: [event] });
      assert.strictEqual(yield* revision, appended!.sequence, event.id);
    });

    assert.strictEqual(yield* revision, 0);
    yield* assertRevision(created);
    yield* assertRevision({
      ...eventHeader,
      id: EventId.make("pr-evidence-retitle"),
      type: "thread.metadata-updated",
      payload: { ...thread, title: "Renamed" },
    });
    yield* assertRevision({
      ...eventHeader,
      id: EventId.make("pr-evidence-move-away"),
      type: "thread.metadata-updated",
      payload: { ...thread, projectId: otherProjectId },
    });
    yield* assertRevision({
      ...eventHeader,
      id: EventId.make("pr-evidence-move-back"),
      type: "thread.metadata-updated",
      payload: thread,
    });
    yield* assertRevision({
      ...eventHeader,
      id: EventId.make("pr-evidence-unlink"),
      type: "thread.pull-request-synced",
      payload: { ...thread, pullRequests: [] },
    });
    yield* assertRevision({
      ...eventHeader,
      id: EventId.make("pr-evidence-relink"),
      type: "thread.pull-request-synced",
      payload: thread,
    });
    yield* assertRevision({
      ...eventHeader,
      id: EventId.make("pr-evidence-refresh-link"),
      type: "thread.pull-request-link-updated",
      payload: {
        ...link,
        snapshot: {
          state: "open",
          title: "Linked PR",
          headBranch: "feature",
          baseBranch: "main",
          isDraft: false,
          updatedAt: null,
          syncedAt: timestamp,
        },
      },
    });
    yield* assertRevision({
      ...eventHeader,
      id: EventId.make("pr-evidence-delete"),
      type: "thread.deleted",
      payload: { ...thread, deletedAt: now },
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "ignores thread activity and unrelated streams, and advances on project updates and the prune floor",
  () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const revision = store.linkedPullRequestRevision(scope);
      const [initial] = yield* store.appendAgentEvents({ events: [created] });
      const messageId = MessageId.make("pr-evidence-message");
      const runId = RunId.make("pr-evidence-run");
      const traffic: ReadonlyArray<OrchestrationV2DomainEvent> = [
        {
          ...eventHeader,
          id: EventId.make("pr-evidence-message-updated"),
          type: "message.updated",
          payload: {
            id: messageId,
            threadId,
            runId: null,
            nodeId: null,
            createdBy: "user",
            creationSource: "web",
            role: "user",
            text: "Still active",
            attachments: [],
            streaming: true,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          ...eventHeader,
          id: EventId.make("pr-evidence-run-updated"),
          type: "run.updated",
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection: thread.modelSelection,
            providerThreadId: null,
            userMessageId: messageId,
            rootNodeId: null,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        {
          ...eventHeader,
          id: EventId.make("pr-evidence-turn-item-updated"),
          type: "turn-item.updated",
          payload: {
            id: TurnItemId.make("pr-evidence-turn-item"),
            type: "command_execution",
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "running",
            title: "Check status",
            input: "git status",
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          },
        },
        {
          ...eventHeader,
          id: EventId.make("pr-evidence-provider-session-detached"),
          type: "provider-session.detached",
          payload: {
            providerSessionId: ProviderSessionId.make("pr-evidence-session"),
            detachedAt: now,
          },
        },
        {
          ...created,
          id: EventId.make("pr-evidence-other-created"),
          threadId: otherThreadId,
          payload: {
            ...thread,
            id: otherThreadId,
            lineage: { ...thread.lineage, rootThreadId: otherThreadId },
          },
        },
      ];
      for (const event of traffic) {
        yield* store.appendAgentEvents({ events: [event] });
        assert.strictEqual(yield* revision, initial!.sequence, event.id);
      }

      const updateProject = (id: ProjectId) =>
        store.appendProjectEvent({
          eventId: EventId.make(`pr-evidence-project-update:${id}`),
          aggregateKind: "project",
          aggregateId: id,
          type: "project.meta-updated",
          occurredAt: timestamp,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: { projectId: id, title: "Renamed project", updatedAt: timestamp },
        });
      const projectChange = yield* updateProject(projectId);
      assert.strictEqual(yield* revision, projectChange.sequence);
      const unrelatedProjectChange = yield* updateProject(otherProjectId);
      assert.strictEqual(yield* revision, projectChange.sequence);

      yield* sql`
      INSERT INTO orchestration_v2_projection_metadata
        (projection_name, schema_version, last_sequence, updated_at)
      VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 1, ${unrelatedProjectChange.sequence}, ${timestamp})
    `;
      assert.strictEqual(yield* revision, unrelatedProjectChange.sequence);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "reads the linked PR revision in one SQLite statement using the partial evidence index",
  () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const [appended] = yield* store.appendAgentEvents({ events: [created] });
      const statements: Array<Statement.Statement<unknown>> = [];
      const revision = yield* store.linkedPullRequestRevision(scope).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) =>
          Effect.sync(() => {
            statements.push(statement);
            return statement;
          }),
        ),
      );
      assert.strictEqual(revision, appended!.sequence);
      assert.lengthOf(statements, 1);

      const [query, parameters] = statements[0]!.compile();
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${query}`,
        parameters,
      );
      assert.match(
        plan.map(({ detail }) => detail).join("\n"),
        /SEARCH orchestration_events USING (?:COVERING )?INDEX idx_orchestration_events_thread_pr_evidence \(stream_id=\?\)/,
      );
    }).pipe(Effect.provide(layerTest)),
);
