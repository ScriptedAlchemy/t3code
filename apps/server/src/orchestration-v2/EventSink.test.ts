import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ContextHandoffId,
  EnvironmentId,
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
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ContextDeliveryStore from "../plugins/ContextDeliveryStore.ts";
import * as ContextRegistry from "../plugins/ContextRegistry.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { planProjectCommand } from "./ProjectCommands.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
      ContextDeliveryStore.layer,
    ),
  ),
  Layer.provide(Sqlite.layerMemory),
  Layer.provide(SecureRandom.layerWebCrypto),
);

it.effect("rolls back a context transition unloaded while waiting to commit", () =>
  Effect.gen(function* () {
    const publishing = yield* Deferred.make<void>();
    const releasePublication = yield* Deferred.make<void>();
    const transitionAppended = yield* Deferred.make<void>();
    const gatedEvents = Layer.effect(
      EventStore.EventStoreV2,
      Effect.gen(function* () {
        const delegate = yield* EventStore.EventStoreV2;
        return EventStore.EventStoreV2.of({
          ...delegate,
          append: (input) =>
            delegate
              .append(input)
              .pipe(
                Effect.tap((events) =>
                  events.some((stored) => stored.event.type === "context-handoff.updated")
                    ? Deferred.succeed(transitionAppended, undefined)
                    : Effect.void,
                ),
              ),
          publishCommitted: (events) =>
            (events.length === 0
              ? Deferred.succeed(publishing, undefined).pipe(
                  Effect.andThen(Deferred.await(releasePublication)),
                )
              : Effect.void
            ).pipe(Effect.andThen(delegate.publishCommitted(events))),
        });
      }),
    ).pipe(Layer.provide(EventStore.layer));
    const transitionLayer = EventSink.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          gatedEvents,
          ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
          ContextRegistry.layer,
        ),
      ),
      Layer.provide(Sqlite.layerMemory),
      Layer.provide(SecureRandom.layerWebCrypto),
    );
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const events = yield* EventStore.EventStoreV2;
      const registry = yield* ContextRegistry.ContextRegistry;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("transition-thread");
      const runId = RunId.make("transition-run");
      const attemptId = RunAttemptId.make("transition-attempt");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const providerThreadId = ProviderThreadId.make("transition-provider");
      const driver = ProviderDriverKind.make("codex");
      const thread: OrchestrationV2AppThread = {
        id: threadId,
        projectId: ProjectId.make("project"),
        title: "Transition",
        createdBy: "user",
        creationSource: "web",
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: providerThreadId,
        lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        deletedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
      };
      const providerThread: OrchestrationV2ProviderThread = {
        id: providerThreadId,
        driver,
        providerInstanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: { driver, nativeId: "retained-native", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      const event = { threadId, runId, occurredAt: now };
      yield* sink.write({
        events: [
          { ...event, id: EventId.make("thread-created"), type: "thread.created", payload: thread },
          {
            ...event,
            id: EventId.make("provider-created"),
            type: "provider-thread.updated",
            payload: providerThread,
          },
          {
            ...event,
            id: EventId.make("run-created"),
            type: "run.created",
            payload: {
              id: runId,
              threadId,
              ordinal: 2,
              providerInstanceId,
              modelSelection: thread.modelSelection,
              providerThreadId,
              userMessageId: MessageId.make("transition-message"),
              rootNodeId: NodeId.make("transition-root"),
              activeAttemptId: attemptId,
              status: "starting",
              requestedAt: now,
              startedAt: null,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      });
      const declaration = {
        localId: "summary",
        version: 1,
        order: 0,
        policy: "required" as const,
        maxTokens: 4_096,
        phases: ["start"] as const,
        sessionTransition: "1" as const,
      };
      const register = registry.register({
        pluginId: "example/summary",
        releaseId: "summary-v1",
        generation: "summary-generation",
        declaration,
        implementation: {
          declaration,
          collect: () => Effect.succeed([]),
          revalidate: () => Effect.succeed(true),
        },
        invocation: () => {
          throw new Error("This fixture only admits a prepared transition.");
        },
        isCurrent: () => true,
      });
      const activation = yield* Scope.fork(yield* Effect.scope);
      yield* register.pipe(Scope.provide(activation));
      const pin = registry.get("example/summary", "summary")!;
      const transitionEvents: ReadonlyArray<OrchestrationV2DomainEvent> = [
        {
          ...event,
          id: EventId.make("transition-summary"),
          type: "context-handoff.updated",
          payload: {
            id: ContextHandoffId.make("transition-handoff"),
            threadId,
            targetRunId: runId,
            fromProviderThreadIds: [providerThreadId],
            toProviderThreadId: providerThreadId,
            coveredRunOrdinals: { from: 1, to: 1 },
            strategy: "full_thread_summary",
            status: "ready",
            summaryMessageId: null,
            summaryText: "Preserved context.",
            sessionTransition: {
              pluginId: pin.pluginId,
              contributorId: declaration.localId,
              releaseId: pin.releaseId,
              sourceRevision: "core:3",
              fromNativeThreadId: "retained-native",
            },
            createdByProviderInstanceId: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          ...event,
          id: EventId.make("transition-abandon"),
          type: "provider-thread.updated",
          payload: { ...providerThread, status: "error" },
        },
      ];
      const transition = (finalAdmission: () => boolean) =>
        sink.writeIfRunCurrent({
          threadId,
          runId,
          activeAttemptId: attemptId,
          expectedStatus: "starting",
          onlyIf: Effect.sync(pin.isCurrent),
          finalAdmission,
          events: transitionEvents,
        });
      const publication = yield* sink.write({ events: [] }).pipe(Effect.forkScoped);
      yield* Deferred.await(publishing);
      const attempted = yield* transition(pin.isCurrent).pipe(Effect.result, Effect.forkScoped);
      yield* Deferred.await(transitionAppended);
      yield* Scope.close(activation, Exit.void);
      yield* Deferred.succeed(releasePublication, undefined);
      yield* Fiber.join(publication);
      assert.isTrue(Result.isFailure(yield* Fiber.join(attempted)));
      const preserved = yield* projections.getThreadRecords(threadId, [
        "providerThreads",
        "contextHandoffs",
      ]);
      assert.equal(preserved.providerThreads[0]?.status, "idle");
      assert.equal(preserved.providerThreads[0]?.nativeThreadRef?.nativeId, "retained-native");
      assert.deepEqual(preserved.contextHandoffs, []);
      assert.equal((yield* events.read().pipe(Stream.runCollect)).length, 3);

      yield* register;
      const replacement = registry.get("example/summary", "summary")!;
      const admitted = yield* sink.writeIfRunCurrent({
        threadId,
        runId,
        activeAttemptId: attemptId,
        expectedStatus: "starting",
        onlyIf: Effect.sync(replacement.isCurrent),
        finalAdmission: replacement.isCurrent,
        events: transitionEvents,
      });
      assert.isTrue(admitted.committed);
      const committed = yield* projections.getThreadRecords(threadId, [
        "providerThreads",
        "contextHandoffs",
      ]);
      assert.equal(committed.providerThreads[0]?.status, "error");
      assert.equal(committed.contextHandoffs[0]?.summaryText, "Preserved context.");
      assert.equal((yield* events.read().pipe(Stream.runCollect)).length, 5);
    }).pipe(
      Effect.provide(transitionLayer),
      Effect.ensuring(Deferred.succeed(releasePublication, undefined)),
    );
  }).pipe(Effect.scoped),
);

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const contextDeliveries = yield* ContextDeliveryStore.ContextDeliveryStore;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const source: OrchestrationV2AppThread = {
      id: sourceId,
      projectId: ProjectId.make("project"),
      title: "Source",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: sourceId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-created"),
          type: "thread.created",
          threadId: sourceId,
          occurredAt: now,
          payload: source,
        },
      ],
    });
    const request = {
      scope: {
        environmentId: EnvironmentId.make("context-erasure-environment"),
        projectId: source.projectId,
        threadId: sourceId,
      },
      runId: RunId.make("context-erasure-run"),
      attemptId: RunAttemptId.make("context-erasure-attempt"),
      messageId: MessageId.make("context-erasure-message"),
      providerThreadId: ProviderThreadId.make("context-erasure-provider"),
      phase: "start" as const,
      text: "A retained user prompt.",
    };
    const contextPlan = [
      {
        pluginId: "example/absent",
        releaseId: "absent-v1",
        generation: "absent-generation",
        contributorId: "context",
        contributorVersion: 1,
        items: [
          {
            localId: "item",
            sourceId: "source",
            sourceRevision: "1",
            text: "A retained source copy.",
          },
        ],
      },
    ];
    const deliveryId = yield* contextDeliveries.begin(request, contextPlan);
    yield* contextDeliveries.settle(deliveryId, "accepted");
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("fork-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...source,
            id: targetId,
            forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
          },
        },
      ],
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-deleted"),
          type: "thread.deleted",
          threadId: sourceId,
          occurredAt: now,
          payload: { ...source, deletedAt: now },
        },
      ],
    });
    const erased = yield* contextDeliveries.read(request.scope);
    assert.equal(erased[0]?.request.text, "");
    assert.equal(erased[0]?.plan[0]?.items[0]?.text, "");
    assert.equal(
      (yield* contextDeliveries.query(request.scope, "example/absent", {})).items[0]?.contentErased,
      true,
    );
    assert.equal(
      (yield* contextDeliveries.begin(request, contextPlan).pipe(Effect.flip)).reason,
      "already-delivered",
    );
    assert.equal(
      (yield* contextDeliveries
        .begin({ ...request, messageId: MessageId.make("late-message") }, contextPlan)
        .pipe(Effect.flip)).reason,
      "stale",
    );
    const rejected = yield* sink.commitCommand(plannedFork);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    const replayed = yield* sink.commitCommand(plannedFork);
    assert.deepEqual(replayed.receipt, rejected.receipt);
    assert.isFalse(replayed.committed);
    const missing = yield* projections.getThread(targetId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);

it.effect("skips a project command's pre-commit write when a thread command owns its id", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const commandId = CommandId.make("shared-command");
    yield* sink.commitRejectedCommand({
      commandId,
      threadId: ThreadId.make("thread"),
      commandType: "thread.archive",
      rejectedAt: now,
      error: "rejected",
    });
    const projectId = ProjectId.make("project");
    const planned = planProjectCommand({
      command: { type: "project.create", commandId, projectId, title: "P", workspaceRoot: "/p" },
      state: { project: undefined, workspaceOwner: undefined },
      eventId: EventId.make("project-created"),
      now,
    });
    assert.isTrue(Result.isSuccess(planned));
    if (!Result.isSuccess(planned)) return;
    let wrote = false;
    yield* sink
      .commitProjectCommand({
        commandId,
        projectId,
        commandType: "project.create",
        acceptedAt: now,
        event: planned.success,
        beforeCommit: Effect.sync(() => {
          wrote = true;
        }),
      })
      .pipe(Effect.flip);
    assert.isFalse(wrote);
  }).pipe(Effect.provide(layer)),
);

it.effect("drops a turn-end cancellation of a question answered after the terminal read it", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("question-race");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const providerTurnId = ProviderTurnId.make("provider-turn:question-race");
    const providerThreadId = ProviderThreadId.make("provider-thread:question-race");
    const nodeId = NodeId.make("node:question-race");
    const request: OrchestrationV2RuntimeRequest = {
      id: RuntimeRequestId.make("request:question-race"),
      nodeId,
      providerTurnId,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: {
        type: "live",
        providerSessionId: ProviderSessionId.make("provider-session:question-race"),
      },
      createdAt: now,
      resolvedAt: null,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId,
      runId: null,
      parentNodeId: null,
      rootNodeId: nodeId,
      kind: "user_input_request",
      status: "waiting",
      countsForRun: false,
      providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      runtimeRequestId: request.id,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    };
    const item: OrchestrationV2TurnItem = {
      id: TurnItemId.make("item:question-race"),
      threadId,
      runId: null,
      nodeId,
      providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "waiting",
      title: "Which option?",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "user_input_request",
      requestId: request.id,
      questions: [],
    };
    let eventSeq = 0;
    const events = (
      payloads: ReadonlyArray<
        | {
            readonly type: "runtime-request.updated";
            readonly payload: OrchestrationV2RuntimeRequest;
          }
        | { readonly type: "node.updated"; readonly payload: OrchestrationV2ExecutionNode }
        | { readonly type: "turn-item.updated"; readonly payload: OrchestrationV2TurnItem }
      >,
    ): Array<OrchestrationV2DomainEvent> =>
      payloads.map((entry) => ({
        ...entry,
        id: EventId.make(`question-race:${++eventSeq}`),
        threadId,
        occurredAt: now,
      }));
    const question = (status: {
      readonly request: OrchestrationV2RuntimeRequest["status"];
      readonly node: OrchestrationV2ExecutionNode["status"];
      readonly item: OrchestrationV2TurnItem["status"];
    }) =>
      events([
        {
          type: "runtime-request.updated",
          payload: {
            ...request,
            status: status.request,
            resolvedAt: status.request === "pending" ? null : now,
          },
        },
        {
          type: "node.updated",
          payload: {
            ...node,
            status: status.node,
            completedAt: status.node === "waiting" ? null : now,
          },
        },
        {
          type: "turn-item.updated",
          payload: {
            ...item,
            status: status.item,
            completedAt: status.item === "waiting" ? null : now,
          },
        },
      ]);
    const thread: OrchestrationV2AppThread = {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Question race",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("question-race:thread"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: thread,
        },
        ...question({ request: "pending", node: "waiting", item: "waiting" }),
      ],
    });
    // The turn's terminal read the question as pending, then the user's answer committed first.
    const staleCancellation = question({
      request: "cancelled",
      node: "cancelled",
      item: "cancelled",
    });
    yield* sink.write({
      events: question({ request: "resolved", node: "completed", item: "completed" }),
    });
    const stored = yield* sink.write({
      guardPendingUserInputCancellations: true,
      events: staleCancellation,
    });
    assert.deepEqual(stored, []);
    const projection = yield* projections.getThreadProjection(threadId);
    assert.equal(
      projection.runtimeRequests.find((entry) => entry.id === request.id)?.status,
      "resolved",
    );
    assert.equal(projection.nodes.find((entry) => entry.id === nodeId)?.status, "completed");
    assert.equal(projection.turnItems.find((entry) => entry.id === item.id)?.status, "completed");
  }).pipe(Effect.provide(layer)),
);
