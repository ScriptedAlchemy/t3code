import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type ThreadPolicyBinding,
  type ThreadPolicyWorkOwner,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DomainStore from "./DomainStore.ts";
import { captureRelatedWork } from "./ThreadPolicyRelatedWork.ts";

const database = SqlitePersistence.layerMemory;
const stores = Layer.mergeAll(ProjectionStore.layer, EventStore.layer, DomainStore.layer).pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(database),
);
const layerTest = EventSink.layer.pipe(Layer.provideMerge(stores));
const now = DateTime.makeUnsafe("2026-12-01T06:00:00.000Z");
const providerInstanceId = ProviderInstanceId.make("policy-work-fixture");
const binding: ThreadPolicyBinding = {
  kind: { pluginId: "fixture.policy-work", localId: "review", contractVersion: "1" },
  revision: 1,
  configVersion: 1,
  config: {},
};
const owner: ThreadPolicyWorkOwner = {
  pluginId: binding.kind.pluginId,
  domainId: "review",
  kindLocalId: binding.kind.localId,
  kindContractVersion: binding.kind.contractVersion,
  bindingRevision: binding.revision,
  key: "reviewer",
};

const runEvent = (run: OrchestrationV2Run): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:${run.id}:${run.status}`),
  type: "run.updated",
  threadId: run.threadId,
  runId: run.id,
  occurredAt: now,
  payload: run,
});
const taskEvent = (task: OrchestrationV2Subagent): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:${task.id}:${task.status}`),
  type: "subagent.updated",
  threadId: task.threadId,
  occurredAt: now,
  payload: task,
});

const seed = Effect.fn("ThreadPolicyRelatedWork.test.seed")(function* (name: string) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const parentId = ThreadId.make(`${name}:parent`);
  const childId = ThreadId.make(`${name}:child`);
  const sourceId = RunId.make(`${name}:source`);
  const sourceRootNodeId = NodeId.make(`${name}:root`);
  const taskId = NodeId.make(`${name}:task`);
  const parent: OrchestrationV2AppThread = {
    id: parentId,
    projectId: ProjectId.make(`${name}:project`),
    createdBy: "user",
    creationSource: "web",
    title: "Policy work fixture",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "fixture" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: parentId },
    forkedFrom: null,
    policyBinding: binding,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
  };
  const { policyBinding: _policyBinding, ...unbound } = parent;
  const child: OrchestrationV2AppThread = {
    ...unbound,
    id: childId,
    lineage: { parentThreadId: parentId, relationshipToParent: "subagent", rootThreadId: parentId },
    forkedFrom: { type: "node", nodeId: taskId },
  };
  const source: OrchestrationV2Run = {
    id: sourceId,
    threadId: parentId,
    ordinal: 1,
    providerInstanceId,
    modelSelection: parent.modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`${name}:source-message`),
    rootNodeId: sourceRootNodeId,
    activeAttemptId: null,
    status: "completed",
    requestedAt: now,
    startedAt: now,
    completedAt: now,
    checkpointId: null,
    contextHandoffId: null,
  };
  const task: OrchestrationV2Subagent = {
    id: taskId,
    threadId: parentId,
    runId: sourceId,
    parentNodeId: sourceRootNodeId,
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId,
    providerThreadId: null,
    childThreadId: childId,
    nativeTaskRef: null,
    prompt: "Review",
    title: null,
    model: null,
    status: "running",
    result: null,
    policyOwnership: owner,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  };
  const execution = {
    ...source,
    id: RunId.make(`${name}:owned-run`),
    threadId: childId,
    ordinal: 2,
    userMessageId: MessageId.make(`${name}:owned-message`),
    rootNodeId: null,
    status: "queued",
    startedAt: null,
    completedAt: null,
    delegatedTaskId: taskId,
    policyWork: {
      parentThreadId: parentId,
      parentRunId: sourceId,
      taskId,
      owner,
      key: "follow-up",
      commandId: CommandId.make(`${name}:enqueue`),
      queuedOrdinal: 2,
    },
  } satisfies OrchestrationV2Run;
  for (const thread of [parent, child])
    yield* projections.apply({
      id: EventId.make(`${thread.id}:created`),
      type: "thread.created",
      threadId: thread.id,
      occurredAt: now,
      payload: thread,
    });
  for (const event of [runEvent(source), taskEvent(task), runEvent(execution)])
    yield* projections.apply(event);
  return { parent, child, source, task, execution };
});

it.layer(layerTest)("policy child work persistence", (it) => {
  it.effect(
    "keeps immutable ownership through stale updates without granting it to legacy identities",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const { parent, child, task, execution } = yield* seed("provenance");
        const beforeChild = yield* projections.getThreadProjection(child.id);
        const beforeParent = yield* projections.getThreadProjection(parent.id);
        const { policyWork: _policyWork, ...staleRun } = execution;
        const { policyOwnership: _policyOwnership, ...staleTask } = task;
        const staleRunEvent = runEvent({ ...staleRun, status: "starting" });
        const staleTaskEvent = taskEvent({ ...staleTask, status: "waiting" });
        yield* projections.apply(staleRunEvent);
        yield* projections.apply(staleTaskEvent);
        assert.deepEqual(
          (yield* projections.getRun(child.id, execution.id))?.policyWork,
          execution.policyWork,
        );
        assert.deepEqual(
          ProjectionStore.applyToProjection(beforeChild, staleRunEvent).runs[0]?.policyWork,
          execution.policyWork,
        );
        assert.deepEqual(
          (yield* projections.getThreadRecords(parent.id, ["subagents"])).subagents[0]
            ?.policyOwnership,
          owner,
        );
        assert.deepEqual(
          ProjectionStore.applyToProjection(beforeParent, staleTaskEvent).subagents[0]
            ?.policyOwnership,
          owner,
        );
        yield* projections.apply(
          runEvent({ ...execution, policyWork: { ...execution.policyWork, key: "forged" } }),
        );
        assert.deepEqual(
          (yield* projections.getRun(child.id, execution.id))?.policyWork,
          execution.policyWork,
        );
        const legacy = {
          ...staleRun,
          id: RunId.make("provenance:legacy"),
          ordinal: execution.ordinal + 1,
          userMessageId: MessageId.make("provenance:legacy-message"),
        };
        yield* projections.apply(runEvent(legacy));
        yield* projections.apply(runEvent({ ...legacy, policyWork: execution.policyWork }));
        assert.isUndefined((yield* projections.getRun(child.id, legacy.id))?.policyWork);
        yield* projections.apply(
          taskEvent({ ...staleTask, id: NodeId.make("provenance:legacy-task") }),
        );
        yield* projections.apply(taskEvent({ ...task, id: NodeId.make("provenance:legacy-task") }));
        assert.isUndefined(
          (yield* projections.getThreadRecords(parent.id, ["subagents"], {
            subagentIds: [NodeId.make("provenance:legacy-task")],
          })).subagents[0]?.policyOwnership,
        );
        yield* projections.apply(
          runEvent({ ...execution, userMessageId: MessageId.make("provenance:changed-message") }),
        );
        assert.isUndefined((yield* projections.getRun(child.id, execution.id))?.policyWork);
      }),
  );

  it.effect("preserves creation origin without adding it to previously recorded runs", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { child, execution } = yield* seed("initial-provenance");
      const initial = {
        ...execution,
        id: RunId.make("initial-provenance:initial-run"),
        ordinal: 1,
        userMessageId: MessageId.make("initial-provenance:initial-message"),
        policyWork: {
          ...execution.policyWork,
          key: "initial",
          commandId: CommandId.make("initial-provenance:create"),
          queuedOrdinal: 1,
          origin: "create",
        },
      } satisfies OrchestrationV2Run;
      yield* projections.apply(runEvent(initial));
      const beforeChild = yield* projections.getThreadProjection(child.id);
      const { origin: _origin, ...withoutOrigin } = initial.policyWork;
      const staleInitialEvent = runEvent({
        ...initial,
        status: "starting",
        policyWork: withoutOrigin,
      });
      yield* projections.apply(staleInitialEvent);
      assert.deepEqual(
        (yield* projections.getRun(child.id, initial.id))?.policyWork,
        initial.policyWork,
      );
      assert.deepEqual(
        ProjectionStore.applyToProjection(beforeChild, staleInitialEvent).runs.find(
          (run) => run.id === initial.id,
        )?.policyWork,
        initial.policyWork,
      );

      const forgedOriginEvent = runEvent({
        ...execution,
        policyWork: { ...execution.policyWork, origin: "create" },
      });
      yield* projections.apply(forgedOriginEvent);
      assert.deepEqual(
        (yield* projections.getRun(child.id, execution.id))?.policyWork,
        execution.policyWork,
      );
      assert.deepEqual(
        ProjectionStore.applyToProjection(beforeChild, forgedOriginEvent).runs.find(
          (run) => run.id === execution.id,
        )?.policyWork,
        execution.policyWork,
      );

      const { policyWork: _policyWork, ...unowned } = execution;
      const legacy = {
        ...unowned,
        id: RunId.make("initial-provenance:legacy-run"),
        ordinal: 3,
        userMessageId: MessageId.make("initial-provenance:legacy-message"),
      };
      yield* projections.apply(runEvent(legacy));
      const beforeLegacy = yield* projections.getThreadProjection(child.id);
      const adoptionEvent = runEvent({ ...legacy, policyWork: initial.policyWork });
      yield* projections.apply(adoptionEvent);
      assert.isUndefined((yield* projections.getRun(child.id, legacy.id))?.policyWork);
      assert.isUndefined(
        ProjectionStore.applyToProjection(beforeLegacy, adoptionEvent).runs.find(
          (run) => run.id === legacy.id,
        )?.policyWork,
      );
    }),
  );

  it.effect("includes creation executions only for format 12 snapshots", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const domains = yield* DomainStore.DomainStore;
      const { parent, execution } = yield* seed("initial-snapshot");
      const initial = {
        ...execution,
        id: RunId.make("initial-snapshot:initial-run"),
        ordinal: 1,
        userMessageId: MessageId.make("initial-snapshot:initial-message"),
        policyWork: {
          ...execution.policyWork,
          key: "initial",
          queuedOrdinal: 1,
          origin: "create",
        },
      } satisfies OrchestrationV2Run;
      yield* projections.apply(runEvent(initial));
      const input = {
        thread: parent,
        binding,
        domainId: owner.domainId,
        coreRevisions: yield* domains.coreRevisions([parent.id]),
        supportsRelatedWorkInterrupts: false,
        supportsInitialRelatedWork: false,
      };
      const followUp = {
        key: execution.policyWork.key,
        runId: execution.id,
        messageId: execution.userMessageId,
        status: execution.status,
      };
      const legacy = yield* captureRelatedWork(input);
      assert.deepEqual(legacy.relatedWork[0]?.executions, [followUp]);
      const current = yield* captureRelatedWork({ ...input, supportsInitialRelatedWork: true });
      assert.deepEqual(current.relatedWork[0]?.executions, [
        {
          key: initial.policyWork.key,
          runId: initial.id,
          messageId: initial.userMessageId,
          status: initial.status,
          origin: "create",
        },
        followUp,
      ]);
    }),
  );

  it.effect("captures an exact running attempt and turn only for format 11", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const domains = yield* DomainStore.DomainStore;
      const { parent, child, execution } = yield* seed("active-snapshot");
      const rootNodeId = NodeId.make("active-snapshot:root");
      const attemptId = RunAttemptId.make("active-snapshot:attempt");
      const providerThreadId = ProviderThreadId.make("active-snapshot:provider-thread");
      const providerTurnId = ProviderTurnId.make("active-snapshot:turn");
      const activeRun = {
        ...execution,
        rootNodeId,
        activeAttemptId: attemptId,
        providerThreadId,
        status: "running",
        startedAt: now,
      } satisfies OrchestrationV2Run;
      const providerTurn = {
        id: providerTurnId,
        providerThreadId,
        nodeId: rootNodeId,
        runAttemptId: attemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running" as const,
        startedAt: now,
        completedAt: null,
      };
      const turnEvent = {
        id: EventId.make("active-snapshot:turn-event"),
        type: "provider-turn.updated",
        threadId: child.id,
        occurredAt: now,
        payload: providerTurn,
      } satisfies OrchestrationV2DomainEvent;
      const attemptEvent = {
        id: EventId.make("active-snapshot:attempt-event"),
        type: "run-attempt.updated",
        threadId: child.id,
        occurredAt: now,
        payload: {
          id: attemptId,
          runId: activeRun.id,
          rootNodeId,
          attemptOrdinal: 1,
          providerInstanceId,
          providerThreadId,
          providerTurnId: null,
          reason: "initial",
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      } satisfies OrchestrationV2DomainEvent;
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        runEvent(activeRun),
        attemptEvent,
        {
          id: EventId.make("active-snapshot:provider-thread-event"),
          type: "provider-thread.updated",
          threadId: child.id,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId,
            providerSessionId: ProviderSessionId.make("active-snapshot:session"),
            appThreadId: child.id,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: activeRun.ordinal,
            lastRunOrdinal: activeRun.ordinal,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        turnEvent,
      ];
      for (const event of events) yield* projections.apply(event);
      const input = {
        thread: parent,
        binding,
        domainId: owner.domainId,
        coreRevisions: yield* domains.coreRevisions([parent.id]),
        supportsRelatedWorkInterrupts: true,
        supportsInitialRelatedWork: false,
      };
      const captured = yield* captureRelatedWork(input);
      const expectedActive = {
        attemptId,
        providerThreadId,
        providerTurnId,
      };
      assert.deepEqual(captured.relatedWork[0]?.executions[0]?.active, expectedActive);
      const legacy = yield* captureRelatedWork({ ...input, supportsRelatedWorkInterrupts: false });
      assert.notProperty(legacy.relatedWork[0]?.executions[0], "active");
      yield* projections.apply({
        ...attemptEvent,
        payload: {
          ...attemptEvent.payload,
          providerTurnId: ProviderTurnId.make("active-snapshot:wrong-turn"),
        },
      });
      assert.isUndefined((yield* captureRelatedWork(input)).relatedWork[0]?.executions[0]?.active);
      yield* projections.apply(attemptEvent);
      yield* projections.apply({
        ...turnEvent,
        payload: {
          ...providerTurn,
          id: ProviderTurnId.make("active-snapshot:completed-turn"),
          ordinal: 2,
          status: "completed",
          completedAt: now,
        },
      });
      assert.deepEqual(
        (yield* captureRelatedWork(input)).relatedWork[0]?.executions[0]?.active,
        expectedActive,
      );
      const secondTurn = {
        ...providerTurn,
        id: ProviderTurnId.make("active-snapshot:second-live-turn"),
        ordinal: 3,
      };
      yield* projections.apply({ ...turnEvent, payload: secondTurn });
      assert.isUndefined((yield* captureRelatedWork(input)).relatedWork[0]?.executions[0]?.active);
      yield* projections.apply({
        ...turnEvent,
        payload: { ...secondTurn, status: "completed", completedAt: now },
      });
      assert.deepEqual(
        (yield* captureRelatedWork(input)).relatedWork[0]?.executions[0]?.active,
        expectedActive,
      );
      yield* projections.apply({
        ...turnEvent,
        payload: { ...providerTurn, nodeId: NodeId.make("active-snapshot:other-root") },
      });
      assert.isUndefined((yield* captureRelatedWork(input)).relatedWork[0]?.executions[0]?.active);
      yield* projections.apply(turnEvent);
      yield* projections.apply({
        ...turnEvent,
        payload: { ...providerTurn, runAttemptId: RunAttemptId.make("another-attempt") },
      });
      assert.isUndefined((yield* captureRelatedWork(input)).relatedWork[0]?.executions[0]?.active);
      yield* projections.apply(turnEvent);
      yield* projections.apply(runEvent({ ...activeRun, status: "waiting" }));
      assert.isUndefined((yield* captureRelatedWork(input)).relatedWork[0]?.executions[0]?.active);
      yield* projections.apply(runEvent(activeRun));
      for (let index = 0; index < 256; index++)
        yield* projections.apply({
          ...turnEvent,
          payload: {
            ...providerTurn,
            id: ProviderTurnId.make(`active-snapshot:overflow-turn-${index}`),
            ordinal: index + 4,
          },
        });
      const oversized = yield* captureRelatedWork(input).pipe(Effect.result);
      assert.isTrue(Result.isFailure(oversized));
      if (Result.isFailure(oversized))
        assert.strictEqual(oversized.failure.reason, "invalid-decision");
    }),
  );
  it.effect(
    "captures exact executions and read sets while excluding inherited user-task ownership",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const domains = yield* DomainStore.DomainStore;
        const sql = yield* SqlClient.SqlClient;
        const { parent, child, source, task, execution } = yield* seed("snapshot");
        yield* projections.apply(
          taskEvent({ ...task, id: NodeId.make("snapshot:user-follow-up"), createdBy: "user" }),
        );
        const { policyWork: _policyWork, ...unowned } = execution;
        yield* projections.apply(
          runEvent({
            ...unowned,
            id: RunId.make("snapshot:user-run"),
            ordinal: 3,
            userMessageId: MessageId.make("snapshot:user-message"),
          }),
        );
        yield* domains.bumpCoreRevisions([parent.id, child.id]);
        const input = {
          thread: parent,
          binding,
          domainId: owner.domainId,
          coreRevisions: yield* domains.coreRevisions([parent.id]),
          supportsRelatedWorkInterrupts: false,
          supportsInitialRelatedWork: false,
        };
        const captured = yield* captureRelatedWork(input);
        assert.deepEqual(captured.relatedWork, [
          {
            target: {
              parentRunId: source.id,
              taskId: task.id,
              childThreadId: child.id,
              key: owner.key,
            },
            status: task.status,
            executions: [
              {
                key: "follow-up",
                runId: execution.id,
                messageId: execution.userMessageId,
                status: "queued",
              },
            ],
          },
        ]);
        assert.deepEqual(captured.coreRevisions, [
          { threadId: parent.id, revision: 1 },
          { threadId: child.id, revision: 1 },
        ]);
        const interleaved = yield* captureRelatedWork(input).pipe(
          Effect.provideService(ProjectionStore.ProjectionStoreV2, {
            ...projections,
            getThreadRecords: (id, fields, filter) =>
              (id === child.id
                ? domains.bumpCoreRevisions([id]).pipe(Effect.orDie)
                : Effect.void
              ).pipe(Effect.andThen(projections.getThreadRecords(id, fields, filter))),
          }),
        );
        assert.strictEqual(
          interleaved.coreRevisions.find((entry) => entry.threadId === child.id)?.revision,
          1,
        );
        assert.strictEqual((yield* domains.coreRevisions([child.id]))[0]?.revision, 2);
        assert.strictEqual(
          (yield* projections.assertThreadPolicyWork(execution, child))?.id,
          parent.id,
        );
        yield* sql`INSERT INTO plugin_thread_policy_stop_fences (thread_id, stopped_run_ordinal) VALUES (${parent.id}, ${source.ordinal})`;
        assert.deepEqual((yield* captureRelatedWork(input)).relatedWork, []);
        const refused = yield* projections
          .assertThreadPolicyWork(execution, child)
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(refused));
      }),
  );

  it.effect(
    "keeps the original queued ordinal through promotion and rolls back an ownerless stale start after Stop",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const { parent, child, source, execution } = yield* seed("start-fence");
        yield* sql`INSERT INTO plugin_thread_policy_stop_fences (thread_id, stopped_run_ordinal) VALUES (${child.id}, ${execution.ordinal})`;
        const promoted = {
          ...execution,
          ordinal: execution.ordinal + 10,
          status: "starting" as const,
        };
        const refused = yield* projections
          .assertThreadPolicyWork(promoted, child)
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(refused));
        yield* sql`DELETE FROM plugin_thread_policy_stop_fences WHERE thread_id = ${child.id}`;
        yield* sql`INSERT INTO plugin_thread_policy_stop_fences (thread_id, stopped_run_ordinal) VALUES (${parent.id}, ${source.ordinal})`;
        const { policyWork: _policyWork, ...stale } = promoted;
        const result = yield* sink
          .commitCommand({
            commandId: CommandId.make("start-fence:promote"),
            commandType: "queued-run.start",
            threadId: child.id,
            acceptedAt: now,
            events: [runEvent(stale)],
            effects: [],
          })
          .pipe(Effect.result);
        assert.isTrue(Result.isFailure(result));
        const persisted = yield* projections.getRun(child.id, execution.id);
        assert.strictEqual(persisted?.status, "queued");
        assert.strictEqual(persisted?.ordinal, execution.ordinal);
        assert.deepEqual(persisted?.policyWork, execution.policyWork);
      }),
  );

  it.effect("refuses oversized target and execution snapshots instead of truncating them", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const domains = yield* DomainStore.DomainStore;
      const sql = yield* SqlClient.SqlClient;
      const { parent, child, task, execution } = yield* seed("budget");
      const input = {
        thread: parent,
        binding,
        domainId: owner.domainId,
        coreRevisions: yield* domains.coreRevisions([parent.id]),
        supportsRelatedWorkInterrupts: false,
        supportsInitialRelatedWork: false,
      };
      for (let index = 0; index < 255; index++)
        yield* projections.apply(
          runEvent({
            ...execution,
            id: RunId.make(`budget:execution-${index}`),
            ordinal: index + 3,
            userMessageId: MessageId.make(`budget:message-${index}`),
            policyWork: {
              ...execution.policyWork,
              key: `extra-${index}`,
              queuedOrdinal: index + 3,
            },
          }),
        );
      assert.lengthOf((yield* captureRelatedWork(input)).relatedWork[0]?.executions ?? [], 256);
      yield* projections.apply(
        runEvent({
          ...execution,
          id: RunId.make("budget:initial"),
          ordinal: 1,
          userMessageId: MessageId.make("budget:initial-message"),
          policyWork: {
            ...execution.policyWork,
            key: "initial",
            queuedOrdinal: 1,
            origin: "create",
          },
        }),
      );
      assert.lengthOf((yield* captureRelatedWork(input)).relatedWork[0]?.executions ?? [], 256);
      const withInitial = yield* captureRelatedWork({
        ...input,
        supportsInitialRelatedWork: true,
      }).pipe(Effect.result);
      assert.isTrue(Result.isFailure(withInitial));
      if (Result.isFailure(withInitial))
        assert.strictEqual(withInitial.failure.reason, "invalid-decision");
      yield* projections.apply(
        runEvent({
          ...execution,
          id: RunId.make("budget:overflow"),
          ordinal: 258,
          userMessageId: MessageId.make("budget:overflow-message"),
          policyWork: { ...execution.policyWork, key: "overflow", queuedOrdinal: 258 },
        }),
      );
      assert.isTrue(Result.isFailure(yield* captureRelatedWork(input).pipe(Effect.result)));
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE thread_id = ${child.id} AND run_id <> ${execution.id}`;
      for (let index = 0; index < 31; index++) {
        const childId = ThreadId.make(`budget:child-${index}`);
        const taskId = NodeId.make(`budget:task-${index}`);
        yield* projections.apply({
          id: EventId.make(`budget:create-${index}`),
          type: "thread.created",
          threadId: childId,
          occurredAt: now,
          payload: {
            ...child,
            id: childId,
            forkedFrom: { type: "node", nodeId: taskId },
          },
        });
        yield* projections.apply(
          taskEvent({
            ...task,
            id: taskId,
            childThreadId: childId,
            policyOwnership: { ...owner, key: `child-${index}` },
          }),
        );
      }
      assert.isTrue(Result.isFailure(yield* captureRelatedWork(input).pipe(Effect.result)));
    }),
  );
});
