import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ThreadPolicyOperationError, ThreadPolicyRefusal } from "@t3tools/contracts/threadPolicy";
import type { FeatureHostIntent } from "@t3tools/plugin-api/feature-domain";
import type { FeatureThreadRoutingInput } from "@t3tools/plugin-api/feature-thread-policy";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { rs } from "@rstest/core";

import { makeControlledProvider } from "../../testkit/ControlledProvider.ts";
import {
  activate,
  awaitProviderTurn,
  awaitRunStatus,
  create,
  createProject,
  decodeState,
  identity,
  layerRuntime,
  plan,
  providerInstanceId,
  route,
  send,
} from "../../testkit/ThreadPolicyChildWorkFixture.ts";
import { stableId } from "../plugins/canonicalIdentity.ts";
import * as DomainStore from "../plugins/DomainStore.ts";
import { prepareRelatedWork } from "../plugins/ThreadPolicyPlanner.ts";
import * as ThreadPolicyRegistry from "../plugins/ThreadPolicyRegistry.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import { isNativeSlashCommand } from "./CommandPolicy.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PolicyApproval from "./PolicyApproval.ts";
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
    using _retire = rs.spyOn(outbox, "enqueue").mockImplementation((effects) =>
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
      using _invalidate = rs
        .spyOn(sink, "commitCommand")
        .mockImplementation((input) => Effect.andThen(invalidate, commit(input)));
      const refusal = yield* api.dispatch(source).pipe(Effect.flip);
      assert.ok(isRefusal(refusal));
      assert.strictEqual(refusal.reason, reason);
      yield* checkRollback(source, before);
    }).pipe(Effect.provide(layerRuntime("routing-drift-" + change)), Effect.scoped),
);

it.effect("routes a queued edit by who wrote the text it leaves", () =>
  Effect.gen(function* () {
    const api = yield* Orchestrator.OrchestratorV2;
    const routed: Array<readonly [string, unknown]> = [];
    yield* activate(({ command, source }) => {
      routed.push([command.text, source]);
      return { type: "augment", plan: plan(routed.length, []) };
    });
    yield* createProject();
    const { threadId } = create("edit-author");
    yield* api.dispatch(create("edit-author"));
    const person = { createdBy: "user", creationSource: "web" } as const;
    const agent = { createdBy: "agent", creationSource: "mcp" } as const;
    const sender = ThreadId.make("edit-author:sender");
    const editor = ThreadId.make("edit-author:editor");
    const queue = (id: string, author: typeof person | typeof agent) =>
      Effect.gen(function* () {
        const message = {
          ...send(threadId, id, id),
          ...author,
          ...(author === agent ? { senderThreadId: sender } : {}),
        };
        yield* api.dispatch(message);
        const { runs } = yield* api.getThreadProjection(threadId);
        const runId = runs.find((run) => run.userMessageId === message.messageId)!.id;
        return (text: string, by: typeof person | typeof agent) =>
          api
            .dispatch({
              type: "queued-run.edit",
              commandId: CommandId.make(`${id}:${text}`),
              threadId,
              runId,
              text,
              ...by,
              ...(by === agent ? { senderThreadId: editor } : {}),
            })
            .pipe(
              Effect.andThen(api.getThreadProjection(threadId)),
              Effect.map(({ messages }) => messages.find(({ id }) => id === message.messageId)!),
            );
      });

    const editPersons = yield* queue("persons", person);
    const editAgents = yield* queue("agents", agent);
    routed.length = 0;
    yield* editPersons("person edits own", person);
    const taken = yield* editPersons("/goal agent edits person's", agent);
    const returned = yield* editPersons("person edits again", person);
    const agents = yield* editAgents("agent edits agent's", agent);
    const adopted = yield* editAgents("person edits agent's", person);
    assert.deepEqual(routed, [
      ["person edits own", person],
      ["/goal agent edits person's", agent],
      ["person edits again", person],
      ["agent edits agent's", agent],
      ["person edits agent's", person],
    ]);
    assert.strictEqual(taken.senderThreadId, editor);
    assert.isFalse(isNativeSlashCommand(taken));
    assert.isUndefined(returned.senderThreadId);
    assert.strictEqual(agents.senderThreadId, editor);
    assert.isUndefined(adopted.senderThreadId);
  }).pipe(Effect.provide(layerRuntime("edit-author")), Effect.scoped),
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

it.effect("a steer delegates under the existing run without restarting it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-routing-steer-" });
    const delivered: string[] = [];
    const provider = yield* makeControlledProvider(providerInstanceId, {
      onSteer: ({ message }) => Effect.sync(() => void delivered.push(message.messageId)),
    });
    yield* Effect.gen(function* () {
      const api = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* activate((input) => ({
        type: "augment",
        plan: plan(1, input.command.text === "Review the patch" ? [review] : []),
      }));
      yield* createProject(root);
      const parent = create("routing-steer");
      const { threadId } = parent;
      yield* api.dispatch(parent);
      yield* worker.drain();
      const [run] = (yield* api.getThreadProjection(threadId)).runs;
      yield* awaitProviderTurn(threadId, run!.id);

      const steer = {
        ...send(threadId, "routing-steer:review", "Review the patch"),
        dispatchMode: { type: "steer_active" as const, targetRunId: run!.id },
      };
      const accepted = yield* api.dispatch(steer);
      const replay = yield* api.dispatch(steer);
      assert.isTrue(replay.replayed);
      assert.strictEqual(replay.sequence, accepted.sequence);
      yield* worker.drain();
      const { runs, subagents } = yield* api.getThreadProjection(threadId);
      assert.lengthOf(runs, 1);
      assert.deepInclude(runs[0]!, { id: run!.id, status: "running" });
      assert.lengthOf(subagents, 1);
      assert.strictEqual(subagents[0]!.runId, run!.id);
      assert.strictEqual(subagents[0]!.parentNodeId, run!.rootNodeId);
      assert.strictEqual(subagents[0]!.policyOwnership?.key, review.key);
      assert.deepEqual(delivered, [steer.messageId]);
    }).pipe(Effect.provide(layerRuntime("routing-steer", undefined, provider.layer)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("wakes a parent once with its child's early result, which cannot delegate again", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-routing-source-" });
    const provider = yield* makeControlledProvider(providerInstanceId, {
      onSteer: () => Effect.void,
    });
    yield* Effect.gen(function* () {
      const api = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const registry = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
      const inputs: Array<FeatureThreadRoutingInput> = [];
      yield* activate((input) => {
        inputs.push(input);
        const count = decodeState(input.snapshot.state).count + 1;
        const key = `review-${count}`;
        return {
          type: "augment",
          plan: plan(count, input.source?.createdBy === "user" ? [{ ...review, key }] : []),
        };
      });
      yield* createProject(root);
      const { threadId } = create("routing-source");
      yield* api.dispatch(create("routing-source"));
      const [parentRun] = (yield* api.getThreadProjection(threadId)).runs;
      const [task] = (yield* api.getThreadProjection(threadId)).subagents;
      const childId = task!.childThreadId!;
      const [childRun] = (yield* api.getThreadProjection(childId)).runs;
      yield* worker.drain();
      yield* awaitProviderTurn(threadId, parentRun!.id);
      yield* awaitProviderTurn(childId, childRun!.id);

      yield* provider.finish(childRun!.id, "completed");
      yield* sink.stream({ threadId, afterSequence: 0, eventType: "subagent.updated" }).pipe(
        Stream.filter(
          ({ event }) => event.type === "subagent.updated" && event.payload.status === "completed",
        ),
        Stream.runHead,
      );
      const early = (yield* api.getThreadProjection(threadId)).runs[0]!;
      assert.strictEqual(early.status, "running");
      assert.deepEqual(early.delegatedCompletion?.delivery?.taskIds, [task!.id]);
      const wake = yield* sink
        .stream({ threadId, afterSequence: 0, eventType: "message.updated" })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "message.updated" && event.payload.delegatedCompletion !== undefined,
          ),
          Stream.runHead,
        );
      assert.isTrue(Option.isSome(wake));
      yield* worker.drain();
      yield* provider.finish(parentRun!.id, "completed");
      yield* awaitRunStatus(threadId, parentRun!.id, "completed", 0);
      yield* worker.drain();

      const agent = { createdBy: "agent", creationSource: "server" } as const;
      const system = { createdBy: "system", creationSource: "server" } as const;
      yield* api.dispatch({ ...send(threadId, "routing-system", "Review the patch"), ...system });
      const next = (yield* api.getThreadProjection(threadId)).runs.at(-1)!;
      yield* worker.drain();
      yield* awaitProviderTurn(threadId, next.id);
      yield* provider.finish(next.id, "completed");
      yield* awaitRunStatus(threadId, next.id, "completed", 0);
      yield* worker.drain();
      yield* api.dispatch(send(threadId, "routing-person", "Review the patch"));
      const person = { createdBy: "user", creationSource: "web" } as const;
      assert.deepEqual(
        inputs.map(({ source }) => source),
        [person, agent, system, person],
      );
      const settled = yield* api.getThreadProjection(threadId);
      assert.lengthOf(
        settled.messages.filter((message) => message.delegatedCompletion !== undefined),
        1,
      );
      assert.deepEqual(
        settled.subagents.map((entry) => entry.policyOwnership?.key),
        ["review-1", "review-4"],
      );

      const { binding, source: _source, ...unsigned } = inputs[0]!;
      const pin = yield* registry.resolve(binding);
      const refusal = yield* pin.routing!.decide(unsigned).pipe(Effect.flip);
      assert.strictEqual(refusal.reason, "invalid-input");
      assert.lengthOf(inputs, 4);
    }).pipe(Effect.provide(layerRuntime("routing-source", undefined, provider.layer)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.each(["same", "missing", "different"] as const)(
  "settles a saved decision without calling its plugin again when the saved author is the %s one",
  (saved) =>
    Effect.gen(function* () {
      const api = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const inputs: Array<FeatureThreadRoutingInput> = [];
      yield* activate(
        (input) => {
          inputs.push(input);
          return { type: "needs-approval", summary: "Review the patch", plan: plan(1, [review]) };
        },
        undefined,
        14,
      );
      yield* createProject();
      const { initialMessage: _draft, ...parent } = create("saved-author");
      const { threadId } = parent;
      yield* api.dispatch(parent);
      const source = send(threadId, "saved-author:source", "Review the patch");
      const principal = "routing-reviewer";
      yield* api
        .dispatch(source)
        .pipe(Effect.provideService(PolicyApproval.RequestPrincipal, principal));
      assert.lengthOf(inputs, 1);
      assert.notProperty(inputs[0], "source", "formats before 15 decode an exact input");

      const author = { createdBy: "user", creationSource: "web" };
      const field = "$.payload.routing.request.source";
      const [stored] = yield* sql<{ readonly author: string }>`
        SELECT json_extract(record_json, ${field}) AS author FROM plugin_thread_policy_approvals`;
      assert.deepEqual(JSON.parse(stored!.author), author);
      if (saved === "missing")
        yield* sql`UPDATE plugin_thread_policy_approvals
          SET record_json = json_remove(record_json, ${field})`;
      if (saved === "different")
        yield* sql`UPDATE plugin_thread_policy_approvals
          SET record_json = json_set(record_json, ${field + ".createdBy"}, 'agent')`;

      const commit = rs.spyOn(sink, "commitCommand");
      const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
      const { scope } = identity(threadId);
      const [proposal] = yield* api.listThreadPolicyApprovals({ scope }, scopes);
      const response = {
        scope,
        proposalId: proposal!.id,
        digest: proposal!.digest,
        decision: "approve" as const,
        commandId: CommandId.make("saved-author:approve"),
      };
      const answer = yield* api.respondThreadPolicyApproval(response, scopes, principal);
      const projection = yield* api.getThreadProjection(threadId);
      const plans = commit.mock.calls.flatMap(([input]) => input.domainPlan ?? []);
      if (saved === "different") {
        assert.strictEqual(answer.approval.status, "stale");
        assert.isEmpty(plans);
        assert.isEmpty(projection.runs);
        assert.isEmpty(projection.subagents);
      } else {
        assert.strictEqual(answer.approval.status, "approved");
        assert.lengthOf(projection.subagents, 1);
        assert.lengthOf(plans, 1);
        assert.deepEqual(
          JSON.parse(plans[0]!.write.fingerprint).source,
          saved === "same" ? author : undefined,
        );
      }
      assert.lengthOf(inputs, 1);
    }).pipe(Effect.provide(layerRuntime("saved-author-" + saved)), Effect.scoped),
);

it.effect("refuses a queued edit its policy would have refused and keeps the queued text", () =>
  Effect.gen(function* () {
    const api = yield* Orchestrator.OrchestratorV2;
    const domains = yield* DomainStore.DomainStore;
    const routed: string[] = [];
    yield* activate(({ command, snapshot }) => {
      routed.push(command.text);
      return command.text.includes("forbidden")
        ? { type: "refused", reason: "unsupported" }
        : { type: "augment", plan: plan(decodeState(snapshot.state).count + 1, []) };
    });
    yield* createProject();
    const parent = create("queued-edit");
    const { threadId } = parent;
    yield* api.dispatch(parent);
    const message = send(threadId, "queued-edit:queue", "A harmless queued turn");
    yield* api.dispatch(message);
    const queued = (yield* api.getThreadProjection(threadId)).runs.at(-1)!;
    assert.strictEqual(queued.userMessageId, message.messageId);
    assert.strictEqual(queued.status, "queued");
    const edit = (id: string, text: string) =>
      api.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make(`queued-edit:${id}`),
        threadId,
        runId: queued.id,
        text,
      });
    const state = Effect.gen(function* () {
      const { messages, runs } = yield* api.getThreadProjection(threadId);
      return {
        text: messages.find(({ id }) => id === message.messageId)?.text,
        status: runs.find(({ id }) => id === queued.id)?.status,
        domain: (yield* domains.inspect(identity(threadId)))?.state,
      };
    });

    const refusal = yield* edit("refused", "A forbidden replacement").pipe(Effect.flip);
    assert.ok(isRefusal(refusal));
    assert.strictEqual(refusal.reason, "refused");
    assert.deepEqual(yield* state, {
      text: "A harmless queued turn",
      status: "queued",
      domain: { count: 2 },
    });

    yield* edit("accepted", "A better harmless turn");
    assert.deepEqual(yield* state, {
      text: "A better harmless turn",
      status: "queued",
      domain: { count: 3 },
    });
    assert.deepEqual(routed.slice(1), [
      "A harmless queued turn",
      "A forbidden replacement",
      "A better harmless turn",
    ]);
  }).pipe(Effect.provide(layerRuntime("queued-edit")), Effect.scoped),
);

it.effect("stops a policy from cancelling its queued prompt once that prompt is edited", () =>
  Effect.gen(function* () {
    const api = yield* Orchestrator.OrchestratorV2;
    const domains = yield* DomainStore.DomainStore;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    // The policy remembers its work, so hiding the released run from it is not enough.
    let remembered: Extract<FeatureHostIntent, { type: "related-work.cancel" }> | undefined;
    yield* activate((input) =>
      input.command.text === "cancel" && remembered !== undefined
        ? {
            type: "augment",
            plan: plan(decodeState(input.snapshot.state).count + 1, [remembered]),
          }
        : route(input),
    );
    yield* createProject();
    const parent = create("edited-work");
    const { threadId } = parent;
    yield* api.dispatch(parent);
    const [task] = (yield* api.getThreadProjection(threadId)).subagents;
    const childThreadId = task!.childThreadId!;
    yield* api.dispatch(send(threadId, "edited-work:enqueue", "enqueue"));
    const owned = (yield* api.getThreadProjection(childThreadId)).runs.find(
      (run) => run.policyWork?.key === "follow-up",
    )!;
    assert.strictEqual(owned.status, "queued");
    remembered = {
      type: "related-work.cancel",
      target: {
        key: "review",
        taskId: task!.id,
        parentRunId: task!.runId!,
        childThreadId,
      },
      key: "follow-up",
      runId: owned.id,
    };

    const text = "The user replaced the policy's prompt";
    yield* api.dispatch({
      type: "queued-run.edit",
      commandId: CommandId.make("edited-work:edit"),
      threadId: childThreadId,
      runId: owned.id,
      text,
    });
    const edited = yield* api.getThreadProjection(childThreadId);
    assert.strictEqual(edited.messages.find(({ id }) => id === owned.userMessageId)?.text, text);

    const cancel = send(threadId, "edited-work:cancel", "cancel");
    const refusal = yield* api.dispatch(cancel).pipe(Effect.flip);
    assert.ok(isRefusal(refusal));
    assert.strictEqual(refusal.reason, "invalid-decision");
    assert.deepEqual(yield* api.getThreadProjection(childThreadId), edited);
    const kept = edited.runs.find(({ id }) => id === owned.id);
    assert.strictEqual(kept?.status, "queued");
    assert.isUndefined(kept?.policyWork);
    assert.isTrue(Option.isNone(yield* receipts.getByCommandId(cancel.commandId)));
    assert.deepEqual((yield* domains.inspect(identity(threadId)))?.state, { count: 2 });
  }).pipe(Effect.provide(layerRuntime("edited-work")), Effect.scoped),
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
