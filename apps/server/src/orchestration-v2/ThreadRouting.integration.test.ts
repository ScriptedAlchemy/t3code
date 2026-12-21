import { assert, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  ThreadPolicyRefusal,
  CommandId,
  type ThreadId,
} from "@t3tools/contracts";
import type { FeatureHostIntent } from "@t3tools/plugin-api/feature-domain";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import {
  activate,
  create,
  createProject,
  identity,
  layerRuntime,
  plan,
  send,
} from "../../testkit/ThreadPolicyChildWorkFixture.ts";
import * as DomainStore from "../plugins/DomainStore.ts";
import { prepareRelatedWork } from "../plugins/ThreadPolicyPlanner.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const review = { type: "related-work.create", key: "review", task: "Review the patch" } as const;
const isRefusal = Schema.is(ThreadPolicyRefusal);

const checkRollback = Effect.fn("ThreadRouting.checkRollback")(function* (
  command: { threadId: ThreadId; commandId: CommandId },
  sequence: number,
) {
  const domains = yield* DomainStore.DomainStore;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const sink = yield* EventSink.EventSinkV2;
  const source = identity(command.threadId);
  assert.strictEqual(yield* sink.latestSequence(), sequence);
  assert.isNull(yield* domains.inspect(source));
  assert.isEmpty(yield* domains.readCommitted(source));
  assert.isNull(yield* domains.receipt(source.pluginId, source.domainId, command.commandId));
  assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
  assert.isEmpty(yield* outbox.listByCommandId(command.commandId));
});

it.effect("rolls back both starts and receipts when the routing plugin unloads during commit", () =>
  Effect.gen(function* () {
    const api = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const registration = yield* activate();
    yield* createProject();
    const command = create("retired-routing");
    const before = yield* sink.latestSequence();
    const enqueue = outbox.enqueue;
    let inserted: ReadonlyArray<ThreadId> = [];
    using _retire = vi.spyOn(outbox, "enqueue").mockImplementation((effects) =>
      enqueue(effects).pipe(
        Effect.tap(() => {
          inserted = effects
            .filter(({ request }) => request.type === "provider-turn.start")
            .map(({ threadId }) => threadId);
          return Scope.close(registration, Exit.void);
        }),
      ),
    );
    const refusal = yield* api.dispatch(command).pipe(Effect.flip);
    assert.ok(isRefusal(refusal));
    assert.strictEqual(refusal.reason, "unavailable");
    assert.lengthOf(inserted, 2);
    for (const id of inserted) assert.isNull(yield* projections.findThread(id));
    yield* checkRollback(command, before);
  }).pipe(Effect.provide(layerRuntime("routing-retirement")), Effect.scoped),
);

it.effect.each([
  { change: "binding", reason: "stale-binding" },
  { change: "project", reason: "invalid-decision" },
  { change: "revision", reason: "stale-decision" },
] as const)(
  "rejects a routed send when the parent $change changes after planning",
  ({ change, reason }) =>
    Effect.gen(function* () {
      const api = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const domains = yield* DomainStore.DomainStore;
      const { initialMessage: _unused, ...parent } = create("routing-drift");
      const { threadId } = parent;
      yield* activate();
      yield* createProject();
      yield* api.dispatch(parent);
      const source = {
        ...send(threadId, "start-review", "create"),
        dispatchMode: { type: "start_immediately" as const },
      };
      const before = yield* sink.latestSequence();
      const commit = sink.commitCommand;
      const invalidate = Effect.gen(function* () {
        if (change === "revision") return yield* domains.bumpCoreRevisions([threadId]);
        const field = change === "binding" ? "$.policy.revision" : "$.projectId";
        yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, ${field}, ${change === "binding" ? 2 : "another"})
        WHERE thread_id = ${threadId}
      `;
      }).pipe(Effect.orDie);
      using _invalidate = vi
        .spyOn(sink, "commitCommand")
        .mockImplementation((input) => Effect.andThen(invalidate, commit(input)));
      const refusal = yield* api.dispatch(source).pipe(Effect.flip);
      assert.ok(isRefusal(refusal));
      assert.strictEqual(refusal.reason, reason);
      yield* checkRollback(source, before);
    }).pipe(Effect.provide(layerRuntime("routing-drift-" + change)), Effect.scoped),
);

it.effect("validates every requested child before admitting an atomic first message", () =>
  Effect.gen(function* () {
    const api = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const command = { ...create("review-admission"), runtimeMode: "approval-required" as const };
    let extra: FeatureHostIntent | undefined;
    yield* activate(() => ({ type: "augment", plan: plan(1, extra ? [review, extra] : [review]) }));
    yield* createProject();
    const before = yield* sink.latestSequence();
    for (const invalid of [
      review,
      { ...review, key: "second", unknownField: "invalid" },
      { ...review, key: "second", runtimeMode: "full-access" },
      {
        ...review,
        key: "second",
        modelSelection: { instanceId: ProviderInstanceId.make("missing"), model: "fixture" },
      },
    ] as const) {
      extra = invalid;
      const refusal = yield* api.dispatch(command).pipe(Effect.flip);
      assert.ok(isRefusal(refusal));
      assert.strictEqual(refusal.reason, "invalid-decision");
      assert.isNull(yield* projections.findThread(command.threadId));
      yield* checkRollback(command, before);
    }
    extra = undefined;
    yield* api.dispatch(command);
    assert.lengthOf((yield* api.getThreadProjection(command.threadId)).subagents, 1);
  }).pipe(Effect.provide(layerRuntime("routing-admission")), Effect.scoped),
);

it.effect("reserves a derived child ID even after the occupying thread is deleted", () =>
  Effect.gen(function* () {
    const api = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parent = create("collision");
    const { threadId } = parent;
    const [work] = prepareRelatedWork({
      binding: { ...parent.policySelection!, revision: 1 },
      domainId: identity(threadId).domainId,
      threadId,
      parentRunId: IdAllocator.derive.run({ threadId, ordinal: 1 }),
      supportsInitialRelatedWork: true,
      intents: [review],
      ownedWorkCount: 0,
      subagents: [],
    });
    const childId = IdAllocator.derive.delegatedTaskThread(work!);
    yield* activate();
    yield* createProject();
    const { initialMessage: _message, policySelection: _policy, ...ordinary } = create("occupant");
    yield* api.dispatch({ ...ordinary, threadId: childId });
    for (const deleted of [false, true]) {
      if (deleted)
        yield* api.dispatch({
          type: "thread.delete",
          threadId: childId,
          commandId: CommandId.make("delete-occupant"),
        });
      const existing = yield* projections.getThread(childId);
      assert.strictEqual(existing.deletedAt !== null, deleted);
      const before = yield* sink.latestSequence();
      const refusal = yield* api.dispatch(parent).pipe(Effect.flip);
      assert.ok(isRefusal(refusal));
      assert.strictEqual(refusal.reason, "stale-decision");
      assert.deepEqual(yield* projections.getThread(childId), existing);
      yield* checkRollback(parent, before);
    }
  }).pipe(Effect.provide(layerRuntime("routing-collision")), Effect.scoped),
);
