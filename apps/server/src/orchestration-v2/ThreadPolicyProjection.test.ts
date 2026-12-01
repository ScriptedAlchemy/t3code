import { assert, it } from "@effect/vitest";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  threadPolicySummaryOf,
  THREAD_POLICY_HISTORY_MAX_BYTES,
  CommandId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type ThreadKindDeclaration,
  type ThreadPolicyBinding,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ThreadPolicyRegistry from "../plugins/ThreadPolicyRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";

const layerStores = Layer.merge(ProjectionStore.layer, EventStore.layer).pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const layerTest = EventSink.layer.pipe(Layer.provideMerge(layerStores));

const create = Effect.fn("ThreadPolicyProjection.test.create")(function* (id: string) {
  const sink = yield* EventSink.EventSinkV2;
  const threadId = ThreadId.make(id);
  const now = yield* DateTime.now;
  const providerInstanceId = ProviderInstanceId.make("codex");
  const event = {
    id: EventId.make(`${id}:created`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("policy-project"),
      title: "Policy conversation",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  } satisfies OrchestrationV2DomainEvent;
  yield* sink.commitCommand({
    commandId: CommandId.make(`${id}:create`),
    commandType: "thread.create",
    threadId,
    acceptedAt: now,
    events: [event],
    effects: [],
  });
  return event;
});

const selected: ThreadPolicyBinding = {
  kind: { pluginId: "fixture.policy", localId: "review", contractVersion: "1" },
  configVersion: 1,
  config: { threshold: 4 },
  revision: 2,
};

const installSelected = Effect.fn("ThreadPolicyProjection.test.installSelected")(function* (
  id: string,
) {
  const sink = yield* EventSink.EventSinkV2;
  const created = yield* create(id);
  yield* sink.commitCommand({
    commandId: CommandId.make(`${id}:bind`),
    commandType: "thread.policy.rebind",
    threadId: created.threadId,
    acceptedAt: created.occurredAt,
    events: [
      {
        ...created,
        id: EventId.make(`${id}:bound`),
        type: "thread.policy-bound",
        payload: { previousBinding: BUILTIN_CHAT_POLICY_BINDING, binding: selected },
      },
    ],
    effects: [],
  });
  const services = yield* Layer.build(ThreadPolicyRegistry.layer.pipe(Layer.fresh));
  const registry = Context.get(services, ThreadPolicyRegistry.ThreadPolicyRegistry);
  const declaration: ThreadKindDeclaration = {
    localId: selected.kind.localId,
    contractVersion: selected.kind.contractVersion,
    configVersion: selected.configVersion,
    routing: { type: "builtin", localId: "chat", contractVersion: "1" },
    continuation: { type: "builtin", localId: "chat", contractVersion: "1" },
  };
  const release = {
    format: 7 as const,
    pluginId: selected.kind.pluginId,
    releaseId: "scope-fixture-v1",
    hostApiVersion: "1",
    effectVersion: "4.1.6",
    reactVersion: "19.3.0",
    operations: [],
    contributions: [],
    threadKinds: [declaration] as const,
    artifacts: { node: { entry: "https://example.com/mf-manifest.json", expose: "./feature" } },
  };
  yield* registry.configure({ format: 1, plugins: [{ enabled: true, release }] });
  const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
    Scope.close(owned, Exit.void),
  );
  yield* registry
    .register({
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      generation: "first",
      implementation: { declaration, config: Schema.Struct({ threshold: Schema.Number }) },
      isCurrent: () => true,
    })
    .pipe(Scope.provide(scope));
  yield* registry.finish;
  return { created, scope, pin: yield* registry.resolve(selected) };
});

it.layer(layerTest)("thread policy persistence", (it) => {
  it.effect("bounds history by encoded bytes and keeps configuration out of shell rows", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const created = yield* create("policy-byte-budget");
      const threadId = created.threadId;
      let previousBinding = BUILTIN_CHAT_POLICY_BINDING;
      for (let revision = 2; revision <= 6; revision++) {
        const binding = { ...selected, revision, config: { text: "😀".repeat(15_000) } };
        yield* sink.commitCommand({
          commandId: CommandId.make(`policy-byte-budget:bind-${revision}`),
          commandType: "thread.policy.rebind",
          threadId,
          acceptedAt: created.occurredAt,
          events: [
            {
              ...created,
              id: EventId.make(`policy-byte-budget:bound-${revision}`),
              type: "thread.policy-bound",
              payload: { previousBinding, binding },
            },
          ],
          effects: [],
        });
        previousBinding = binding;
      }
      const first = yield* store.getThreadPolicyHistory(threadId, { limit: 100 });
      assert.deepEqual(
        first.history.entries.map((entry) => entry.binding.revision),
        [6, 5, 4, 3],
      );
      assert.strictEqual(first.history.nextBeforeRevision, 3);
      assert.isAtMost(
        new TextEncoder().encode(JSON.stringify(first.history)).byteLength,
        THREAD_POLICY_HISTORY_MAX_BYTES,
      );
      const second = yield* store.getThreadPolicyHistory(threadId, {
        beforeRevision: 3,
        limit: 100,
      });
      assert.deepEqual(
        second.history.entries.map((entry) => entry.binding.revision),
        [2, 1],
      );
      assert.isNull(second.history.nextBeforeRevision);
      const shell = yield* store.getThreadShell(threadId);
      assert.deepEqual(
        shell?.policySummary,
        threadPolicySummaryOf({ policyBinding: previousBinding }),
      );
      assert.isBelow(new TextEncoder().encode(JSON.stringify(shell)).byteLength, 10_000);
    }),
  );

  it.effect(
    "preserves selection through ordinary metadata writes, pruned events and bounded history reads",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const created = yield* create("policy-history");
        const threadId = created.threadId;
        assert.deepEqual(
          (yield* store.getThread(threadId)).policyBinding,
          BUILTIN_CHAT_POLICY_BINDING,
        );
        const rebound = {
          id: EventId.make("policy-history:bound"),
          type: "thread.policy-bound",
          threadId,
          occurredAt: created.occurredAt,
          payload: { previousBinding: BUILTIN_CHAT_POLICY_BINDING, binding: selected },
        } satisfies OrchestrationV2DomainEvent;
        yield* sink.commitCommand({
          commandId: CommandId.make("policy-history:bind"),
          commandType: "thread.policy.rebind",
          threadId,
          acceptedAt: created.occurredAt,
          events: [rebound],
          effects: [],
        });
        yield* store.apply({
          ...created,
          id: EventId.make("policy-history:renamed"),
          type: "thread.metadata-updated",
          payload: { ...created.payload, title: "Renamed conversation" },
        });
        yield* sql`DELETE FROM orchestration_events WHERE stream_id = ${threadId}`;
        assert.deepEqual((yield* store.getThread(threadId)).policyBinding, selected);
        assert.deepEqual(
          (yield* store.getThreadShell(threadId))?.policySummary,
          threadPolicySummaryOf({ policyBinding: selected }),
        );
        const first = yield* store.getThreadPolicyHistory(threadId, { limit: 1 });
        assert.deepEqual(
          first.history.entries.map((entry) => entry.binding),
          [selected],
        );
        assert.strictEqual(first.history.nextBeforeRevision, 2);
        const second = yield* store.getThreadPolicyHistory(threadId, {
          beforeRevision: 2,
          limit: 1,
        });
        assert.deepEqual(
          second.history.entries.map((entry) => entry.binding),
          [BUILTIN_CHAT_POLICY_BINDING],
        );
        assert.isNull(second.history.nextBeforeRevision);
        const stale = yield* store.assertThreadPolicyRebindAllowed(threadId, 1).pipe(Effect.flip);
        assert.strictEqual(stale._tag, "ThreadPolicyRefusal");
        if (stale._tag === "ThreadPolicyRefusal") assert.strictEqual(stale.reason, "stale-binding");
        const staleEvent = yield* sql.withTransaction(store.apply(rebound)).pipe(Effect.result);
        assert.strictEqual(staleEvent._tag, "Failure");
        assert.lengthOf((yield* store.getThreadPolicyHistory(threadId)).history.entries, 2);

        const projection = ProjectionStore.applyToProjection(
          ProjectionStore.emptyProjection(created),
          rebound,
        );
        assert.deepEqual(projection.thread.policyBinding, selected);
        yield* store.apply({
          ...created,
          id: EventId.make("policy-history:deleted"),
          type: "thread.deleted",
          payload: { ...created.payload, deletedAt: created.occurredAt },
        });
        assert.deepEqual(
          yield* sql`SELECT 1 FROM orchestration_v2_thread_policy_history WHERE thread_id = ${threadId}`,
          [],
        );
        assert.strictEqual(
          (yield* store.getThreadPolicyHistory(threadId).pipe(Effect.flip))._tag,
          "ProjectionStoreThreadNotFoundError",
        );
      }),
  );

  it.effect(
    "rechecks unfinished plugin work inside the commit after a successful idle preflight",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const created = yield* create("policy-race");
        const threadId = created.threadId;
        yield* store.assertThreadPolicyRebindAllowed(threadId, 1);
        yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status, attempt_count,
          available_at, created_at, updated_at
        ) VALUES ('policy-race:task', 'policy-race:command', ${threadId}, 'plugin.task', '{}', 'pending', 0,
          '2026-11-30T00:00:00.000Z', '2026-11-30T00:00:00.000Z', '2026-11-30T00:00:00.000Z')
      `;
        const event = {
          id: EventId.make("policy-race:bound"),
          type: "thread.policy-bound",
          threadId,
          occurredAt: created.occurredAt,
          payload: { previousBinding: BUILTIN_CHAT_POLICY_BINDING, binding: selected },
        } satisfies OrchestrationV2DomainEvent;
        const commit = () =>
          sink.commitCommand({
            commandId: CommandId.make("policy-race:bind"),
            commandType: "thread.policy.rebind",
            threadId,
            acceptedAt: created.occurredAt,
            events: [event],
            effects: [],
          });
        const refused = yield* commit().pipe(Effect.result);
        assert.strictEqual(refused._tag, "Failure");
        assert.deepEqual(
          (yield* store.getThread(threadId)).policyBinding,
          BUILTIN_CHAT_POLICY_BINDING,
        );
        assert.lengthOf((yield* store.getThreadPolicyHistory(threadId)).history.entries, 1);
        yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'cancelled' WHERE effect_id = 'policy-race:task'`;
        yield* commit();
        assert.deepEqual((yield* store.getThread(threadId)).policyBinding, selected);
      }),
  );

  it.effect(
    "refuses a pending approval until it is resolved, while maintenance does not hold the binding",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const created = yield* create("policy-approval");
        const threadId = created.threadId;
        yield* sql`
        INSERT INTO orchestration_v2_projection_runtime_requests (
          runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json
        ) VALUES ('policy-approval:request', ${threadId}, 'policy-approval:node', 'approval', 'pending',
          '2026-11-30T00:00:00.000Z', '{}')
      `;
        const refused = yield* store.assertThreadPolicyRebindAllowed(threadId, 1).pipe(Effect.flip);
        assert.strictEqual(refused._tag, "ThreadPolicyRefusal");
        if (refused._tag === "ThreadPolicyRefusal") assert.strictEqual(refused.reason, "busy");
        yield* sql`UPDATE orchestration_v2_projection_runtime_requests SET status = 'resolved' WHERE thread_id = ${threadId}`;
        yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status, attempt_count,
          available_at, created_at, updated_at
        ) VALUES ('policy-approval:title', 'policy-approval:command', ${threadId}, 'thread-title.generate', '{}', 'pending', 0,
          '2026-11-30T00:00:00.000Z', '2026-11-30T00:00:00.000Z', '2026-11-30T00:00:00.000Z')
      `;
        assert.deepEqual(
          yield* store.assertThreadPolicyRebindAllowed(threadId, 1),
          BUILTIN_CHAT_POLICY_BINDING,
        );
      }),
  );

  it.effect(
    "rejects plans admitted under an older binding or unloaded generation before writing events",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sink = yield* EventSink.EventSinkV2;
        const created = yield* create("policy-plan-fence");
        const threadId = created.threadId;
        yield* sink.commitCommand({
          commandId: CommandId.make("policy-plan-fence:bind"),
          commandType: "thread.policy.rebind",
          threadId,
          acceptedAt: created.occurredAt,
          events: [
            {
              ...created,
              id: EventId.make("policy-plan-fence:bound"),
              type: "thread.policy-bound",
              payload: { previousBinding: BUILTIN_CHAT_POLICY_BINDING, binding: selected },
            },
          ],
          effects: [],
        });
        const sequence = yield* sink.latestSequence({ threadId });
        for (const [label, binding, current] of [
          ["old-binding", BUILTIN_CHAT_POLICY_BINDING, true],
          ["unloaded", selected, false],
          ["different-config", { ...selected, config: { threshold: 999 } }, true],
        ] as const) {
          const result = yield* sink
            .commitCommand({
              commandId: CommandId.make(`policy-plan-fence:${label}`),
              commandType: "thread.metadata.update",
              threadId,
              acceptedAt: created.occurredAt,
              threadPolicyPins: [
                {
                  threadId,
                  pin: {
                    binding,
                    releaseId: "fixture-v1",
                    generation: "first",
                    supportsRelatedWork: false,
                    supportsRelatedWorkInterrupts: false,
                    supportsInitialRelatedWork: false,
                    isCurrent: () => current,
                  },
                },
              ],
              events: [
                {
                  ...created,
                  id: EventId.make(`policy-plan-fence:${label}`),
                  type: "thread.metadata-updated",
                  payload: { ...created.payload, title: "Must not commit" },
                },
              ],
              effects: [],
            })
            .pipe(Effect.result);
          assert.strictEqual(result._tag, "Failure", label);
        }
        assert.strictEqual(yield* sink.latestSequence({ threadId }), sequence);
        assert.strictEqual((yield* store.getThread(threadId)).title, created.payload.title);
        assert.deepEqual((yield* store.getThread(threadId)).policyBinding, selected);
      }),
  );

  it.effect.each([
    "final SQL read",
    "publication lane",
    "provider-batch publication lane",
  ] as const)("rolls back tentative writes when the policy unloads during the %s", (pauseAt) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const id = `policy-unload:${pauseAt}`;
      const { created, scope, pin } = yield* installSelected(id);
      const threadId = created.threadId;
      const history = yield* store.getThreadPolicyHistory(threadId);
      const readCompleted = yield* Deferred.make<void>();
      const generationChecked = yield* Deferred.make<void>();
      const resumeRead = yield* Deferred.make<void>();
      const publicationHeld = yield* Deferred.make<void>();
      const resumePublication = yield* Deferred.make<void>();
      let holdPublication = pauseAt !== "final SQL read";
      let tentativeRead = false;
      const pausedStore = ProjectionStore.ProjectionStoreV2.of({
        ...store,
        findThread: Effect.fn("ThreadPolicyProjection.test.pausedRead")(function* (
          requestedId: ThreadId,
        ) {
          const thread = yield* store.findThread(requestedId);
          if (requestedId === threadId && thread?.title === "Tentative policy title") {
            tentativeRead = true;
            yield* Deferred.succeed(readCompleted, undefined);
            if (pauseAt === "final SQL read") yield* Deferred.await(resumeRead);
          }
          return thread;
        }),
      });
      const pausedEvents = EventStore.EventStoreV2.of({
        ...eventStore,
        publishCommitted: Effect.fn("ThreadPolicyProjection.test.pausedPublication")(function* (
          events: Parameters<EventStore.EventStoreV2Shape["publishCommitted"]>[0],
        ) {
          if (holdPublication) {
            holdPublication = false;
            yield* Deferred.succeed(publicationHeld, undefined);
            yield* Deferred.await(resumePublication);
          }
          yield* eventStore.publishCommitted(events);
        }),
      });
      const services = yield* Layer.build(
        EventSink.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ProjectionStore.ProjectionStoreV2, pausedStore),
              Layer.succeed(EventStore.EventStoreV2, pausedEvents),
            ),
          ),
          Layer.fresh,
        ),
      );
      const sink = Context.get(services, EventSink.EventSinkV2);
      const accepted = {
        commandId: CommandId.make(`${id}:accepted`),
        commandType: "thread.metadata.update",
        threadId,
        acceptedAt: created.occurredAt,
        threadPolicyPins: [{ threadId, pin }],
        events: [
          {
            ...created,
            id: EventId.make(`${id}:accepted`),
            type: "thread.metadata-updated",
            payload: { ...created.payload, title: "Committed policy title" },
          },
        ],
        effects: [],
      } satisfies Parameters<EventSink.EventSinkV2Shape["commitCommand"]>[0];
      yield* Effect.gen(function* () {
        const first = yield* sink.commitCommand(accepted).pipe(Effect.forkScoped);
        if (pauseAt !== "final SQL read") {
          yield* Deferred.await(publicationHeld).pipe(
            Effect.raceFirst(
              Fiber.join(first).pipe(
                Effect.andThen(
                  Effect.die(new Error("First command completed before publication paused.")),
                ),
              ),
            ),
          );
        } else yield* Fiber.join(first);
        const sequence = yield* sink.latestSequence({ threadId });
        const commandId = CommandId.make(`${id}:refused`);
        const effectId = `${id}:tentative-effect`;
        const observedPin = {
          ...pin,
          isCurrent: () => {
            const current = pin.isCurrent();
            if (tentativeRead && current) Deferred.doneUnsafe(generationChecked, Effect.void);
            return current;
          },
        };
        const second = yield* sink
          .commitCommand({
            ...accepted,
            commandId,
            threadPolicyPins: [{ threadId, pin: observedPin }],
            events: [
              {
                ...created,
                id: EventId.make(`${id}:tentative`),
                type: "thread.metadata-updated",
                payload: { ...created.payload, title: "Tentative policy title" },
              },
            ],
            effects: [
              {
                id: effectId,
                commandId,
                threadId,
                request: { type: "thread-title.generate", kind: { type: "regenerate" } },
              },
            ],
          })
          .pipe(
            (commit) =>
              pauseAt === "provider-batch publication lane"
                ? sink.withProviderBatch(commit)
                : commit,
            // In-memory SQL is synchronous; after the checked-generation signal,
            // this writer must reach the held lane before the test fiber can resume.
            Effect.provideService(Scheduler.PreventSchedulerYield, true),
            Effect.result,
            Effect.forkScoped,
          );
        yield* Deferred.await(
          pauseAt === "final SQL read" ? readCompleted : generationChecked,
        ).pipe(
          Effect.raceFirst(
            Fiber.join(second).pipe(
              Effect.andThen(
                Effect.die(new Error("Policy writer completed before its admission paused.")),
              ),
            ),
          ),
        );
        yield* Scope.close(scope, Exit.void);
        assert.isFalse(pin.isCurrent());
        yield* Deferred.succeed(resumeRead, undefined);
        yield* Deferred.succeed(resumePublication, undefined);
        const committed = yield* Fiber.join(first);
        assert.isTrue(committed.committed);
        assert.strictEqual((yield* Fiber.join(second))._tag, "Failure");
        assert.strictEqual(yield* sink.latestSequence({ threadId }), sequence);
        assert.strictEqual((yield* store.getThread(threadId)).title, "Committed policy title");
        assert.deepEqual(yield* store.getThreadPolicyHistory(threadId), history);
        assert.deepEqual(
          yield* sql`SELECT 1 FROM orchestration_command_receipts WHERE command_id = ${commandId}`,
          [],
        );
        assert.deepEqual(
          yield* sql`SELECT 1 FROM orchestration_v2_effect_outbox WHERE effect_id = ${effectId}`,
          [],
        );
        const replayed = yield* sink.commitCommand(accepted);
        assert.isFalse(replayed.committed);
        assert.deepEqual(replayed.receipt, committed.receipt);
        assert.strictEqual(yield* sink.latestSequence({ threadId }), sequence);
      }).pipe(
        Effect.ensuring(
          Deferred.succeed(resumeRead, undefined).pipe(
            Effect.andThen(Deferred.succeed(resumePublication, undefined)),
          ),
        ),
      );
    }).pipe(Effect.scoped),
  );
});
