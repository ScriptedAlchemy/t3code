import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";

const layerWithDatabase = <E, R>(database: Layer.Layer<SqlClient.SqlClient, E, R>) => {
  const stores = Layer.mergeAll(
    EventStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    EffectOutbox.layer,
  ).pipe(Layer.provideMerge(database));
  return Layer.mergeAll(
    stores,
    EventSink.layer.pipe(Layer.provide(stores)),
    IdAllocator.layer,
    ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
  ).pipe(Layer.provide(NodeCrypto.layer));
};

const seedAdmission = Effect.fn("PolicyAdmissionRecoveryTest.seedAdmission")(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make("thread:policy-admission");
  const runId = RunId.make("run:policy-admission");
  const attemptId = RunAttemptId.make("attempt:policy-admission");
  const nodeId = NodeId.make("node:policy-admission");
  const providerThreadId = ProviderThreadId.make("provider-thread:policy-admission");
  const providerInstanceId = ProviderInstanceId.make("codex");
  const commandId = CommandId.make("command:policy-admission");
  const effectId = "effect:policy-admission";
  const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
  const thread: OrchestrationV2AppThread = {
    id: threadId,
    projectId: ProjectId.make("project:policy-admission"),
    title: "Policy admission",
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: providerThreadId,
    createdBy: "agent",
    creationSource: "server",
    lineage: { parentThreadId: null, rootThreadId: threadId, relationshipToParent: null },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  const run: OrchestrationV2Run = {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection,
    providerThreadId,
    userMessageId: MessageId.make("message:policy-admission"),
    rootNodeId: nodeId,
    activeAttemptId: attemptId,
    status: "starting",
    queuePosition: null,
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
    policyWork: {
      parentThreadId: ThreadId.make("thread:policy-parent"),
      parentRunId: RunId.make("run:policy-parent"),
      taskId: NodeId.make("task:policy-parent"),
      owner: {
        pluginId: "fixture.policy",
        domainId: "policy",
        kindLocalId: "team",
        kindContractVersion: "1",
        bindingRevision: 1,
        key: "child",
      },
      key: "initial",
      commandId,
      queuedOrdinal: 0,
      origin: "create",
    },
  };
  const attempt: OrchestrationV2RunAttempt = {
    id: attemptId,
    runId,
    attemptOrdinal: 1,
    rootNodeId: nodeId,
    providerInstanceId,
    providerThreadId,
    providerTurnId: null,
    reason: "initial",
    status: "pending",
    startedAt: null,
    completedAt: null,
  };
  const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
    {
      id: EventId.make("event:policy-admission:thread"),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: thread,
    },
    {
      id: EventId.make("event:policy-admission:run"),
      type: "run.created",
      threadId,
      runId,
      occurredAt: now,
      payload: run,
    },
    {
      id: EventId.make("event:policy-admission:attempt"),
      type: "run-attempt.created",
      threadId,
      runId,
      occurredAt: now,
      payload: attempt,
    },
    {
      id: EventId.make("event:policy-admission:node"),
      type: "node.updated",
      threadId,
      runId,
      occurredAt: now,
      payload: {
        id: nodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: "root_turn",
        status: "pending",
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: null,
        completedAt: null,
      },
    },
    {
      id: EventId.make("event:policy-admission:message"),
      type: "message.updated",
      threadId,
      runId,
      occurredAt: now,
      payload: {
        id: run.userMessageId,
        threadId,
        runId,
        nodeId,
        createdBy: "agent",
        creationSource: "server",
        role: "user",
        text: "Execute owned work.",
        attachments: [],
        streaming: false,
        createdAt: now,
        updatedAt: now,
      },
    },
  ];
  // Recovery reads durable projections; initial policy admission is covered by the host tests.
  for (const event of events) yield* projections.apply(event);
  yield* outbox.enqueue([
    { id: effectId, commandId, threadId, request: { type: "provider-turn.start", runId } },
  ]);
  assert.equal(
    Option.getOrThrow(yield* outbox.claimNext({ workerId: "first-worker" })).id,
    effectId,
  );
  return { run, attempt, commandId, effectId, now };
});

const parkAdmission = Effect.fn("PolicyAdmissionRecoveryTest.parkAdmission")(function* (
  effectId: string,
) {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  assert.isFalse(
    yield* outbox.deferFenced({
      effectId,
      workerId: "wrong-worker",
      attemptCount: 1,
      policyAdmission: true,
    }),
  );
  assert.isTrue(
    yield* outbox.deferFenced({
      effectId,
      workerId: "first-worker",
      attemptCount: 1,
      delayMs: 30_000,
      policyAdmission: true,
    }),
  );
});

it.effect.each(["pending", "claimed"] as const)(
  "recovers a %s policy admission after closing and reopening SQLite without changing its identity",
  (state) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "policy-admission-" });
      const layer = layerWithDatabase(
        SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite")),
      );
      const seeded = yield* Effect.gen(function* () {
        const fixture = yield* seedAdmission();
        yield* parkAdmission(fixture.effectId);
        if (state === "claimed") {
          yield* TestClock.adjust("30 seconds");
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          assert.isTrue(Option.isSome(yield* outbox.claimNext({ workerId: "crashed-worker" })));
        }
        return fixture;
      }).pipe(Effect.provide(Layer.fresh(layer)));

      yield* Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const recovery = yield* ProviderRuntimeRecovery.make;
        const summary = yield* recovery.recover;
        assert.equal(summary.terminalizedRuns, 0);
        assert.equal(summary.retiredEffects, 0);
        assert.equal(summary.requeuedEffects, state === "claimed" ? 1 : 0);
        const projection = yield* projections.getThreadProjection(seeded.run.threadId);
        assert.deepEqual(
          projection.runs.map(({ id, status, activeAttemptId }) => ({
            id,
            status,
            activeAttemptId,
          })),
          [{ id: seeded.run.id, status: "starting", activeAttemptId: seeded.attempt.id }],
        );
        assert.deepEqual(
          projection.attempts.map(({ id, status }) => ({ id, status })),
          [{ id: seeded.attempt.id, status: "pending" }],
        );
        assert.deepEqual(
          projection.messages.map(({ id, text }) => ({ id, text })),
          [{ id: seeded.run.userMessageId, text: "Execute owned work." }],
        );
        const second = yield* recovery.recover;
        assert.equal(second.terminalizedRuns, 0);
        assert.equal(second.requeuedEffects, 0);
        yield* TestClock.adjust("30 seconds");
        const resumed = Option.getOrThrow(
          yield* outbox.claimNext({ workerId: "replacement-worker" }),
        );
        assert.equal(resumed.id, seeded.effectId);
        assert.equal(resumed.attemptCount, 1);
        assert.equal(resumed.request.type, "provider-turn.start");
        if (resumed.request.type === "provider-turn.start")
          assert.equal(resumed.request.runId, seeded.run.id);
        assert.isTrue(
          yield* outbox.succeed({
            effectId: seeded.effectId,
            workerId: "replacement-worker",
            attemptCount: resumed.attemptCount,
          }),
        );
        assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId: "replacement-worker" })));
      }).pipe(Effect.provide(Layer.fresh(layer)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  "unmarked-claim",
  "running-before-acceptance",
  "mcp-running-before-acceptance",
  "uncertain-previous-attempt",
  "accepted-previous-attempt",
  "replaced-attempt",
  "mismatched-owner",
  "stopped",
  "malformed-request",
] as const)("does not recover a policy admission with %s", (state) =>
  Effect.gen(function* () {
    const fixture = yield* seedAdmission();
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    if (state !== "unmarked-claim") yield* parkAdmission(fixture.effectId);
    if (state === "running-before-acceptance" || state === "mcp-running-before-acceptance") {
      yield* projections.apply({
        id: EventId.make("event:policy-admission:started"),
        type: "run.updated",
        threadId: fixture.run.threadId,
        runId: fixture.run.id,
        occurredAt: fixture.now,
        payload: { ...fixture.run, status: "running", startedAt: fixture.now },
      });
    }
    if (state === "mcp-running-before-acceptance") {
      yield* sql`UPDATE orchestration_v2_projection_messages
        SET payload_json = json_set(payload_json, '$.creationSource', 'mcp')
        WHERE message_id = ${fixture.run.userMessageId}`;
    }
    if (
      state === "accepted-previous-attempt" ||
      state === "uncertain-previous-attempt" ||
      state === "replaced-attempt"
    ) {
      const nextAttempt = {
        ...fixture.attempt,
        id: RunAttemptId.make("attempt:policy-admission:replacement"),
        attemptOrdinal: 2,
      };
      yield* projections.apply({
        id: EventId.make("event:policy-admission:replacement-attempt"),
        type: "run-attempt.created",
        threadId: fixture.run.threadId,
        runId: fixture.run.id,
        occurredAt: fixture.now,
        payload: nextAttempt,
      });
      yield* projections.apply({
        id: EventId.make("event:policy-admission:replacement-run"),
        type: "run.updated",
        threadId: fixture.run.threadId,
        runId: fixture.run.id,
        occurredAt: fixture.now,
        payload: { ...fixture.run, activeAttemptId: nextAttempt.id },
      });
      if (state === "uncertain-previous-attempt") {
        yield* projections.apply({
          id: EventId.make("event:policy-admission:uncertain-attempt"),
          type: "run-attempt.updated",
          threadId: fixture.run.threadId,
          runId: fixture.run.id,
          occurredAt: fixture.now,
          payload: { ...fixture.attempt, status: "superseded", startedAt: fixture.now },
        });
      }
      if (state === "accepted-previous-attempt") {
        yield* projections.apply({
          id: EventId.make("event:policy-admission:accepted-turn"),
          type: "provider-turn.updated",
          threadId: fixture.run.threadId,
          runId: fixture.run.id,
          occurredAt: fixture.now,
          payload: {
            id: ProviderTurnId.make("provider-turn:policy-admission:accepted"),
            providerThreadId: fixture.attempt.providerThreadId,
            nodeId: fixture.attempt.rootNodeId,
            runAttemptId: fixture.attempt.id,
            nativeTurnRef: null,
            ordinal: 1,
            status: "completed",
            startedAt: fixture.now,
            completedAt: fixture.now,
          },
        });
      }
      if (state !== "replaced-attempt") {
        // Match the new attempt so historical I/O evidence is the rejecting fence.
        yield* sql`UPDATE orchestration_v2_effect_outbox
          SET payload_json = json_set(payload_json, '$.admissionWait.attemptId', ${nextAttempt.id})
          WHERE effect_id = ${fixture.effectId}`;
      }
    }
    if (state === "mismatched-owner") {
      yield* sql`UPDATE orchestration_v2_effect_outbox
        SET payload_json = json_set(payload_json, '$.admissionWait.policyWork.owner.bindingRevision', 2)
        WHERE effect_id = ${fixture.effectId}`;
    }
    if (state === "stopped") {
      assert.deepEqual(
        yield* outbox.cancelUnsettled({
          threadId: fixture.run.threadId,
          effectTypes: ["provider-turn.start"],
          reason: "Stopped by the user.",
        }),
        [fixture.effectId],
      );
    }
    if (state === "malformed-request") {
      yield* sql`UPDATE orchestration_v2_effect_outbox SET payload_json = '{'
        WHERE effect_id = ${fixture.effectId}`;
    }
    const recovery = yield* ProviderRuntimeRecovery.make;
    const summary = yield* recovery.recover;
    assert.equal(summary.terminalizedRuns, 1);
    assert.equal(summary.requeuedEffects, 0);
    assert.equal(
      (yield* projections.getRun(fixture.run.threadId, fixture.run.id))?.status,
      "cancelled",
    );
    // Terminalizing the run queues its knowledge extraction; the admission itself must not replay.
    const claimed = yield* outbox.claimNext({ workerId: "replacement-worker" });
    assert.isTrue(
      Option.isNone(claimed) || claimed.value.request.type === "project-knowledge.extract",
    );
  }).pipe(Effect.provide(Layer.fresh(layerWithDatabase(SqlitePersistence.layerMemory)))),
);
