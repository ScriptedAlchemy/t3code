import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type ThreadPolicyBinding,
} from "@t3tools/contracts";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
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
  format: 9,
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
  policyBinding: binding,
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
    ProjectStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
    SecureRandom.layerWebCrypto,
  ).pipe(Layer.provideMerge(database));
  return Store.layer.pipe(Layer.provideMerge(dependencies));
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
  const sql = yield* SqlClient.SqlClient;
  const eventStore = yield* EventStore.EventStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const store = yield* Store.ThreadPolicyContinuationStore;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const stored = yield* eventStore.append({ events });
      const triggers = yield* store.prepare(stored);
      for (const { event } of stored) yield* projections.apply(event);
      yield* store.capture(triggers);
      return stored;
    }),
  );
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
    runEvent(1, "running"),
  ]);
});

const claimFirst = Effect.fn("ContinuationStore.test.claimFirst")(function* (
  workerId = "worker:first",
) {
  const store = yield* Store.ThreadPolicyContinuationStore;
  const ready = yield* store.listReady();
  expect(ready).toHaveLength(1);
  const claim = yield* store.claim({
    observationId: ready[0]!.observation.observationId,
    workerId,
  });
  expect(claim).not.toBeNull();
  return claim!;
});

describe("durable thread policy observations", () => {
  it.effect(
    "ignores retryable preparation failures and never admits evidence for a different terminal status",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const store = yield* Store.ThreadPolicyContinuationStore;
        yield* commitEvents([
          {
            id: EventId.make("event:preparation-failed"),
            type: "run.updated",
            threadId,
            runId: run().id,
            occurredAt: now,
            payload: { ...run(1, "failed"), startedAt: null },
          },
        ]);
        expect(yield* store.findByRun(threadId, run().id)).toBeNull();
        yield* commitEvents([
          {
            id: EventId.make("event:preparation-retry"),
            type: "run.updated",
            threadId,
            runId: run().id,
            occurredAt: now,
            payload: { ...run(1, "preparing"), startedAt: null, completedAt: null },
          },
          runEvent(),
        ]);
        const observation = (yield* store.findByRun(threadId, run().id))!;
        expect(observation.observation).toMatchObject({
          sourceEventId: runEvent().id,
          status: "completed",
        });
        yield* commitEvents([runEvent(1, "failed", ":changed-terminal")]);
        expect(
          yield* store.claim({
            observationId: observation.observation.observationId,
            workerId: "worker:stale-terminal",
          }),
        ).toBeNull();
        expect(yield* store.listReady()).toEqual([]);
        expect(yield* store.get(observation.observation.observationId)).toMatchObject({
          status: "cancelled",
          lastReason: "stale-source",
        });
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "commits source evidence atomically and keeps one immutable observation across terminal updates",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        const store = yield* Store.ThreadPolicyContinuationStore;
        const eventStore = yield* EventStore.EventStoreV2;
        const before = yield* eventStore.latestSequence({ threadId });
        yield* sql
          .withTransaction(commitEvents([runEvent()]).pipe(Effect.andThen(Effect.fail("rollback"))))
          .pipe(Effect.flip);
        expect(yield* eventStore.latestSequence({ threadId })).toBe(before);
        expect(yield* store.findByRun(threadId, run().id)).toBeNull();
        const committed = yield* commitEvents([runEvent()]);
        const original = yield* store.findByRun(threadId, run().id);
        expect(original).toMatchObject({
          status: "pending",
          attemptCount: 0,
          binding,
          observation: {
            sourceEventId: committed[0]!.event.id,
            sourceSequence: committed[0]!.sequence,
            checkpointId: null,
            lineage: { depth: 0, maxContinuations: 2, originRunId: run().id },
          },
        });
        yield* commitEvents([runEvent(1, "completed", ":late-checkpoint")]);
        expect(yield* store.findByRun(threadId, run().id)).toEqual(original);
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

  it.effect("recovers a lease and retained receipt after reopening the database", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "thread-policy-observations-" });
      const filename = path.join(root, "state.sqlite");
      const original = yield* Effect.gen(function* () {
        yield* seed;
        yield* commitEvents([runEvent()]);
        return yield* claimFirst();
      }).pipe(Effect.provide(testLayer(filename)));
      yield* TestClock.adjust(Store.LEASE_MS);
      const receipt = yield* Effect.gen(function* () {
        const store = yield* Store.ThreadPolicyContinuationStore;
        const recovered = yield* claimFirst("worker:after-reopen");
        expect(recovered.observation).toEqual(original.observation);
        expect(recovered.commandId).toBe(original.commandId);
        expect(yield* store.isClaimCurrent(original)).toBe(false);
        const result = {
          outcome: "complete" as const,
          commandId: recovered.commandId,
          resultSequence: recovered.observation.sourceSequence,
        };
        expect(yield* store.complete(recovered, result)).toBe(true);
        return result;
      }).pipe(Effect.provide(testLayer(filename)));
      yield* Effect.gen(function* () {
        const store = yield* Store.ThreadPolicyContinuationStore;
        expect(yield* store.get(original.observation.observationId)).toMatchObject({
          status: "processed",
          receipt,
        });
        expect(yield* store.listReady()).toEqual([]);
      }).pipe(Effect.provide(testLayer(filename)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "records Stop without an observation and blocks late completion while permitting a new user run",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const store = yield* Store.ThreadPolicyContinuationStore;
        const sql = yield* SqlClient.SqlClient;
        yield* sql.withTransaction(store.cancelThread(threadId, "stopped"));
        yield* commitEvents([runEvent()]);
        expect(yield* store.findByRun(threadId, run().id)).toMatchObject({
          status: "cancelled",
          attemptCount: 0,
        });
        expect(yield* store.listReady()).toEqual([]);
        yield* commitEvents([runEvent(2, "running")]);
        yield* commitEvents([runEvent(2)]);
        const fresh = yield* claimFirst();
        expect(fresh.observation.runId).toBe(run(2).id);
        yield* sql.withTransaction(store.cancelThread(threadId, "stopped"));
        expect(
          yield* store.complete(fresh, {
            outcome: "complete",
            commandId: fresh.commandId,
            resultSequence: fresh.observation.sourceSequence,
          }),
        ).toBe(false);
        expect(yield* store.get(fresh.observation.observationId)).toMatchObject({
          status: "cancelled",
          lastReason: "stopped",
        });
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "gates checkpoint capture and rollback before claims and final admission without spending attempts",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        const store = yield* Store.ThreadPolicyContinuationStore;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* commitEvents([runEvent()]);
            const iso = DateTime.formatIso(yield* DateTime.now);
            yield* sql`INSERT INTO orchestration_v2_effect_outbox
          (effect_id, command_id, thread_id, effect_type, payload_json, status, attempt_count, available_at, created_at, updated_at)
          VALUES ('checkpoint:fixture', 'checkpoint:fixture', ${threadId}, 'checkpoint.capture',
            ${JSON.stringify({ type: "checkpoint.capture", runId: run().id })}, 'pending', 0, ${iso}, ${iso}, ${iso})`;
          }),
        );
        const record = (yield* store.findByRun(threadId, run().id))!;
        expect(yield* store.listReady()).toEqual([]);
        expect(
          yield* store.claim({
            observationId: record.observation.observationId,
            workerId: "worker:early",
          }),
        ).toBeNull();
        expect(yield* store.get(record.observation.observationId)).toMatchObject({
          attemptCount: 0,
        });
        yield* sql`UPDATE orchestration_v2_effect_outbox SET effect_type = 'provider-thread.rollback' WHERE effect_id = 'checkpoint:fixture'`;
        expect(yield* store.listReady()).toEqual([]);
        expect(
          yield* store.claim({
            observationId: record.observation.observationId,
            workerId: "worker:rollback",
          }),
        ).toBeNull();
        yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded' WHERE effect_id = 'checkpoint:fixture'`;
        const claim = yield* claimFirst();
        expect(claim.attempt).toBe(1);
        yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'pending' WHERE effect_id = 'checkpoint:fixture'`;
        expect(yield* store.isClaimCurrent(claim)).toBe(false);
        yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded' WHERE effect_id = 'checkpoint:fixture'`;
        expect(yield* store.isClaimCurrent(claim)).toBe(true);
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "preserves a chain's captured ceiling when the installed declaration raises its limit",
    () =>
      Effect.gen(function* () {
        yield* seed;
        yield* commitEvents([runEvent()]);
        const sql = yield* SqlClient.SqlClient;
        const store = yield* Store.ThreadPolicyContinuationStore;
        const initial = yield* claimFirst();
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* commitEvents([runEvent(2, "running")]);
            expect(
              yield* store.complete(initial, {
                outcome: "continue",
                commandId: initial.commandId,
                resultSequence: initial.observation.sourceSequence,
                followupRunId: run(2).id,
              }),
            ).toBe(true);
          }),
        );
        const kind = release.threadKinds![0]!;
        yield* store.install({
          ...release,
          releaseId: "continuation-v2",
          threadKinds: [
            {
              ...kind,
              continuation: {
                type: "plugin",
                localId: "review-next",
                contractVersion: "1",
                domainId: "reviews",
                maxContinuations: 32,
              },
            },
          ],
        });
        yield* commitEvents([runEvent(2)]);
        const child = yield* claimFirst();
        expect(child.observation.lineage).toMatchObject({
          originRunId: run().id,
          depth: 1,
          maxContinuations: 2,
        });
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* commitEvents([runEvent(3, "running")]);
            expect(
              yield* store.complete(child, {
                outcome: "continue",
                commandId: child.commandId,
                resultSequence: child.observation.sourceSequence,
                followupRunId: run(3).id,
              }),
            ).toBe(true);
          }),
        );
        yield* commitEvents([runEvent(3)]);
        const final = yield* claimFirst();
        expect(final.observation.lineage).toMatchObject({
          originRunId: run().id,
          depth: 2,
          maxContinuations: 2,
        });
        expect(
          yield* store
            .complete(final, {
              outcome: "continue",
              commandId: final.commandId,
              resultSequence: final.observation.sourceSequence,
              followupRunId: run(4).id,
            })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "invalid-input" });
        expect(
          yield* store.complete(final, {
            outcome: "complete",
            commandId: final.commandId,
            resultSequence: final.observation.sourceSequence,
          }),
        ).toBe(true);
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "records a changed handler as a cancelled old chain and honors explicit builtin downgrades",
    () =>
      Effect.gen(function* () {
        yield* seed;
        yield* commitEvents([runEvent()]);
        const sql = yield* SqlClient.SqlClient;
        const store = yield* Store.ThreadPolicyContinuationStore;
        const initial = yield* claimFirst();
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* commitEvents([runEvent(2, "running")]);
            yield* store.complete(initial, {
              outcome: "continue",
              commandId: initial.commandId,
              resultSequence: initial.observation.sourceSequence,
              followupRunId: run(2).id,
            });
          }),
        );
        yield* store.install({
          ...release,
          format: 8,
          releaseId: "builtin-again",
          threadKinds: [
            {
              ...release.threadKinds![0]!,
              continuation: { type: "builtin", localId: "chat", contractVersion: "1" },
            },
          ],
        });
        yield* commitEvents([runEvent(2)]);
        expect(yield* store.findByRun(threadId, run(2).id)).toMatchObject({
          status: "cancelled",
          observation: {
            lineage: {
              originRunId: run().id,
              depth: 1,
              maxContinuations: 2,
              handler: { localId: "review-next" },
            },
          },
        });
        yield* commitEvents([runEvent(3, "running")]);
        yield* commitEvents([runEvent(3)]);
        expect(yield* store.findByRun(threadId, run(3).id)).toBeNull();
        expect(yield* store.listReady()).toEqual([]);
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect("retains an exhausted receipt instead of restarting the attempt budget", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* commitEvents([runEvent()]);
      const store = yield* Store.ThreadPolicyContinuationStore;
      let observationId = "";
      for (let attempt = 1; attempt <= Store.MAX_ATTEMPTS; attempt++) {
        const claim = yield* claimFirst(`worker:${attempt}`);
        observationId = claim.observation.observationId;
        expect(claim.attempt).toBe(attempt);
        yield* TestClock.adjust(Store.LEASE_MS);
      }
      expect(yield* store.listReady()).toEqual([]);
      expect(yield* store.get(observationId)).toMatchObject({
        status: "failed",
        attemptCount: Store.MAX_ATTEMPTS,
        lastReason: "attempts-exhausted",
      });
      yield* commitEvents([runEvent(1, "completed", ":after-exhaustion")]);
      expect(yield* store.get(observationId)).toMatchObject({
        status: "failed",
        attemptCount: Store.MAX_ATTEMPTS,
      });
    }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "keeps temporary archive waits but retires superseded observations so they cannot block a later rebind",
    () =>
      Effect.gen(function* () {
        yield* seed;
        yield* commitEvents([runEvent()]);
        const store = yield* Store.ThreadPolicyContinuationStore;
        const sql = yield* SqlClient.SqlClient;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const record = (yield* store.findByRun(threadId, run().id))!;
        yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${DateTime.formatIso(now)} WHERE thread_id = ${threadId}`;
        expect(yield* store.listReady()).toEqual([]);
        expect(yield* store.get(record.observation.observationId)).toMatchObject({
          status: "pending",
        });
        yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = ${threadId}`;
        yield* commitEvents([runEvent(2, "running")]);
        yield* commitEvents([runEvent(2, "cancelled")]);
        yield* store.reconcile;
        expect(yield* store.get(record.observation.observationId)).toMatchObject({
          status: "cancelled",
          lastReason: "stale-source",
        });
        expect(
          yield* projections.assertThreadPolicyRebindAllowed(threadId, binding.revision),
        ).toEqual(binding);
      }).pipe(Effect.provide(testLayer())),
  );
});
