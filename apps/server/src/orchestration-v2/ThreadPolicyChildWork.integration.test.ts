import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type NodeId,
  ProviderDriverKind,
  ProviderTurnId,
  RunAttemptId,
  type OrchestrationV2Command,
  type RunId,
  type ThreadId,
  type ThreadPolicyWorkTarget,
} from "@t3tools/contracts";
import type { FeatureHostIntent } from "@t3tools/plugin-api/feature-domain";
import type { FeatureThreadRoutingInput } from "@t3tools/plugin-api/feature-thread-policy";
import type { ProviderAdapterSteerInput } from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as DomainStore from "../plugins/DomainStore.ts";
import * as ThreadPolicyContinuationStore from "../plugins/ThreadPolicyContinuationStore.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { makeControlledProvider } from "../../testkit/ControlledProvider.ts";
import {
  providerInstanceId,
  decodeState,
  layerRuntime,
  plan,
  route,
  routeInitial,
  activate,
  createProject,
  create,
  send,
  identity,
  seed,
  awaitProviderTurn,
  awaitRunStatus,
  seedActivePolicyExecution,
} from "../../testkit/ThreadPolicyChildWorkFixture.ts";

const steer = (
  threadId: ThreadId,
  id: string,
  text: string,
  targetRunId: RunId,
): Extract<OrchestrationV2Command, { type: "message.dispatch" }> => ({
  ...send(threadId, id, text),
  dispatchMode: { type: "steer_active", targetRunId },
});

const makeSteerableProvider = Effect.fn("ThreadPolicyChildWork.integration.makeSteerableProvider")(
  function* (beforeExact: Effect.Effect<void> = Effect.void) {
    const steerCalls = yield* Ref.make<ReadonlyArray<ProviderAdapterSteerInput>>([]);
    const provider = yield* makeControlledProvider(providerInstanceId, {
      beforeExact,
      onSteer: (input) => Ref.update(steerCalls, (calls) => [...calls, input]),
    });
    return { ...provider, steerCalls };
  },
);

const withControlledProvider = <E>(
  name: string,
  test: (
    provider: Effect.Success<ReturnType<typeof makeControlledProvider>>,
    workspaceRoot: string,
  ) => Effect.Effect<void, E, Layer.Success<ReturnType<typeof layerRuntime>> | Scope.Scope>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-child-policy-" });
    const provider = yield* makeControlledProvider(providerInstanceId);
    yield* test(provider, workspaceRoot).pipe(
      Effect.provide(layerRuntime(name, undefined, provider.layer)),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

const awaitTaskCompletion = Effect.fn("ThreadPolicyChildWork.integration.awaitTaskCompletion")(
  function* (parentId: ThreadId, taskId: NodeId) {
    const sink = yield* EventSink.EventSinkV2;
    const completion = yield* sink
      .stream({ threadId: parentId, afterSequence: 0, eventType: "subagent.updated" })
      .pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "subagent.updated" &&
            event.payload.id === taskId &&
            event.payload.status === "completed",
        ),
        Stream.runHead,
      );
    assert.isTrue(Option.isSome(completion));
  },
);

it.effect("preserves admitted message authorship at the source-aware routing boundary", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const observed: Array<FeatureThreadRoutingInput["source"]> = [];
    yield* activate(
      (input) => {
        observed.push(input.source);
        return { type: "augment", plan: plan(decodeState(input.snapshot.state).count + 1, []) };
      },
      undefined,
      15,
    );
    yield* createProject();
    const first = create("source-aware-routing");
    yield* orchestrator.dispatch(first);
    const sources = [
      { createdBy: "user", creationSource: "mobile" },
      { createdBy: "agent", creationSource: "mcp" },
      { createdBy: "system", creationSource: "server" },
    ] as const;
    for (const [index, source] of sources.entries())
      yield* orchestrator.dispatch({
        ...send(
          first.threadId,
          `source-aware-routing:${index}`,
          "Identical text has a different author.",
        ),
        ...source,
      });
    assert.deepEqual(observed, [{ createdBy: "user", creationSource: "web" }, ...sources]);
    const projection = yield* orchestrator.getThreadProjection(first.threadId);
    assert.deepEqual(
      projection.messages.map(({ createdBy, creationSource }) => ({ createdBy, creationSource })),
      observed,
    );
  }).pipe(Effect.provide(layerRuntime("source-aware-routing")), Effect.scoped),
);

it.effect(
  "commits original execution ownership atomically and keeps its key reserved after downgrade",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const domains = yield* DomainStore.DomainStore;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      let decisions = 0;
      const scope = yield* activate(
        (input) => {
          decisions++;
          return routeInitial(input);
        },
        undefined,
        12,
      );
      yield* createProject();
      const command = create("child-work-initial");
      yield* sql`CREATE TRIGGER refuse_initial_work_receipt BEFORE INSERT
        ON orchestration_command_receipts WHEN NEW.command_id = 'child-work-initial:create'
        BEGIN SELECT RAISE(ABORT, 'fixture initial receipt failure'); END`;
      assert.isTrue(Result.isFailure(yield* orchestrator.dispatch(command).pipe(Effect.result)));
      assert.isNull(yield* projections.findThread(command.threadId));
      assert.isEmpty(yield* projections.listActiveShellIndex());
      assert.isEmpty(yield* outbox.listByCommandId(command.commandId));
      assert.isNull(yield* domains.inspect(identity(command.threadId)));
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
      yield* sql`DROP TRIGGER refuse_initial_work_receipt`;

      const accepted = yield* orchestrator.dispatch(command);
      const parent = yield* orchestrator.getThreadProjection(command.threadId);
      assert.strictEqual(parent.subagents.length, 1);
      const task = parent.subagents[0]!;
      if (task.childThreadId === null) return yield* Effect.die("The owned child is missing.");
      if (task.runId === null) return yield* Effect.die("The owned child requires a parent run.");
      if (task.policyOwnership === undefined)
        return yield* Effect.die("The child requires persisted policy ownership.");
      const childId = task.childThreadId;
      const child = yield* orchestrator.getThreadProjection(childId);
      assert.strictEqual(child.runs.length, 1);
      const original = child.runs[0]!;
      assert.strictEqual(original.status, "starting");
      assert.strictEqual(original.delegatedTaskId, task.id);
      assert.deepEqual(original.policyWork, {
        parentThreadId: command.threadId,
        parentRunId: task.runId,
        taskId: task.id,
        owner: task.policyOwnership,
        key: "initial",
        commandId: command.commandId,
        queuedOrdinal: 1,
        origin: "create",
      });
      const state = yield* domains.inspect(identity(command.threadId));
      assert.deepEqual(state?.state, { count: 1 });
      const observations = yield* domains.readCommitted(identity(command.threadId));
      assert.strictEqual(observations.length, 1);
      assert.strictEqual(observations[0]?.commandId, command.commandId);
      assert.strictEqual(observations[0]?.coreSequence, accepted.sequence);
      const effects = yield* outbox.listByCommandId(command.commandId);
      const replay = yield* orchestrator.dispatch(command);
      assert.isTrue(replay.replayed);
      assert.strictEqual(replay.sequence, accepted.sequence);
      assert.strictEqual(decisions, 2);
      assert.deepEqual(yield* orchestrator.getThreadProjection(command.threadId), parent);
      assert.deepEqual(yield* orchestrator.getThreadProjection(childId), child);
      assert.deepEqual(yield* domains.inspect(identity(command.threadId)), state);
      assert.deepEqual(yield* outbox.listByCommandId(command.commandId), effects);

      for (const format of [12, 11] as const) {
        if (format === 11) {
          yield* Scope.close(scope, Exit.void);
          yield* activate(
            (input) => {
              assert.isFalse(
                input.relatedWork?.some((work) =>
                  work.executions.some((execution) => execution.key === "initial"),
                ) ?? false,
              );
              return route(input);
            },
            undefined,
            11,
          );
        }
        const collision = send(
          command.threadId,
          `child-work:initial-collision:${format}`,
          "enqueue-initial",
        );
        const refusal = yield* orchestrator.dispatch(collision).pipe(Effect.flip);
        assert.strictEqual(refusal._tag, "ThreadPolicyRefusal");
        if (refusal._tag === "ThreadPolicyRefusal")
          assert.strictEqual(refusal.reason, "invalid-decision");
        assert.deepEqual(yield* orchestrator.getThreadProjection(command.threadId), parent);
        assert.deepEqual(yield* orchestrator.getThreadProjection(childId), child);
        assert.deepEqual(yield* domains.inspect(identity(command.threadId)), state);
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(collision.commandId)));
        assert.isEmpty(yield* outbox.listByCommandId(collision.commandId));
      }
      yield* orchestrator.dispatch(send(command.threadId, "child-work:fresh-key", "enqueue"));
      const afterDowngrade = yield* orchestrator.getThreadProjection(childId);
      assert.deepEqual(
        afterDowngrade.runs.map((run) => run.policyWork?.key),
        ["initial", "follow-up"],
      );
      assert.deepEqual((yield* domains.inspect(identity(command.threadId)))?.state, { count: 2 });
    }).pipe(Effect.provide(layerRuntime("child-work-initial")), Effect.scoped),
);

it.effect(
  "atomically enqueues exact owned work and cancels only that queued execution on replay",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const domains = yield* DomainStore.DomainStore;
      let decisions = 0;
      yield* activate((input) => {
        decisions++;
        return route(input);
      });
      const { parentId, childId, task } = yield* seed("child-work-exact");
      const user = send(childId, "child-work:user", "Keep the user's queued request");
      yield* orchestrator.dispatch(user);
      const enqueue = send(parentId, "child-work:enqueue", "enqueue");
      const committed = yield* orchestrator.dispatch(enqueue);
      const child = yield* orchestrator.getThreadProjection(childId);
      const policyRun = child.runs.find((run) => run.policyWork?.key === "follow-up")!;
      const userRun = child.runs.find((run) => run.userMessageId === user.messageId)!;
      assert.strictEqual(child.runs.length, 3);
      assert.strictEqual(policyRun.status, "queued");
      assert.strictEqual(policyRun.delegatedTaskId, task.id);
      assert.deepEqual(policyRun.policyWork, {
        parentThreadId: parentId,
        parentRunId: task.runId,
        taskId: task.id,
        owner: task.policyOwnership,
        key: "follow-up",
        commandId: enqueue.commandId,
        queuedOrdinal: policyRun.ordinal,
      });
      assert.strictEqual(userRun.policyWork, undefined);
      const observations = yield* domains.readCommitted(identity(parentId));
      assert.strictEqual(observations.at(-1)?.coreSequence, committed.sequence);
      assert.strictEqual(observations.at(-1)?.commandId, enqueue.commandId);
      const replay = yield* orchestrator.dispatch(enqueue);
      assert.isTrue(replay.replayed);
      assert.strictEqual(replay.sequence, committed.sequence);
      assert.strictEqual(decisions, 2);
      const cancel = send(parentId, "child-work:cancel", "cancel");
      const cancelled = yield* orchestrator.dispatch(cancel);
      const afterCancel = yield* orchestrator.getThreadProjection(childId);
      assert.strictEqual(
        afterCancel.runs.find((run) => run.id === policyRun.id)?.status,
        "cancelled",
      );
      assert.deepEqual(
        afterCancel.runs.find((run) => run.id === userRun.id),
        userRun,
      );
      assert.deepEqual(afterCancel.runs[0], child.runs[0]);
      assert.deepEqual((yield* domains.inspect(identity(parentId)))?.state, { count: 3 });
      assert.strictEqual((yield* orchestrator.dispatch(cancel)).sequence, cancelled.sequence);
      yield* orchestrator.dispatch(enqueue);
      assert.deepEqual(yield* orchestrator.getThreadProjection(childId), afterCancel);
      assert.strictEqual(decisions, 3);
    }).pipe(Effect.provide(layerRuntime("child-work-exact")), Effect.scoped),
);

it.effect("a user edit releases a queued policy prompt so a later policy cancel is refused", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const domains = yield* DomainStore.DomainStore;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const seen: Array<number> = [];
    yield* activate((input) => {
      const work = input.relatedWork?.find((entry) => entry.target.key === "review");
      seen.push(work?.executions.length ?? 0);
      return route(input);
    });
    const { parentId, childId } = yield* seed("child-work-edited");
    yield* orchestrator.dispatch(send(parentId, "child-work:edited-enqueue", "enqueue"));
    const before = yield* orchestrator.getThreadProjection(childId);
    const policyRun = before.runs.find((run) => run.policyWork?.key === "follow-up")!;
    assert.strictEqual(policyRun.status, "queued");
    const editedText = "The user replaced the policy's prompt";
    yield* orchestrator.dispatch({
      type: "queued-run.edit",
      commandId: CommandId.make("child-work:edit"),
      threadId: childId,
      runId: policyRun.id,
      text: editedText,
    });
    const edited = yield* orchestrator.getThreadProjection(childId);
    const editedRun = edited.runs.find((run) => run.id === policyRun.id)!;
    assert.strictEqual(editedRun.userMessageId, policyRun.userMessageId);
    assert.strictEqual(editedRun.status, "queued");
    assert.strictEqual(editedRun.policyWork, undefined);
    assert.strictEqual(
      edited.messages.find((message) => message.id === policyRun.userMessageId)?.text,
      editedText,
    );
    const cancel = send(parentId, "child-work:edited-cancel", "cancel");
    const error = yield* orchestrator.dispatch(cancel).pipe(Effect.flip);
    assert.deepEqual(seen, [0, 0, 0]);
    assert.strictEqual(error._tag, "ThreadPolicyRefusal");
    if (error._tag === "ThreadPolicyRefusal") assert.strictEqual(error.reason, "refused");
    assert.deepEqual(yield* orchestrator.getThreadProjection(childId), edited);
    assert.isTrue(Option.isNone(yield* receipts.getByCommandId(cancel.commandId)));
    assert.deepEqual((yield* domains.inspect(identity(parentId)))?.state, { count: 2 });
  }).pipe(Effect.provide(layerRuntime("child-work-edited")), Effect.scoped),
);

it.effect(
  "rolls child, parent, and domain changes back when the source receipt cannot commit",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const domains = yield* DomainStore.DomainStore;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      yield* activate();
      const { parentId, childId } = yield* seed("child-work-rollback");
      const beforeParent = yield* orchestrator.getThreadProjection(parentId);
      const beforeChild = yield* orchestrator.getThreadProjection(childId);
      const beforeDomain = yield* domains.inspect(identity(parentId));
      const enqueue = send(parentId, "child-work:receipt-fails", "enqueue");
      yield* sql`CREATE TRIGGER refuse_child_work_receipt BEFORE INSERT
      ON orchestration_command_receipts WHEN NEW.command_id = 'child-work:receipt-fails'
      BEGIN SELECT RAISE(ABORT, 'fixture receipt failure'); END`;
      assert.isTrue(Result.isFailure(yield* orchestrator.dispatch(enqueue).pipe(Effect.result)));
      assert.deepEqual(yield* orchestrator.getThreadProjection(parentId), beforeParent);
      assert.deepEqual(yield* orchestrator.getThreadProjection(childId), beforeChild);
      assert.deepEqual(yield* domains.inspect(identity(parentId)), beforeDomain);
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(enqueue.commandId)));
      assert.isEmpty(yield* outbox.listByCommandId(enqueue.commandId));
      yield* sql`DROP TRIGGER refuse_child_work_receipt`;
      yield* orchestrator.dispatch(enqueue);
      const after = yield* orchestrator.getThreadProjection(childId);
      assert.strictEqual(after.runs.filter((run) => run.policyWork !== undefined).length, 1);
      assert.deepEqual((yield* domains.inspect(identity(parentId)))?.state, { count: 2 });
    }).pipe(Effect.provide(layerRuntime("child-work-rollback")), Effect.scoped),
);

it.effect("refuses cancellation after the exact policy execution has started or settled", () =>
  withControlledProvider("child-work-started", (provider, workspaceRoot) =>
    Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const domains = yield* DomainStore.DomainStore;
      const sink = yield* EventSink.EventSinkV2;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      let cancellation: Extract<FeatureHostIntent, { type: "related-work.cancel" }> | undefined;
      yield* activate((input) => {
        if (input.command.text === "cancel") {
          const work = input.relatedWork?.find((entry) => entry.target.key === "review");
          const execution = work?.executions.find((entry) => entry.key === "follow-up");
          if (work !== undefined && execution !== undefined)
            cancellation = {
              type: "related-work.cancel",
              target: work.target,
              key: execution.key,
              runId: execution.runId,
            };
          if (cancellation !== undefined)
            return {
              type: "augment",
              plan: plan(decodeState(input.snapshot.state).count + 1, [cancellation]),
            };
        }
        return route(input);
      });
      const { parentId, childId, task } = yield* seed("child-work-started", workspaceRoot);
      yield* orchestrator.dispatch(send(parentId, "child-work:started-enqueue", "enqueue"));
      const original = yield* orchestrator.getThreadProjection(childId);
      const policyRun = original.runs.find((run) => run.policyWork !== undefined)!;
      const afterSequence = yield* sink.latestSequence({ threadId: childId });
      const initial = original.runs[0]!;
      yield* worker.drain();
      yield* awaitProviderTurn(childId, initial.id);
      yield* provider.finish(initial.id, "completed");
      yield* awaitRunStatus(childId, initial.id, "completed", afterSequence);
      yield* worker.drain();
      yield* awaitRunStatus(childId, policyRun.id, "starting", afterSequence);
      yield* worker.drain();
      yield* awaitProviderTurn(childId, policyRun.id);
      for (const status of ["running", "completed"] as const) {
        if (status === "completed") {
          yield* provider.finish(policyRun.id, "completed");
          yield* awaitRunStatus(childId, policyRun.id, "completed", afterSequence);
          yield* worker.drain();
          yield* awaitTaskCompletion(parentId, task.id);
        }
        const before = yield* orchestrator.getThreadProjection(childId);
        const command = send(parentId, `child-work:cancel-${status}`, "cancel");
        const error = yield* orchestrator.dispatch(command).pipe(Effect.flip);
        assert.strictEqual(error._tag, "ThreadPolicyRefusal");
        if (error._tag === "ThreadPolicyRefusal")
          assert.strictEqual(error.reason, status === "running" ? "busy" : "invalid-decision");
        assert.deepEqual(yield* orchestrator.getThreadProjection(childId), before);
        assert.deepEqual((yield* domains.inspect(identity(parentId)))?.state, { count: 2 });
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
      }
    }),
  ),
);

it.effect("ordinary child follow-ups do not inherit ownership or revive an old task handle", () =>
  withControlledProvider("child-work-user-episode", (provider, workspaceRoot) =>
    Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const domains = yield* DomainStore.DomainStore;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      let retained: ThreadPolicyWorkTarget | undefined;
      yield* activate((input) => route(input, retained));
      const { parentId, childId, task } = yield* seed("child-work-user-episode", workspaceRoot);
      retained = {
        parentRunId: task.runId,
        taskId: task.id,
        childThreadId: childId,
        key: "review",
      };
      const child = yield* orchestrator.getThreadProjection(childId);
      const initial = child.runs[0]!;
      yield* worker.drain();
      yield* awaitProviderTurn(childId, initial.id);
      yield* provider.finish(initial.id, "completed");
      yield* awaitRunStatus(childId, initial.id, "completed", 0);
      yield* worker.drain();
      yield* awaitTaskCompletion(parentId, task.id);
      const user = send(childId, "child-work:new-user-episode", "A separate user request");
      yield* orchestrator.dispatch(user);
      const afterUser = yield* orchestrator.getThreadProjection(childId);
      const userRun = afterUser.runs.find((run) => run.userMessageId === user.messageId)!;
      const parent = yield* orchestrator.getThreadProjection(parentId);
      const followup = parent.subagents.find((row) => row.id === userRun.delegatedTaskId)!;
      assert.notStrictEqual(followup.id, task.id);
      assert.strictEqual(followup.policyOwnership, undefined);
      assert.strictEqual(userRun.policyWork, undefined);
      const command = send(parentId, "child-work:stale-target", "enqueue");
      const error = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      assert.strictEqual(error._tag, "ThreadPolicyRefusal");
      if (error._tag === "ThreadPolicyRefusal")
        assert.strictEqual(error.reason, "invalid-decision");
      assert.deepEqual(yield* orchestrator.getThreadProjection(childId), afterUser);
      assert.deepEqual(yield* orchestrator.getThreadProjection(parentId), parent);
      assert.deepEqual((yield* domains.inspect(identity(parentId)))?.state, { count: 1 });
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
    }),
  ),
);

it.effect("reserves a wake when policy-owned work finishes before its parent turn", () =>
  withControlledProvider("child-work-early-result", (provider, workspaceRoot) =>
    Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* activate(routeInitial, undefined, 12);
      const { parentId, childId, task } = yield* seed("child-work-early-result", workspaceRoot);
      const parentRun = (yield* orchestrator.getThreadProjection(parentId)).runs[0]!;
      const childRun = (yield* orchestrator.getThreadProjection(childId)).runs[0]!;
      yield* worker.drain();
      yield* awaitProviderTurn(parentId, parentRun.id);
      yield* awaitProviderTurn(childId, childRun.id);
      yield* provider.finish(childRun.id, "completed");
      yield* awaitTaskCompletion(parentId, task.id);

      const parent = yield* orchestrator.getThreadProjection(parentId);
      const source = parent.runs.find((run) => run.id === parentRun.id);
      assert.strictEqual(source?.status, "running", "The child settles before the parent.");
      assert.deepEqual(
        source?.delegatedCompletion?.delivery?.taskIds,
        [task.id],
        "The early child result must reserve one wake for the original parent run.",
      );
    }),
  ),
);

it.effect("a child revision change after preparation rolls the entire stale decision back", () =>
  Effect.gen(function* () {
    const prepared = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    let pause = false;
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const domains = yield* DomainStore.DomainStore;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      yield* activate();
      const { parentId, childId } = yield* seed("child-work-race");
      const beforeParent = yield* orchestrator.getThreadProjection(parentId);
      const command = send(parentId, "child-work:racing-enqueue", "enqueue");
      pause = true;
      const deciding = yield* orchestrator.dispatch(command).pipe(Effect.result, Effect.forkScoped);
      yield* Deferred.await(prepared);
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("child-work:concurrent-child-change"),
        threadId: childId,
        title: "Changed during the policy decision",
      });
      const changed = yield* orchestrator.getThreadProjection(childId);
      yield* Deferred.succeed(resume, undefined);
      const result = yield* Fiber.join(deciding);
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.strictEqual(result.failure._tag, "ThreadPolicyRefusal");
        if (result.failure._tag === "ThreadPolicyRefusal")
          assert.strictEqual(result.failure.reason, "stale-decision");
      }
      assert.deepEqual(yield* orchestrator.getThreadProjection(parentId), beforeParent);
      assert.deepEqual(yield* orchestrator.getThreadProjection(childId), changed);
      assert.deepEqual((yield* domains.inspect(identity(parentId)))?.state, { count: 1 });
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
    }).pipe(
      Effect.provide(
        layerRuntime("child-work-race", () =>
          pause
            ? Deferred.succeed(prepared, undefined).pipe(Effect.andThen(Deferred.await(resume)))
            : Effect.void,
        ),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect(
  "a committed parent Stop blocks queued policy work before its child stop effect drains",
  () =>
    withControlledProvider("child-work-stop", (provider, workspaceRoot) =>
      Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* activate();
        const { parentId, childId } = yield* seed("child-work-stop", workspaceRoot);
        yield* orchestrator.dispatch(send(parentId, "child-work:stop-enqueue", "enqueue"));
        const user = send(childId, "child-work:stop-user", "Keep this queued user message");
        yield* orchestrator.dispatch(user);
        const child = yield* orchestrator.getThreadProjection(childId);
        const policyRun = child.runs.find((run) => run.policyWork !== undefined)!;
        const userRun = child.runs.find((run) => run.userMessageId === user.messageId)!;
        const initial = child.runs[0]!;
        yield* worker.drain();
        yield* awaitProviderTurn(childId, initial.id);
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("child-work:parent-stop"),
          threadId: parentId,
        });
        yield* provider.finish(initial.id, "failed");
        yield* awaitRunStatus(childId, initial.id, "failed", 0);
        yield* awaitRunStatus(childId, policyRun.id, "cancelled", 0);
        yield* awaitRunStatus(childId, userRun.id, "starting", 0);
        const after = yield* orchestrator.getThreadProjection(childId);
        assert.deepEqual(
          after.runs.map(({ id, status }) => ({ id, status })),
          [
            { id: initial.id, status: "failed" },
            { id: policyRun.id, status: "cancelled" },
            { id: userRun.id, status: "starting" },
          ],
        );
        const retainedUserRun = after.runs.find((run) => run.id === userRun.id);
        assert.strictEqual(retainedUserRun?.userMessageId, user.messageId);
        assert.strictEqual(retainedUserRun?.status, "starting");
        assert.notStrictEqual(retainedUserRun?.queueHeld, true);
        assert.strictEqual(
          after.messages.find((message) => message.id === user.messageId)?.text,
          user.text,
        );
      }),
    ),
);

it.effect(
  "a terminal parent can atomically enqueue its still-open child from a complete continuation",
  () =>
    withControlledProvider("child-work-continuation", (provider, workspaceRoot) =>
      Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const domains = yield* DomainStore.DomainStore;
        const continuations = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
        let decisions = 0;
        yield* activate(route, (input) => {
          decisions++;
          const work = input.relatedWork?.[0];
          if (work === undefined) return { type: "refused", reason: "invalid-request" };
          return {
            type: "complete",
            plan: plan(decodeState(input.snapshot.state).count + 1, [
              {
                type: "related-work.enqueue",
                target: work.target,
                key: "continuation-follow-up",
                text: "Finish the review after the parent's provider turn ended",
              },
            ]),
          };
        });
        const { parentId, childId, task } = yield* seed("child-work-continuation", workspaceRoot);
        yield* worker.drain();
        yield* awaitProviderTurn(parentId, task.runId);
        yield* provider.finish(task.runId, "completed");
        yield* awaitRunStatus(parentId, task.runId, "completed", 0);
        yield* worker.drain();
        const record = yield* continuations.findByRun(parentId, task.runId);
        assert.isNotNull(record);
        const claim = yield* continuations.claim({
          observationId: record!.observation.observationId,
          workerId: "child-work-fixture",
        });
        assert.isNotNull(claim);
        yield* orchestrator.processThreadContinuation(claim!);
        const child = yield* orchestrator.getThreadProjection(childId);
        const execution = child.runs.find(
          (run) => run.policyWork?.key === "continuation-follow-up",
        )!;
        assert.strictEqual(execution.status, "queued");
        assert.strictEqual(execution.delegatedTaskId, task.id);
        assert.strictEqual(execution.policyWork?.commandId, claim!.commandId);
        assert.strictEqual((yield* orchestrator.getThreadProjection(parentId)).runs.length, 1);
        assert.deepEqual((yield* domains.inspect(identity(parentId)))?.state, { count: 2 });
        assert.strictEqual(
          (yield* continuations.get(claim!.observation.observationId))?.receipt?.outcome,
          "complete",
        );
        const replay = yield* orchestrator.processThreadContinuation(claim!).pipe(Effect.flip);
        assert.strictEqual(replay._tag, "ThreadPolicyRefusal");
        if (replay._tag === "ThreadPolicyRefusal") {
          assert.strictEqual(replay.reason, "stale-decision");
        }
        assert.deepEqual(yield* orchestrator.getThreadProjection(childId), child);
        assert.strictEqual(decisions, 1);
      }),
    ),
);
it.effect.each(["follow-up", "initial", "initial-unloaded"] as const)(
  "interrupts the exact %s policy attempt after atomic commit and preserves user work",
  (execution) =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider(providerInstanceId);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const domains = yield* DomainStore.DomainStore;
        const sink = yield* EventSink.EventSinkV2;
        const initial = execution !== "follow-up";
        const count = initial ? 2 : 3;
        const active = yield* seedActivePolicyExecution(
          "child-work-interrupt",
          provider,
          undefined,
          initial ? "initial" : "follow-up",
        );
        const user = send(
          active.childId,
          "child-work:interrupt-user",
          "Keep the next user request",
        );
        yield* orchestrator.dispatch(user);
        const before = yield* orchestrator.getThreadProjection(active.childId);
        const userRun = before.runs.find((run) => run.userMessageId === user.messageId)!;
        const command = send(
          active.parentId,
          "child-work:interrupt",
          initial ? "interrupt-initial" : "interrupt",
        );
        const committed = yield* orchestrator.dispatch(command);
        const accepted = yield* orchestrator.getThreadProjection(active.childId);
        assert.strictEqual(
          accepted.runs.find((run) => run.id === active.run.id)?.status,
          "running",
        );
        assert.deepEqual(
          accepted.runs.find((run) => run.id === userRun.id),
          userRun,
        );
        assert.isFalse(accepted.turnItems.some((item) => item.type === "run_interrupt_request"));
        const notices = accepted.turnItems.flatMap((item) =>
          item.type === "system_notice" && item.policyInterrupt !== undefined
            ? [item.policyInterrupt]
            : [],
        );
        assert.lengthOf(notices, 1);
        assert.strictEqual(notices[0]?.attemptId, active.attempt.id);
        assert.isEmpty(yield* Ref.get(provider.exactCalls));
        assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count });
        const observations = yield* domains.readCommitted(identity(active.parentId));
        assert.strictEqual(observations.at(-1)?.coreSequence, committed.sequence);
        const replay = yield* orchestrator.dispatch(command);
        assert.isTrue(replay.replayed);
        assert.strictEqual(replay.sequence, committed.sequence);
        if (execution === "initial-unloaded") {
          yield* Scope.close(active.scope, Exit.void);
          assert.deepEqual(
            (yield* orchestrator.getThreadPolicy({ threadId: active.parentId })).availability,
            { available: false, reason: "unavailable" },
          );
        }
        const afterSequence = yield* sink.latestSequence({ threadId: active.childId });
        yield* worker.drain();
        yield* awaitRunStatus(active.childId, active.run.id, "interrupted", afterSequence);
        const calls = yield* Ref.get(provider.exactCalls);
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0]?.runId, active.run.id);
        assert.strictEqual(calls[0]?.attemptId, active.attempt.id);
        assert.strictEqual(calls[0]?.providerTurnId, active.providerTurn.id);
        assert.strictEqual(calls[0]?.nativeTurnId, active.providerTurn.nativeTurnRef?.nativeId);
        assert.isEmpty(yield* Ref.get(provider.genericCalls));
        yield* orchestrator.dispatch(command);
        yield* worker.drain();
        assert.strictEqual((yield* Ref.get(provider.exactCalls)).length, 1);
        const after = yield* orchestrator.getThreadProjection(active.childId);
        assert.lengthOf(
          after.turnItems.filter(
            (item) => item.type === "system_notice" && item.policyInterrupt !== undefined,
          ),
          1,
        );
        assert.strictEqual(
          after.attempts.find((attempt) => attempt.id === active.attempt.id)?.status,
          "interrupted",
        );
        const retained = after.runs.find((run) => run.id === userRun.id);
        assert.strictEqual(retained?.userMessageId, user.messageId);
        assert.include(["queued", "starting", "running"], retained?.status);
        assert.notStrictEqual(retained?.queueHeld, true);
        assert.strictEqual(
          after.messages.find((message) => message.id === user.messageId)?.text,
          user.text,
        );
        assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count });
      }).pipe(Effect.provide(layerRuntime("child-work-interrupt", undefined, provider.layer)));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a user steer into a policy attempt makes a later exact interrupt refused", () =>
  Effect.gen(function* () {
    const provider = yield* makeSteerableProvider();
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const domains = yield* DomainStore.DomainStore;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const active = yield* seedActivePolicyExecution("child-work-steered", provider);
      const userSteer = steer(
        active.childId,
        "child-work:steer",
        "Actually, keep going and add tests",
        active.run.id,
      );
      yield* orchestrator.dispatch(userSteer);
      yield* worker.drain();
      const steered = yield* orchestrator.getThreadProjection(active.childId);
      const steeredRun = steered.runs.find((run) => run.id === active.run.id)!;
      assert.strictEqual(steeredRun.status, "running");
      assert.strictEqual(steeredRun.activeAttemptId, active.attempt.id);
      assert.strictEqual(steeredRun.userMessageId, active.run.userMessageId);
      assert.strictEqual(steeredRun.policyWork, undefined);
      const steers = yield* Ref.get(provider.steerCalls);
      assert.lengthOf(steers, 1);
      assert.deepInclude(steers[0], {
        runId: active.run.id,
        providerTurnId: active.providerTurn.id,
      });
      assert.strictEqual(steers[0]?.message.text, userSteer.text);
      const command = send(active.parentId, "child-work:steered-interrupt", "interrupt");
      const error = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      assert.strictEqual(error._tag, "ThreadPolicyRefusal");
      if (error._tag === "ThreadPolicyRefusal") assert.strictEqual(error.reason, "refused");
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
      assert.deepEqual(yield* orchestrator.getThreadProjection(active.childId), steered);
      assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count: 2 });
      yield* worker.drain();
      assert.isEmpty(yield* Ref.get(provider.exactCalls));
      assert.isEmpty(yield* Ref.get(provider.genericCalls));
      assert.strictEqual(
        (yield* orchestrator.getThreadProjection(active.childId)).runs.find(
          (run) => run.id === active.run.id,
        )?.status,
        "running",
      );
    }).pipe(Effect.provide(layerRuntime("child-work-steered", undefined, provider.layer)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a user steer releases the initial execution but keeps its key reserved", () =>
  Effect.gen(function* () {
    const provider = yield* makeSteerableProvider();
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const active = yield* seedActivePolicyExecution(
        "child-work-initial-steered",
        provider,
        undefined,
        "initial",
      );
      yield* orchestrator.dispatch(
        steer(
          active.childId,
          "child-work:initial-steer",
          "Keep going and add tests",
          active.run.id,
        ),
      );
      yield* worker.drain();
      const steered = yield* orchestrator.getThreadProjection(active.childId);
      const steeredRun = steered.runs.find((run) => run.id === active.run.id);
      assert.strictEqual(steeredRun?.status, "running");
      assert.strictEqual(steeredRun?.policyWork, undefined);

      const collision = send(active.parentId, "child-work:steered-collision", "enqueue-initial");
      const result = yield* orchestrator.dispatch(collision).pipe(Effect.result);
      assert.isTrue(Result.isFailure(result), "The policy reused the released initial key.");
      if (Result.isFailure(result)) {
        assert.strictEqual(result.failure._tag, "ThreadPolicyRefusal");
        if (result.failure._tag === "ThreadPolicyRefusal")
          assert.strictEqual(result.failure.reason, "invalid-decision");
      }
      assert.deepEqual(yield* orchestrator.getThreadProjection(active.childId), steered);
    }).pipe(Effect.provide(layerRuntime("child-work-initial-steered", undefined, provider.layer)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a user steer after an exact interrupt is queued leaves the turn running", () =>
  Effect.gen(function* () {
    const provider = yield* makeSteerableProvider();
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const active = yield* seedActivePolicyExecution("child-work-steered-late", provider);
      const command = send(active.parentId, "child-work:late-interrupt", "interrupt");
      yield* orchestrator.dispatch(command);
      assert.isEmpty(yield* Ref.get(provider.exactCalls));
      const userSteer = steer(
        active.childId,
        "child-work:late-steer",
        "Wait, add tests first",
        active.run.id,
      );
      yield* orchestrator.dispatch(userSteer);
      const steered = yield* orchestrator.getThreadProjection(active.childId);
      assert.strictEqual(
        steered.runs.find((run) => run.id === active.run.id)?.policyWork,
        undefined,
      );
      yield* worker.drain();
      const steers = yield* Ref.get(provider.steerCalls);
      assert.lengthOf(steers, 1);
      assert.deepInclude(steers[0], {
        runId: active.run.id,
        providerTurnId: active.providerTurn.id,
      });
      assert.strictEqual(steers[0]?.message.text, userSteer.text);
      assert.isEmpty(yield* Ref.get(provider.exactCalls));
      assert.isEmpty(yield* Ref.get(provider.genericCalls));
      const after = yield* orchestrator.getThreadProjection(active.childId);
      const run = after.runs.find((candidate) => candidate.id === active.run.id)!;
      assert.strictEqual(run.status, "running");
      assert.strictEqual(
        after.attempts.find((attempt) => attempt.id === active.attempt.id)?.status,
        "running",
      );
      assert.strictEqual(
        after.messages.find((message) => message.id === userSteer.messageId)?.text,
        userSteer.text,
      );
    }).pipe(Effect.provide(layerRuntime("child-work-steered-late", undefined, provider.layer)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a queued user message beside a policy attempt leaves its interrupt authority intact",
  () =>
    Effect.gen(function* () {
      const steerCalls = yield* Ref.make(0);
      const provider = yield* makeControlledProvider(providerInstanceId, {
        onSteer: () => Ref.update(steerCalls, (count) => count + 1),
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const active = yield* seedActivePolicyExecution("child-work-beside", provider);
        const user = send(active.childId, "child-work:beside-user", "A later user request");
        yield* orchestrator.dispatch(user);
        yield* worker.drain();
        const beside = yield* orchestrator.getThreadProjection(active.childId);
        const besideRun = beside.runs.find((run) => run.id === active.run.id)!;
        assert.strictEqual(besideRun.status, "running");
        assert.deepEqual(besideRun.policyWork, active.run.policyWork);
        assert.strictEqual(
          beside.runs.find((run) => run.userMessageId === user.messageId)?.status,
          "queued",
        );
        assert.strictEqual(yield* Ref.get(steerCalls), 0);
        const command = send(active.parentId, "child-work:beside-interrupt", "interrupt");
        yield* orchestrator.dispatch(command);
        yield* worker.drain();
        yield* awaitRunStatus(active.childId, active.run.id, "interrupted", 0);
        assert.strictEqual((yield* Ref.get(provider.exactCalls)).length, 1);
        assert.strictEqual(
          (yield* orchestrator.getThreadProjection(active.childId)).runs.find(
            (run) => run.id === active.run.id,
          )?.status,
          "interrupted",
        );
      }).pipe(Effect.provide(layerRuntime("child-work-beside", undefined, provider.layer)));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "rolls the exact interruption marker, effect, and domain state back with a failed receipt",
  () =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider(providerInstanceId);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const domains = yield* DomainStore.DomainStore;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const active = yield* seedActivePolicyExecution("child-work-interrupt-rollback", provider);
        const parent = yield* orchestrator.getThreadProjection(active.parentId);
        const child = yield* orchestrator.getThreadProjection(active.childId);
        const state = yield* domains.inspect(identity(active.parentId));
        const command = send(active.parentId, "child-work:interrupt-receipt-fails", "interrupt");
        yield* sql`CREATE TRIGGER refuse_child_interrupt_receipt BEFORE INSERT
        ON orchestration_command_receipts WHEN NEW.command_id = 'child-work:interrupt-receipt-fails'
        BEGIN SELECT RAISE(ABORT, 'fixture interrupt receipt failure'); END`;
        assert.isTrue(Result.isFailure(yield* orchestrator.dispatch(command).pipe(Effect.result)));
        assert.deepEqual(yield* orchestrator.getThreadProjection(active.parentId), parent);
        assert.deepEqual(yield* orchestrator.getThreadProjection(active.childId), child);
        assert.deepEqual(yield* domains.inspect(identity(active.parentId)), state);
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
        yield* worker.drain();
        assert.isEmpty(yield* Ref.get(provider.exactCalls));
        yield* sql`DROP TRIGGER refuse_child_interrupt_receipt`;
        yield* orchestrator.dispatch(command);
        yield* worker.drain();
        yield* awaitRunStatus(active.childId, active.run.id, "interrupted", 0);
        assert.lengthOf(yield* Ref.get(provider.exactCalls), 1);
        assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count: 3 });
      }).pipe(
        Effect.provide(layerRuntime("child-work-interrupt-rollback", undefined, provider.layer)),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a replaced attempt cannot be interrupted after the old request reaches the adapter",
  () =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const provider = yield* makeControlledProvider(providerInstanceId, {
        beforeExact: Deferred.succeed(reached, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
        ),
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const active = yield* seedActivePolicyExecution("child-work-interrupt-replaced", provider);
        const user = send(active.childId, "child-work:replaced-user", "Retain this user message");
        yield* orchestrator.dispatch(user);
        const command = send(active.parentId, "child-work:interrupt-replaced", "interrupt");
        yield* orchestrator.dispatch(command);
        const executing = yield* worker.drain().pipe(Effect.forkScoped);
        yield* Deferred.await(reached);
        const now = yield* DateTime.now;
        const attemptId = RunAttemptId.make("child-work:replacement-attempt");
        const providerTurnId = ProviderTurnId.make("child-work:replacement-turn");
        yield* sink.write({
          events: [
            {
              id: EventId.make("child-work:attempt-superseded"),
              type: "run-attempt.updated",
              threadId: active.childId,
              runId: active.run.id,
              occurredAt: now,
              payload: { ...active.attempt, status: "superseded", completedAt: now },
            },
            {
              id: EventId.make("child-work:attempt-replacement"),
              type: "run-attempt.created",
              threadId: active.childId,
              runId: active.run.id,
              occurredAt: now,
              payload: {
                ...active.attempt,
                id: attemptId,
                attemptOrdinal: active.attempt.attemptOrdinal + 1,
                providerTurnId,
                reason: "steering_restart",
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
            {
              id: EventId.make("child-work:provider-turn-replacement"),
              type: "provider-turn.updated",
              threadId: active.childId,
              runId: active.run.id,
              occurredAt: now,
              payload: {
                ...active.providerTurn,
                id: providerTurnId,
                runAttemptId: attemptId,
                ordinal: active.providerTurn.ordinal + 1,
                nativeTurnRef: {
                  driver: ProviderDriverKind.make("codex"),
                  nativeId: "native:replacement",
                  strength: "strong",
                },
                startedAt: now,
              },
            },
            {
              id: EventId.make("child-work:active-attempt-replacement"),
              type: "run.updated",
              threadId: active.childId,
              runId: active.run.id,
              occurredAt: now,
              payload: { ...active.run, activeAttemptId: attemptId },
            },
          ],
        });
        yield* Deferred.succeed(resume, undefined);
        yield* Fiber.join(executing);
        assert.isEmpty(yield* Ref.get(provider.exactCalls));
        assert.isEmpty(yield* Ref.get(provider.genericCalls));
        const replacement = yield* orchestrator.getThreadProjection(active.childId);
        const run = replacement.runs.find((entry) => entry.id === active.run.id);
        assert.strictEqual(run?.activeAttemptId, attemptId);
        assert.strictEqual(run?.status, "running");
        const retained = replacement.runs.find((run) => run.userMessageId === user.messageId);
        assert.strictEqual(retained?.status, "queued");
        assert.notStrictEqual(retained?.queueHeld, true);
      }).pipe(
        Effect.provide(layerRuntime("child-work-interrupt-replaced", undefined, provider.layer)),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("steering while the adapter is about to interrupt revokes the accepted request", () =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const provider = yield* makeSteerableProvider(
      Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(resume))),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const active = yield* seedActivePolicyExecution("child-work-interrupt-race", provider);
      yield* orchestrator.dispatch(send(active.parentId, "child-work:interrupt-race", "interrupt"));
      const executing = yield* worker.drain().pipe(Effect.forkScoped);
      yield* Deferred.await(reached);
      const user = steer(
        active.childId,
        "child-work:race-steer",
        "Finish the tests first",
        active.run.id,
      );
      yield* orchestrator.dispatch(user);
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(executing);
      yield* worker.drain();
      const after = yield* orchestrator.getThreadProjection(active.childId);
      assert.strictEqual(after.runs.find((run) => run.id === active.run.id)?.status, "running");
      assert.isEmpty(yield* Ref.get(provider.exactCalls));
      assert.isEmpty(yield* Ref.get(provider.genericCalls));
      assert.deepInclude((yield* Ref.get(provider.steerCalls))[0], { runId: active.run.id });
      assert.strictEqual(
        after.messages.find((message) => message.id === user.messageId)?.text,
        user.text,
      );
    }).pipe(Effect.provide(layerRuntime("child-work-interrupt-race", undefined, provider.layer)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a failed exact provider interruption does not falsely settle work or invoke generic Stop",
  () =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider(providerInstanceId, { failExact: true });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const active = yield* seedActivePolicyExecution("child-work-interrupt-failed", provider);
        const user = send(
          active.childId,
          "child-work:failed-user",
          "Keep waiting for this request",
        );
        yield* orchestrator.dispatch(user);
        const command = send(active.parentId, "child-work:interrupt-failed", "interrupt");
        yield* orchestrator.dispatch(command);
        const accepted = yield* orchestrator.getThreadProjection(active.childId);
        yield* worker.drain();
        assert.deepEqual(yield* orchestrator.getThreadProjection(active.childId), accepted);
        assert.strictEqual((yield* Ref.get(provider.exactCalls)).length, 1);
        assert.isEmpty(yield* Ref.get(provider.genericCalls));
        const effects = yield* outbox.listByCommandId(command.commandId);
        const pending = effects.find(
          (effect) => effect.request.type === "provider-turn.interrupt-exact",
        );
        assert.strictEqual(pending?.status, "pending");
        assert.strictEqual(pending?.attemptCount, 1);
        assert.isFalse(accepted.turnItems.some((item) => item.type === "run_interrupt_result"));
      }).pipe(
        Effect.provide(layerRuntime("child-work-interrupt-failed", undefined, provider.layer)),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("refuses active interruption when the live provider has no exact-turn capability", () =>
  Effect.gen(function* () {
    const provider = yield* makeControlledProvider(providerInstanceId, { supportsExact: false });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const domains = yield* DomainStore.DomainStore;
      const active = yield* seedActivePolicyExecution("child-work-interrupt-unsupported", provider);
      const parent = yield* orchestrator.getThreadProjection(active.parentId);
      const child = yield* orchestrator.getThreadProjection(active.childId);
      const command = send(active.parentId, "child-work:interrupt-unsupported", "interrupt");
      const failure = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      assert.strictEqual(failure._tag, "ThreadPolicyRefusal");
      if (failure._tag === "ThreadPolicyRefusal") assert.strictEqual(failure.reason, "unavailable");
      assert.deepEqual(yield* orchestrator.getThreadProjection(active.parentId), parent);
      assert.deepEqual(yield* orchestrator.getThreadProjection(active.childId), child);
      assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count: 2 });
      assert.isEmpty(yield* outbox.listByCommandId(command.commandId));
      assert.isEmpty(yield* Ref.get(provider.exactCalls));
      assert.isEmpty(yield* Ref.get(provider.genericCalls));
    }).pipe(
      Effect.provide(layerRuntime("child-work-interrupt-unsupported", undefined, provider.layer)),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a complete continuation interrupts the exact active child from its durable observation",
  () =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider(providerInstanceId);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const continuations = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
        const domains = yield* DomainStore.DomainStore;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        let decisions = 0;
        const active = yield* seedActivePolicyExecution(
          "child-work-interrupt-continuation",
          provider,
          (input) => {
            decisions++;
            const work = input.relatedWork?.find((entry) => entry.target.key === "review");
            const execution = work?.executions.find((entry) => entry.key === "follow-up");
            if (work === undefined || execution?.active === undefined)
              return { type: "refused", reason: "invalid-request" };
            return {
              type: "complete",
              plan: plan(decodeState(input.snapshot.state).count + 1, [
                {
                  type: "related-work.interrupt",
                  target: work.target,
                  key: execution.key,
                  runId: execution.runId,
                  ...execution.active,
                },
              ]),
            };
          },
        );
        const parent = yield* orchestrator.getThreadProjection(active.parentId);
        const source = parent.runs.find((run) => run.id !== active.parentRunId)!;
        const afterSequence = yield* sink.latestSequence({ threadId: active.parentId });
        yield* provider.finish(active.parentRunId, "completed");
        yield* awaitRunStatus(active.parentId, active.parentRunId, "completed", afterSequence);
        yield* worker.drain();
        yield* awaitRunStatus(active.parentId, source.id, "starting", afterSequence);
        yield* worker.drain();
        yield* awaitProviderTurn(active.parentId, source.id);
        yield* provider.finish(source.id, "completed");
        yield* awaitRunStatus(active.parentId, source.id, "completed", afterSequence);
        yield* worker.drain();
        const record = yield* continuations.findByRun(active.parentId, source.id);
        assert.isNotNull(record);
        const claim = yield* continuations.claim({
          observationId: record!.observation.observationId,
          workerId: "child-interrupt-continuation",
        });
        assert.isNotNull(claim);
        yield* orchestrator.processThreadContinuation(claim!);
        const effects = yield* outbox.listByCommandId(claim!.commandId);
        const interrupt = effects.find(
          (effect) => effect.request.type === "provider-turn.interrupt-exact",
        );
        assert.isDefined(interrupt);
        if (interrupt?.request.type === "provider-turn.interrupt-exact") {
          assert.strictEqual(interrupt.request.target.attemptId, active.attempt.id);
          assert.strictEqual(interrupt.request.target.sourceCommandId, claim!.commandId);
        }
        assert.strictEqual(
          (yield* continuations.get(claim!.observation.observationId))?.receipt?.outcome,
          "complete",
        );
        assert.strictEqual(
          (yield* orchestrator.getThreadProjection(active.parentId)).runs.length,
          2,
        );
        assert.deepEqual((yield* domains.inspect(identity(active.parentId)))?.state, { count: 3 });
        const beforeInterrupt = yield* sink.latestSequence({ threadId: active.childId });
        yield* worker.drain();
        yield* awaitRunStatus(active.childId, active.run.id, "interrupted", beforeInterrupt);
        assert.strictEqual((yield* Ref.get(provider.exactCalls)).length, 1);
        assert.isEmpty(yield* Ref.get(provider.genericCalls));
        const replay = yield* orchestrator.processThreadContinuation(claim!).pipe(Effect.flip);
        assert.strictEqual(replay._tag, "ThreadPolicyRefusal");
        if (replay._tag === "ThreadPolicyRefusal")
          assert.strictEqual(replay.reason, "stale-decision");
        assert.strictEqual(decisions, 1);
      }).pipe(
        Effect.provide(
          layerRuntime("child-work-interrupt-continuation", undefined, provider.layer),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("refuses a plan that would open more owned children than the snapshot can hold", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    let creates = 0;
    const createMany = (input: FeatureThreadRoutingInput): ReturnType<typeof route> => ({
      type: "augment",
      plan: plan(
        decodeState(input.snapshot.state).count + 1,
        Array.from({ length: creates }, (_, index) => ({
          type: "related-work.create" as const,
          key: `review-${index}`,
          task: "Review the change",
        })),
      ),
    });
    yield* activate(createMany);
    yield* createProject();

    creates = 32;
    const crowded = create("child-work-crowded");
    const refusal = yield* orchestrator.dispatch(crowded).pipe(Effect.flip);
    assert.strictEqual(refusal._tag, "ThreadPolicyRefusal");
    if (refusal._tag === "ThreadPolicyRefusal")
      assert.strictEqual(refusal.reason, "invalid-decision");
    assert.isTrue(Option.isNone(yield* receipts.getByCommandId(crowded.commandId)));
    const missing = yield* orchestrator.getThreadProjection(crowded.threadId).pipe(Effect.flip);
    assert.strictEqual(missing._tag, "OrchestratorProjectionError");

    creates = 31;
    const full = create("child-work-full");
    yield* orchestrator.dispatch(full);
    const parent = yield* orchestrator.getThreadProjection(full.threadId);
    assert.strictEqual(parent.subagents.length, 31);
    creates = 0;
    const followUp = send(full.threadId, "child-work-full:follow", "Keep reviewing");
    yield* orchestrator.dispatch(followUp);
    assert.strictEqual(
      (yield* orchestrator.getThreadProjection(full.threadId)).subagents.length,
      31,
    );
  }).pipe(Effect.provide(layerRuntime("child-work-crowded")), Effect.scoped),
);

it.effect(
  "a new request can interrupt an attempt whose earlier exact interrupt failed permanently",
  () =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider(providerInstanceId, { failExactFor: 5 });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sink = yield* EventSink.EventSinkV2;
        const active = yield* seedActivePolicyExecution("child-work-interrupt-exhausted", provider);
        const first = send(active.parentId, "child-work:interrupt-exhausted", "interrupt");
        yield* orchestrator.dispatch(first);
        const exactEffects = (commandId: CommandId) =>
          outbox
            .listByCommandId(commandId)
            .pipe(
              Effect.map((effects) =>
                effects.filter((effect) => effect.request.type === "provider-turn.interrupt-exact"),
              ),
            );
        for (let attempt = 1; attempt <= 5; attempt++) {
          yield* worker.drain();
          yield* TestClock.adjust("1 minutes");
        }
        const exhausted = yield* exactEffects(first.commandId);
        assert.lengthOf(exhausted, 1);
        assert.strictEqual(exhausted[0]?.status, "failed");
        assert.strictEqual((yield* Ref.get(provider.exactCalls)).length, 5);
        const stillRunning = yield* orchestrator.getThreadProjection(active.childId);
        assert.strictEqual(
          stillRunning.runs.find((run) => run.id === active.run.id)?.status,
          "running",
        );

        const second = send(active.parentId, "child-work:interrupt-exhausted-again", "interrupt");
        yield* orchestrator.dispatch(second);
        const fresh = yield* exactEffects(second.commandId);
        assert.lengthOf(fresh, 1);
        assert.strictEqual(fresh[0]?.status, "pending");
        const afterSequence = yield* sink.latestSequence({ threadId: active.childId });
        yield* worker.drain();
        yield* awaitRunStatus(active.childId, active.run.id, "interrupted", afterSequence);
        assert.strictEqual((yield* Ref.get(provider.exactCalls)).length, 6);
        const after = yield* orchestrator.getThreadProjection(active.childId);
        assert.strictEqual(
          after.attempts.find((attempt) => attempt.id === active.attempt.id)?.status,
          "interrupted",
        );
        assert.lengthOf(
          after.turnItems.filter(
            (item) => item.type === "system_notice" && item.policyInterrupt !== undefined,
          ),
          2,
        );
      }).pipe(
        Effect.provide(layerRuntime("child-work-interrupt-exhausted", undefined, provider.layer)),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "keeps the key of a released initial execution reserved when its message predates the key fix",
  () =>
    Effect.gen(function* () {
      const provider = yield* makeSteerableProvider();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sql = yield* SqlClient.SqlClient;
        const active = yield* seedActivePolicyExecution(
          "child-work-legacy-initial",
          provider,
          undefined,
          "initial",
        );
        // A run created before the key fix derived its message from the creating command, not the key.
        const legacyMessageId = MessageId.make(
          `message:delegated-task:${active.run.policyWork?.commandId}`,
        );
        yield* sql`UPDATE orchestration_v2_projection_messages SET message_id = ${legacyMessageId}
        WHERE message_id = ${active.run.userMessageId}`;
        yield* sql`UPDATE orchestration_v2_projection_runs
        SET payload_json = json_set(payload_json, '$.userMessageId', ${legacyMessageId})
        WHERE run_id = ${active.run.id}`;
        yield* orchestrator.dispatch(
          steer(active.childId, "child-work:legacy-steer", "Keep going", active.run.id),
        );
        yield* worker.drain();
        const steered = yield* orchestrator.getThreadProjection(active.childId);
        assert.strictEqual(
          steered.runs.find((run) => run.id === active.run.id)?.policyWork,
          undefined,
        );

        const collision = send(active.parentId, "child-work:legacy-collision", "enqueue-initial");
        const result = yield* orchestrator.dispatch(collision).pipe(Effect.result);
        assert.isTrue(
          Result.isFailure(result),
          "The policy reused the key reserved for a legacy initial execution.",
        );
        if (Result.isFailure(result)) {
          assert.strictEqual(result.failure._tag, "ThreadPolicyRefusal");
          if (result.failure._tag === "ThreadPolicyRefusal")
            assert.strictEqual(result.failure.reason, "invalid-decision");
        }
      }).pipe(Effect.provide(layerRuntime("child-work-legacy-initial", undefined, provider.layer)));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("shows the plugin only the owned executions it can still control", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const seen: Array<Array<{ readonly key: string; readonly status: string }>> = [];
    let round = 0;
    yield* activate((input) => {
      seen.push(
        (input.relatedWork ?? []).flatMap((work) =>
          work.executions.map((execution) => ({
            key: execution.key,
            status: execution.status,
          })),
        ),
      );
      const work = input.relatedWork?.find((entry) => entry.target.key === "review");
      if (input.command.text === "create") {
        return {
          type: "augment",
          plan: plan(1, [
            { type: "related-work.create", key: "review", task: "Review the change" },
          ]),
        };
      }
      if (input.command.text.startsWith("enqueue-") && work !== undefined) {
        return {
          type: "augment",
          plan: plan(decodeState(input.snapshot.state).count + 1, [
            {
              type: "related-work.enqueue",
              target: work.target,
              key: `follow-up-${round++}`,
              text: "Review the follow-up",
            },
          ]),
        };
      }
      return { type: "augment", plan: plan(decodeState(input.snapshot.state).count + 1, []) };
    });
    yield* createProject();
    const created = create("child-work-settled");
    yield* orchestrator.dispatch(created);
    const parentId = created.threadId;
    const childId = (yield* orchestrator.getThreadProjection(parentId)).subagents[0]!
      .childThreadId!;
    for (let index = 0; index < 3; index++) {
      yield* orchestrator.dispatch(
        send(parentId, `child-work:settled-enqueue-${index}`, `enqueue-${index}`),
      );
      const child = yield* orchestrator.getThreadProjection(childId);
      const queued = child.runs.find((run) => run.policyWork?.key === `follow-up-${index}`)!;
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make(`child-work:settled-cancel-${index}`),
        threadId: childId,
        runId: queued.id,
      });
    }
    const child = yield* orchestrator.getThreadProjection(childId);
    assert.strictEqual(child.runs.filter((run) => run.status === "cancelled").length, 3);
    seen.length = 0;
    yield* orchestrator.dispatch(send(parentId, "child-work:settled-final", "anything-else"));
    const visible = seen.at(-1) ?? [];
    assert.deepEqual(
      visible.filter((execution) => execution.status === "cancelled"),
      [],
      "Settled executions the plugin cannot control were sent to the plugin.",
    );
  }).pipe(Effect.provide(layerRuntime("child-work-settled")), Effect.scoped),
);

it.effect(
  "a user restart with new input releases the initial execution but keeps its key reserved",
  () =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider(providerInstanceId);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const active = yield* seedActivePolicyExecution(
          "child-work-initial-restarted",
          provider,
          undefined,
          "initial",
        );
        const before = yield* orchestrator.getThreadProjection(active.childId);
        const beforeRun = before.runs.find((run) => run.id === active.run.id);
        assert.strictEqual(beforeRun?.policyWork?.key, "initial");
        assert.strictEqual(beforeRun?.policyWork?.origin, "create");
        yield* orchestrator.dispatch({
          ...send(active.childId, "child-work:initial-restart", "Start over with this input"),
          dispatchMode: { type: "restart_active", targetRunId: active.run.id },
        });
        yield* worker.drain();
        const restarted = yield* orchestrator.getThreadProjection(active.childId);
        const restartedRun = restarted.runs.find((run) => run.id === active.run.id);
        assert.notStrictEqual(restartedRun?.activeAttemptId, active.attempt.id);
        assert.strictEqual(restartedRun?.policyWork, undefined);
        assert.strictEqual(
          restarted.messages.find((message) => message.id === beforeRun?.userMessageId)?.text,
          before.messages.find((message) => message.id === beforeRun?.userMessageId)?.text,
        );

        const collision = send(
          active.parentId,
          "child-work:restarted-collision",
          "enqueue-initial",
        );
        const result = yield* orchestrator.dispatch(collision).pipe(Effect.result);
        assert.isTrue(
          Result.isFailure(result),
          "The policy reused the key reserved for the restarted initial execution.",
        );
        if (Result.isFailure(result)) {
          assert.strictEqual(result.failure._tag, "ThreadPolicyRefusal");
          if (result.failure._tag === "ThreadPolicyRefusal")
            assert.strictEqual(result.failure.reason, "invalid-decision");
        }
        assert.deepEqual(yield* orchestrator.getThreadProjection(active.childId), restarted);
      }).pipe(
        Effect.provide(layerRuntime("child-work-initial-restarted", undefined, provider.layer)),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
