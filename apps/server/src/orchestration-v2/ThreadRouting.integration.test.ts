import { assert, it } from "@effect/vitest";
import {
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ThreadPolicyOperationError,
  ThreadPolicyRefusal,
  CommandId,
  type ThreadId,
} from "@t3tools/contracts";
import type { FeatureHostIntent } from "@t3tools/plugin-api/feature-domain";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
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
  providerInstanceId,
  send,
} from "../../testkit/ThreadPolicyChildWorkFixture.ts";
import { stableId } from "../plugins/canonicalIdentity.ts";
import * as DomainStore from "../plugins/DomainStore.ts";
import { prepareRelatedWork } from "../plugins/ThreadPolicyPlanner.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

const review = { type: "related-work.create", key: "review", task: "Review the patch" } as const;
const isRefusal = Schema.is(ThreadPolicyRefusal);
const isOperationError = Schema.is(ThreadPolicyOperationError);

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

it.effect("waits for the parent worktree before admitting a child", () =>
  Effect.gen(function* () {
    const api = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const command = create("preparing-review");
    const statuses: string[] = [];
    yield* activate(({ parent }) => {
      statuses.push(parent.status);
      return { type: "augment", plan: plan(1, [review]) };
    });
    yield* createProject();
    const before = yield* sink.latestSequence();
    const refusal = yield* api
      .dispatch({
        ...command,
        initialMessage: {
          ...command.initialMessage!,
          workspaceStrategy: { type: "worktree", baseRef: "main" },
        },
      })
      .pipe(Effect.flip);
    assert.ok(isRefusal(refusal));
    assert.strictEqual(refusal.reason, "invalid-decision");
    assert.deepEqual(statuses, ["preparing"]);
    assert.isNull(yield* projections.findThread(command.threadId));
    yield* checkRollback(command, before);
    yield* api.dispatch(command);
    assert.lengthOf((yield* api.getThreadProjection(command.threadId)).subagents, 1);
  }).pipe(Effect.provide(layerRuntime("routing-preparing")), Effect.scoped),
);

const otherProvider = ProviderInstanceId.make("routing-target");
const held = { id: "_t3/session-mode", value: "ask" };
const providerMode = { id: "private-provider-mode", value: true };
const routingAdapters = ProviderAdapterRegistry.layerFromAdapters(
  [providerInstanceId, otherProvider].map((instanceId) => ({
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("Unexpected provider session"),
  })),
);
const targetSnapshot: ServerProvider = {
  instanceId: otherProvider,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "unknown" },
  checkedAt: "2026-12-21T00:00:00.000Z",
  slashCommands: [],
  skills: [],
  models: [
    {
      slug: "reviewer",
      name: "Reviewer",
      isCustom: false,
      capabilities: {
        optionDescriptors: [{ id: providerMode.id, label: "Mode", type: "boolean", role: "mode" }],
      },
    },
  ],
};
const targetInstance = {
  snapshot: { getSnapshot: Effect.succeed(targetSnapshot) },
} as ProviderInstance;

it.effect.each([
  {
    pick: "an unadvertised session mode",
    target: providerInstanceId,
    option: { ...held, value: "private-choice" },
  },
  { pick: "a mode declared by the target", target: otherProvider, option: providerMode },
  { pick: "a held mode on another instance", target: otherProvider, option: held },
])("refuses $pick atomically below full access", ({ target, option }) =>
  Effect.gen(function* () {
    const api = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const command = {
      ...create("limited-review"),
      runtimeMode: "auto-accept-edits" as const,
      modelSelection: { instanceId: providerInstanceId, model: "reviewer", options: [held] },
    };
    const selection = { instanceId: target, model: "reviewer", options: [option] };
    let requested: ModelSelection = selection;
    const scope = yield* activate(() => ({
      type: "augment",
      plan: plan(1, [
        review,
        {
          ...review,
          key: "second",
          modelSelection: requested,
          runtimeMode: "approval-required",
          interactionMode: "plan",
        },
      ]),
    }));
    yield* createProject();
    const before = yield* sink.latestSequence();
    const refusal = yield* api.dispatch(command).pipe(Effect.flip);
    assert.ok(isRefusal(refusal));
    assert.strictEqual(refusal.reason, "invalid-decision");
    assert.notInclude(JSON.stringify(refusal), "private-");
    assert.notInclude(refusal.message, "private-");
    assert.isNull(yield* projections.findThread(command.threadId));
    assert.isNull(yield* projections.findThread(reviewChildId(command)));
    assert.isNull(yield* projections.findThread(reviewChildId(command, "second")));
    yield* checkRollback(command, before);

    requested = { ...command.modelSelection, options: [held, { id: "effort", value: "low" }] };
    const result = yield* api.dispatch(command);
    const parent = yield* api.getThreadProjection(command.threadId);
    assert.lengthOf(parent.subagents, 2);
    const inherited = yield* projections.getThread(reviewChildId(command));
    assert.deepEqual(inherited.modelSelection, command.modelSelection);
    const child = yield* projections.getThread(reviewChildId(command, "second"));
    assert.deepEqual(child.modelSelection, requested);
    assert.strictEqual(child.runtimeMode, "approval-required");
    assert.strictEqual(child.interactionMode, "plan");

    requested = selection;
    const unrestricted = create("full-access-review");
    yield* api.dispatch(unrestricted);
    const allowed = yield* projections.getThread(reviewChildId(unrestricted, "second"));
    assert.deepEqual(allowed.modelSelection, selection);
    yield* Scope.close(scope, Exit.void);
    const replay = yield* api.dispatch(command);
    assert.isTrue(replay.replayed);
    assert.strictEqual(replay.sequence, result.sequence);
  }).pipe(
    Effect.provide(
      layerRuntime("routing-modes", undefined, routingAdapters, undefined, {
        providerInstances: {
          getInstance: (id) => Effect.succeed(id === otherProvider ? targetInstance : undefined),
        },
      }),
    ),
    Effect.scoped,
  ),
);

function reviewChildId(parent: ReturnType<typeof create>, key = "review") {
  const { threadId } = parent;
  const [work] = prepareRelatedWork({
    binding: { ...parent.policySelection!, revision: 1 },
    domainId: identity(threadId).domainId,
    threadId,
    parentRunId: IdAllocator.derive.run({ threadId, ordinal: 1 }),
    supportsInitialRelatedWork: true,
    intents: [{ ...review, key }],
    ownedWorkCount: 0,
    subagents: [],
  });
  return IdAllocator.derive.delegatedTaskThread(work!);
}

it.effect("reserves a derived child ID even after the occupying thread is deleted", () =>
  Effect.gen(function* () {
    const api = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parent = create("collision");
    const childId = reviewChildId(parent);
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

it.effect("refuses a routed message whose command ID is one T3 derives for a tool caller", () =>
  Effect.gen(function* () {
    const api = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    yield* activate(() => ({ type: "augment", plan: plan(1, []) }));
    yield* createProject();
    const derived = CommandId.make(stableId("mcp-thread", "reserved-id", "tool", "data", "guess"));
    const { initialMessage, ...thread } = create("reserved-id");
    const first = { ...thread, commandId: derived, initialMessage };
    const later = send(thread.threadId, derived, "Take the ID");
    for (const command of [first, later]) {
      if (command === later) yield* api.dispatch(thread);
      const before = yield* sink.latestSequence();
      const outcome = yield* api.dispatch(command).pipe(
        Effect.match({
          onFailure: (error) => (isOperationError(error) ? error.code : error._tag),
          onSuccess: () => "accepted",
        }),
      );
      assert.strictEqual(outcome, "command-conflict");
      yield* checkRollback(command, before);
    }
    // Without routing a message saves no plugin receipt, so the ID is nobody else's to lose.
    const { policySelection: _policy, ...unrouted } = create("unrouted");
    yield* api.dispatch({ ...unrouted, commandId: derived });
    yield* api.dispatch(
      send(unrouted.threadId, stableId("mcp-thread", "unrouted"), "Take another ID"),
    );
    yield* api.dispatch(send(thread.threadId, "ordinary-id", "Send normally"));
    const domains = yield* DomainStore.DomainStore;
    const { pluginId, domainId } = identity(thread.threadId);
    assert.isNotNull(yield* domains.receipt(pluginId, domainId, "ordinary-id"));
  }).pipe(Effect.provide(layerRuntime("routing-reserved-id")), Effect.scoped),
);
