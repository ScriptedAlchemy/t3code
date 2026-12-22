import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  threadPolicySummaryOf,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type ThreadPolicyBinding,
} from "@t3tools/contracts";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as Store from "./ThreadPolicyContinuationStore.ts";

const environmentId = EnvironmentId.make("environment:continuation-store");
const projectId = ProjectId.make("project:continuation-store");
const threadId = ThreadId.make("thread:continuation-store");
const providerInstanceId = ProviderInstanceId.make("fixture");
const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
const release: FeaturePluginRelease = {
  format: 29,
  pluginId: "example/continuation-store",
  releaseId: "continuation-v1",
  hostApiVersion: "1",
  effectVersion: "4.0.0-beta.53",
  reactVersion: "19.2.0",
  operations: [],
  contributions: [],
  threadKinds: [
    {
      localId: "review",
      contractVersion: "1",
      configVersion: 1,
      routing: { type: "builtin", localId: "chat", contractVersion: "1" },
      continuation: {
        type: "plugin",
        localId: "review-next",
        contractVersion: "1",
        domainId: "reviews",
        maxContinuations: 2,
      },
    },
  ],
  domains: [{ localId: "reviews", stateVersion: 1, commands: [], events: [], tasks: [] }],
  artifacts: { node: { entry: "/fixture/continuation.js", expose: "./plugin" } },
};
const binding: ThreadPolicyBinding = {
  kind: { pluginId: release.pluginId, localId: "review", contractVersion: "1" },
  configVersion: 1,
  config: {},
  revision: 1,
};
const thread: OrchestrationV2AppThread = {
  id: threadId,
  projectId,
  title: "Continuation store fixture",
  createdBy: "user",
  creationSource: "web",
  providerInstanceId,
  modelSelection: { instanceId: providerInstanceId, model: "fixture-model" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  forkedFrom: null,
  policy: threadPolicySummaryOf(binding),
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  deletedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
};

function testLayer(filename = ":memory:") {
  const database = Layer.effectDiscard(runMigrations()).pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename })),
  );
  const dependencies = Layer.mergeAll(
    EventStore.layer,
    EffectOutbox.layer,
    ProjectStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
    SecureRandom.layerWebCrypto,
  ).pipe(Layer.provideMerge(database));
  return EventSink.layer.pipe(
    Layer.provideMerge(
      Layer.effect(
        EventSink.FeatureCommitHooks,
        Effect.gen(function* () {
          const continuations = yield* Store.ThreadPolicyContinuationStore;
          return EventSink.FeatureCommitHooks.of({ continuations });
        }),
      ).pipe(Layer.provideMerge(Store.layer), Layer.provideMerge(dependencies)),
    ),
  );
}

function run(ordinal = 1, status: OrchestrationV2Run["status"] = "running"): OrchestrationV2Run {
  return {
    id: RunId.make(`run:continuation-store:${ordinal}`),
    threadId,
    ordinal,
    providerInstanceId,
    modelSelection: thread.modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`message:continuation-store:${ordinal}`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: now,
    startedAt: now,
    completedAt: status === "running" ? null : now,
    checkpointId: null,
    contextHandoffId: null,
  };
}

const runEvent = (
  ordinal = 1,
  status: OrchestrationV2Run["status"] = "completed",
  suffix = "",
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:continuation-store:${ordinal}:${status}${suffix}`),
  type: status === "running" ? "run.created" : "run.updated",
  threadId,
  runId: run(ordinal).id,
  occurredAt: now,
  payload: run(ordinal, status),
});

const commitEvents = Effect.fn("ContinuationStore.test.commitEvents")(function* (
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  const sink = yield* EventSink.EventSinkV2;
  return yield* sink.write({ events });
});

const seed = Effect.gen(function* () {
  const store = yield* Store.ThreadPolicyContinuationStore;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const commandId = CommandId.make("project:continuation-store:create");
  yield* projects.apply({
    sequence: 0,
    eventId: EventId.make("project:continuation-store:created"),
    aggregateKind: "project",
    aggregateId: projectId,
    commandId,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    occurredAt: DateTime.formatIso(now),
    type: "project.created",
    payload: {
      projectId,
      title: "Continuation fixture",
      workspaceRoot: "/fixture/continuations",
      defaultModelSelection: null,
      scripts: [],
      createdAt: DateTime.formatIso(now),
      updatedAt: DateTime.formatIso(now),
    },
  });
  yield* store.install(release);
  yield* commitEvents([
    {
      id: EventId.make("thread:continuation-store:created"),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: thread,
    },
    {
      id: EventId.make("thread:continuation-store:binding"),
      type: "thread.policy-summary-bound",
      threadId,
      occurredAt: now,
      payload: {
        previousRevision: 0,
        policy: threadPolicySummaryOf(binding),
        config: binding.config,
      },
    },
    runEvent(1, "running"),
  ]);
});

const claimFirst = Effect.fn("ContinuationStore.test.claimFirst")(function* (
  workerId = "worker:first",
) {
  const store = yield* Store.ThreadPolicyContinuationStore;
  const ready = yield* store.listReady();
  expect(ready, workerId).toHaveLength(1);
  const claim = yield* store.claim({
    observationId: ready[0]!.observation.observationId,
    workerId,
  });
  expect(claim).not.toBeNull();
  return claim!;
});

it.effect("a Stop marker blocks its run's continuation until Retry cancels it", () =>
  Effect.gen(function* () {
    yield* seed;
    const store = yield* Store.ThreadPolicyContinuationStore;
    const marker = (status: "completed" | "cancelled"): OrchestrationV2DomainEvent => ({
      id: EventId.make(`event:continuation-store:stop:${status}`),
      type: "turn-item.updated",
      threadId,
      runId: run().id,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("turn-item:continuation-store:stop"),
        threadId,
        runId: run().id,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status,
        title: "Interrupt requested",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "run_interrupt_request",
        message: "Stopped",
      },
    });
    yield* commitEvents([marker("completed"), runEvent()]);
    expect(yield* store.listReady()).toEqual([]);
    yield* commitEvents([marker("cancelled")]);
    const claim = yield* claimFirst();
    expect(yield* store.isClaimCurrent(claim)).toBe(true);
  }).pipe(Effect.provide(testLayer())),
);

it.effect("fences expired claims and refunds an attempt when activation disappears", () =>
  Effect.gen(function* () {
    yield* seed;
    yield* commitEvents([runEvent()]);
    const store = yield* Store.ThreadPolicyContinuationStore;
    const first = yield* claimFirst();
    expect(
      yield* store.claim({
        observationId: first.observation.observationId,
        workerId: "worker:second",
      }),
    ).toBeNull();
    yield* TestClock.adjust(Store.LEASE_MS);
    const recovered = yield* claimFirst("worker:recovered");
    expect(recovered.token).not.toBe(first.token);
    expect(recovered.attempt).toBe(2);
    expect(yield* store.isClaimCurrent(first)).toBe(false);
    expect(
      yield* store.complete(first, {
        outcome: "complete",
        commandId: first.commandId,
        resultSequence: first.observation.sourceSequence,
      }),
    ).toBe(false);
    expect(yield* store.park(recovered, "unavailable", 60_000)).toBe(true);
    expect(yield* store.get(first.observation.observationId)).toMatchObject({
      status: "pending",
      attemptCount: 1,
      lastReason: "unavailable",
    });
    expect(yield* store.listReady()).toEqual([]);
    yield* store.install({ ...release, releaseId: "restored-release" });
    const restored = yield* claimFirst("worker:restored");
    expect(restored.attempt).toBe(2);
    const receipt = {
      outcome: "refused" as const,
      commandId: restored.commandId,
      resultSequence: restored.observation.sourceSequence,
    };
    expect(yield* store.complete(restored, receipt)).toBe(true);
    expect(yield* store.complete(recovered, receipt)).toBe(false);
    expect(yield* store.get(first.observation.observationId)).toMatchObject({
      status: "processed",
      receipt,
    });
    expect(yield* store.listReady()).toEqual([]);
  }).pipe(Effect.provide(testLayer())),
);
