import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  ProviderDriverKind,
  ThreadId,
  type OrchestrationV2Run,
  type RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import { followUpOwnerRun } from "./CommandPolicy.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { makeControlledProvider } from "./testkit/ControlledProvider.ts";
import {
  awaitRunStatus,
  layerRuntime,
  providerInstanceId,
  seedActivePolicyExecution,
  send,
  settleRun,
} from "./testkit/ThreadPolicyChildWorkFixture.ts";

const awaitProviderStart = Effect.fn("PolicyWorkStopDescendants.test.awaitProviderStart")(
  function* (threadId: ThreadId, runId: RunId) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    yield* awaitRunStatus(threadId, runId, "running", 0);
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const run = projection.runs.find((entry) => entry.id === runId)!;
    const started = yield* sink
      .stream({ threadId, afterSequence: 0, eventType: "provider-turn.updated" })
      .pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "provider-turn.updated" &&
            event.payload.runAttemptId === run.activeAttemptId &&
            event.payload.status === "running",
        ),
        Stream.runHead,
      );
    assert.isTrue(Option.isSome(started));
    return run;
  },
);

const descendantRequest = (parent: OrchestrationV2Run, label: string) =>
  ({
    type: "delegated_task.request",
    commandId: CommandId.make(`policy-stop-descendants:delegate:${label}`),
    parentThreadId: parent.threadId,
    parentRunId: parent.id,
    parentNodeId: parent.rootNodeId!,
    task: label,
    modelSelection: parent.modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    completionWake: "always",
    createdBy: "agent",
    creationSource: "mcp",
  }) as const;

const createDescendant = Effect.fn("PolicyWorkStopDescendants.test.createDescendant")(function* (
  parent: OrchestrationV2Run,
  label: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  if (parent.rootNodeId === null) return yield* Effect.die("Delegation requires a root node.");
  yield* orchestrator.dispatch(descendantRequest(parent, label));
  const projection = yield* orchestrator.getThreadProjection(parent.threadId);
  const task = projection.subagents.find((entry) => entry.prompt === label)!;
  assert.isUndefined(task.policyOwnership);
  if (task.childThreadId === null) return yield* Effect.die("The descendant must be local.");
  const child = yield* orchestrator.getThreadProjection(task.childThreadId);
  const runId = child.runs[0]!.id;
  yield* worker.drain();
  return yield* awaitProviderStart(task.childThreadId, runId);
});

it.effect(
  "parent Stop reaches descendants of completed owned work and preserves a later user's descendants",
  () =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider(providerInstanceId);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sink = yield* EventSink.EventSinkV2;
        const owned = yield* seedActivePolicyExecution(
          "policy-stop-descendants",
          provider,
          undefined,
          "initial",
        );
        const oldDescendant = yield* createDescendant(owned.run, "Owned run background task");

        const beforeCompletion = yield* sink.latestSequence({ threadId: owned.childId });
        yield* provider.finish(owned.run.id, "completed");
        yield* awaitRunStatus(owned.childId, owned.run.id, "completed", beforeCompletion);
        yield* worker.drain();

        const user = send(
          owned.childId,
          "policy-stop-descendants:user",
          "Start independent work in this child",
        );
        yield* orchestrator.dispatch(user);
        const pending = yield* orchestrator.getThreadProjection(owned.childId);
        const userRunId = pending.runs.find((run) => run.userMessageId === user.messageId)!.id;
        yield* worker.drain();
        const userRun = yield* awaitProviderStart(owned.childId, userRunId);
        assert.isUndefined(userRun.policyWork);
        const userDescendant = yield* createDescendant(userRun, "User run background task");

        const beforeStop = yield* orchestrator.getThreadProjection(owned.childId);
        assert.strictEqual(
          beforeStop.runs.find((run) => run.id === owned.run.id)?.status,
          "completed",
        );
        assert.isDefined(beforeStop.runs.find((run) => run.id === owned.run.id)?.policyWork);
        assert.strictEqual(
          (yield* orchestrator.getThreadProjection(oldDescendant.threadId)).runs.find(
            (run) => run.id === oldDescendant.id,
          )?.status,
          "running",
        );
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("policy-stop-descendants:parent-stop"),
          threadId: owned.parentId,
        });
        yield* worker.drain();
        const interrupted = (yield* Ref.get(provider.genericCalls)).map(
          (call) => call.providerThread.id,
        );
        assert.include(interrupted, oldDescendant.providerThreadId);
        assert.notInclude(interrupted, userRun.providerThreadId);
        assert.notInclude(interrupted, userDescendant.providerThreadId);
        yield* awaitRunStatus(oldDescendant.threadId, oldDescendant.id, "interrupted", 0);

        const sharedChild = yield* orchestrator.getThreadProjection(owned.childId);
        assert.strictEqual(
          sharedChild.runs.find((run) => run.id === owned.run.id)?.status,
          "completed",
        );
        assert.strictEqual(
          sharedChild.runs.find((run) => run.id === userRun.id)?.status,
          "running",
        );
        assert.strictEqual(
          (yield* orchestrator.getThreadProjection(userDescendant.threadId)).runs.find(
            (run) => run.id === userDescendant.id,
          )?.status,
          "running",
        );
        assert.isEmpty(yield* Ref.get(provider.exactCalls));
      }).pipe(Effect.provide(layerRuntime("policy-stop-descendants", undefined, provider.layer)));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "accepted parent Stop blocks late delegation before cleanup while later user work remains allowed",
  () =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider(providerInstanceId);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const owned = yield* seedActivePolicyExecution(
          "policy-stop-late-delegation",
          provider,
          undefined,
          "initial",
        );
        const capturedDescendant = yield* createDescendant(owned.run, "Captured ordinary task");
        yield* Scope.close(owned.scope, Exit.void);
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("policy-stop-late-delegation:parent-stop"),
          threadId: owned.parentId,
        });
        assert.isEmpty(yield* Ref.get(provider.exactCalls));
        assert.isEmpty(yield* Ref.get(provider.genericCalls));

        const requests = [
          descendantRequest(owned.run, "Late owned child delegation"),
          descendantRequest(capturedDescendant, "Late ordinary descendant delegation"),
        ];
        const outcomes = yield* Effect.forEach(requests, (request) =>
          orchestrator.dispatch(request).pipe(Effect.result),
        );
        assert.deepEqual(outcomes.map(Result.isFailure), [true, true]);
        for (const [index, request] of requests.entries()) {
          const outcome = outcomes[index]!;
          if (Result.isFailure(outcome)) {
            assert.strictEqual(outcome.failure._tag, "OrchestratorDispatchError");
            if (outcome.failure._tag === "OrchestratorDispatchError") {
              assert.strictEqual(
                outcome.failure.cause,
                `Parent run ${request.parentRunId} is stopping.`,
              );
            }
          }
          const projection = yield* orchestrator.getThreadProjection(request.parentThreadId);
          assert.isFalse(projection.subagents.some((task) => task.prompt === request.task));
        }

        const user = send(
          owned.childId,
          "policy-stop-late-delegation:user",
          "Start a new user-owned execution",
        );
        yield* orchestrator.dispatch(user);
        const queued = yield* orchestrator.getThreadProjection(owned.childId);
        const userRunId = queued.runs.find((run) => run.userMessageId === user.messageId)!.id;
        yield* worker.drain();
        yield* awaitRunStatus(owned.childId, owned.run.id, "interrupted", 0);
        yield* awaitRunStatus(capturedDescendant.threadId, capturedDescendant.id, "interrupted", 0);
        yield* worker.drain();
        yield* awaitRunStatus(owned.childId, userRunId, "starting", 0);
        yield* worker.drain();
        const userRun = yield* awaitProviderStart(owned.childId, userRunId);
        assert.isUndefined(userRun.policyWork);
        const laterDescendant = yield* createDescendant(userRun, "Later user delegation");
        assert.strictEqual(laterDescendant.status, "running");
        assert.isFalse(
          (yield* Ref.get(provider.genericCalls)).some(
            (call) => call.providerThread.id === laterDescendant.providerThreadId,
          ),
        );
      }).pipe(
        Effect.provide(layerRuntime("policy-stop-late-delegation", undefined, provider.layer)),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "ancestor Stop blocks a completed descendant's native background delegation behind a held queue",
  () =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider(providerInstanceId);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const owned = yield* seedActivePolicyExecution(
          "policy-stop-background-descendant",
          provider,
          undefined,
          "initial",
        );
        const descendant = yield* createDescendant(owned.run, "Ordinary background source");
        const followUp = send(
          descendant.threadId,
          "policy-stop-background-descendant:queued-user",
          "Keep this follow-up queued",
        );
        yield* orchestrator.dispatch(followUp);
        const queued = (yield* orchestrator.getThreadProjection(descendant.threadId)).runs.find(
          (run) => run.userMessageId === followUp.messageId,
        )!;
        assert.strictEqual(queued.status, "queued");
        assert.isAbove(queued.ordinal, descendant.ordinal);
        const now = yield* DateTime.now;
        // A held queue remains pending while a completed native subagent keeps using tools.
        yield* sink.write({
          events: [
            {
              id: EventId.make("policy-stop-background-descendant:queue-held"),
              type: "run.updated",
              threadId: descendant.threadId,
              runId: queued.id,
              occurredAt: now,
              payload: { ...queued, queueHeld: true },
            },
          ],
        });
        const beforeCompletion = yield* sink.latestSequence({ threadId: descendant.threadId });
        yield* provider.finish(descendant.id, "completed");
        yield* awaitRunStatus(descendant.threadId, descendant.id, "completed", beforeCompletion);
        const settled = yield* orchestrator.getThreadProjection(descendant.threadId);
        const providerThread = settled.providerThreads.find(
          (thread) => thread.id === descendant.providerThreadId,
        )!;
        yield* sink.write({
          events: [
            {
              id: EventId.make("policy-stop-background-descendant:native-background"),
              type: "provider-thread.updated",
              threadId: descendant.threadId,
              occurredAt: now,
              payload: {
                ...providerThread,
                pendingBackgroundTasks: [{ taskId: "late-native-subagent", kind: "subagent" }],
              },
            },
          ],
        });
        const shell = yield* projections.getThreadShell(descendant.threadId);
        assert.strictEqual(shell?.activeRunId, null);
        assert.strictEqual(shell?.latestRunId, descendant.id);
        assert.isTrue(
          shell?.pendingBackgroundTasks?.some(
            (task) => task.kind === "subagent" && task.providerInstanceId === providerInstanceId,
          ),
        );
        assert.strictEqual(
          settled.runs.find((run) => run.id === descendant.id)?.status,
          "completed",
        );
        assert.strictEqual(settled.runs.find((run) => run.id === queued.id)?.status, "queued");
        assert.isTrue(settled.runs.find((run) => run.id === queued.id)?.queueHeld);

        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("policy-stop-background-descendant:parent-stop"),
          threadId: owned.parentId,
        });
        assert.isEmpty(yield* Ref.get(provider.exactCalls));
        assert.isEmpty(yield* Ref.get(provider.genericCalls));
        const request = descendantRequest(descendant, "Late native background delegation");
        const outcome = yield* orchestrator.dispatch(request).pipe(Effect.result);
        assert.isTrue(Result.isFailure(outcome));
        if (Result.isFailure(outcome)) {
          assert.strictEqual(outcome.failure._tag, "OrchestratorDispatchError");
          if (outcome.failure._tag === "OrchestratorDispatchError")
            assert.strictEqual(outcome.failure.cause, `Parent run ${descendant.id} is stopping.`);
        }
        assert.isFalse(
          (yield* orchestrator.getThreadProjection(descendant.threadId)).subagents.some(
            (task) => task.prompt === request.task,
          ),
        );
        assert.isEmpty(yield* outbox.listByCommandId(request.commandId));
      }).pipe(
        Effect.provide(
          layerRuntime("policy-stop-background-descendant", undefined, provider.layer),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "ancestor Stop blocks remote follow-ups from a run completed after a higher-ordinal run",
  () =>
    Effect.gen(function* () {
      const provider = yield* makeControlledProvider(providerInstanceId);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const owned = yield* seedActivePolicyExecution(
          "policy-stop-remote-follow-up",
          provider,
          undefined,
          "initial",
        );
        const source = yield* createDescendant(owned.run, "Ordinary remote delegation source");
        const remote = {
          type: "delegated_task.remote.request" as const,
          parentThreadId: source.threadId,
          parentRunId: source.id,
          parentNodeId: source.rootNodeId!,
          driver: ProviderDriverKind.make("remote"),
          modelSelection: source.modelSelection,
          remoteChild: {
            environmentId: EnvironmentId.make("policy-stop-remote-follow-up:environment"),
            threadId: ThreadId.make("policy-stop-remote-follow-up:remote-child"),
            label: "Remote fixture",
          },
          completionWake: "settled_only" as const,
        };
        yield* orchestrator.dispatch({
          ...remote,
          commandId: CommandId.make("policy-stop-remote-follow-up:initial-request"),
          task: "Initial remote task",
        });
        const original = (yield* orchestrator.getThreadProjection(source.threadId)).subagents.find(
          (task) => task.prompt === "Initial remote task",
        )!;
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make("policy-stop-remote-follow-up:initial-complete"),
          parentThreadId: source.threadId,
          taskId: original.id,
          status: "completed",
          result: "The original remote task is done.",
          stoppedThere: "ran-out",
        });
        const queuedRuns: OrchestrationV2Run[] = [];
        for (const label of ["run-first", "stay-held"]) {
          const message = send(source.threadId, `policy-stop-remote-follow-up:${label}`, label);
          yield* orchestrator.dispatch(message);
          const queued = (yield* orchestrator.getThreadProjection(source.threadId)).runs.find(
            (run) => run.userMessageId === message.messageId,
          )!;
          assert.strictEqual(queued.status, "queued");
          queuedRuns.push(queued);
        }
        const [higherOrdinal, stayHeld] = queuedRuns;
        const heldAt = yield* DateTime.now;
        yield* sink.write({
          events: queuedRuns.map((run) => ({
            id: EventId.make(`policy-stop-remote-follow-up:initial-hold:${run.id}`),
            type: "run.updated" as const,
            threadId: source.threadId,
            runId: run.id,
            occurredAt: heldAt,
            payload: { ...run, queueHeld: true },
          })),
        });
        const beforeCompletion = yield* sink.latestSequence({ threadId: source.threadId });
        yield* provider.finish(source.id, "completed");
        yield* awaitRunStatus(source.threadId, source.id, "completed", beforeCompletion);
        yield* settleRun(source.threadId, higherOrdinal!.id);
        const history = yield* orchestrator.getThreadProjection(source.threadId);
        const earlier = history.runs.find((run) => run.id === higherOrdinal!.id)!;
        const later = history.runs.find((run) => run.id === source.id)!;
        const completedLast = DateTime.add(earlier.completedAt!, { seconds: 1 });
        // Restore the persisted history of held queues finishing out of ordinal order.
        // The remote follow-up source is the run that ended last, not the shell's newest run.
        yield* sink.write({
          events: [
            {
              id: EventId.make("policy-stop-remote-follow-up:completed-last"),
              type: "run.updated",
              threadId: source.threadId,
              runId: source.id,
              occurredAt: completedLast,
              payload: { ...later, completedAt: completedLast },
            },
            {
              id: EventId.make("policy-stop-remote-follow-up:queue-held"),
              type: "run.updated",
              threadId: source.threadId,
              runId: stayHeld!.id,
              occurredAt: completedLast,
              payload: { ...stayHeld!, queueHeld: true },
            },
          ],
        });
        const shell = yield* projections.getThreadShell(source.threadId);
        assert.strictEqual(shell?.activeRunId, null);
        assert.strictEqual(shell?.latestRunId, higherOrdinal!.id);
        const beforeStop = yield* orchestrator.getThreadProjection(source.threadId);
        assert.strictEqual(followUpOwnerRun(beforeStop.runs)?.id, source.id);
        assert.isTrue(beforeStop.runs.find((run) => run.id === stayHeld!.id)?.queueHeld);
        assert.strictEqual(
          beforeStop.runs.find((run) => run.id === stayHeld!.id)?.status,
          "queued",
        );
        assert.strictEqual(
          beforeStop.subagents.find((task) => task.id === original.id)?.result,
          "The original remote task is done.",
        );
        assert.isFalse(yield* projections.hasRunInterruptRequest(source.threadId, source.id));
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("policy-stop-remote-follow-up:parent-stop"),
          threadId: owned.parentId,
        });
        assert.isEmpty(yield* Ref.get(provider.exactCalls));
        assert.isEmpty(yield* Ref.get(provider.genericCalls));
        const request = {
          ...remote,
          commandId: CommandId.make("policy-stop-remote-follow-up:late-request"),
          task: "Late remote follow-up",
        };
        const outcome = yield* orchestrator.dispatch(request).pipe(Effect.result);
        assert.isTrue(Result.isFailure(outcome));
        if (Result.isFailure(outcome)) {
          assert.strictEqual(outcome.failure._tag, "OrchestratorDispatchError");
          if (outcome.failure._tag === "OrchestratorDispatchError")
            assert.strictEqual(outcome.failure.cause, `Parent run ${source.id} is stopping.`);
        }
        assert.isFalse(
          (yield* orchestrator.getThreadProjection(source.threadId)).subagents.some(
            (task) => task.prompt === request.task,
          ),
        );
        assert.isEmpty(yield* outbox.listByCommandId(request.commandId));
      }).pipe(
        Effect.provide(layerRuntime("policy-stop-remote-follow-up", undefined, provider.layer)),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("ancestor Stop rejects a delegated request already planned before its commit", () =>
  Effect.gen(function* () {
    const provider = yield* makeControlledProvider(providerInstanceId);
    const planned =
      yield* Deferred.make<Parameters<EventSink.EventSinkV2Shape["commitCommand"]>[0]>();
    const release = yield* Deferred.make<void>();
    const label = "Delegation planned before ancestor Stop";
    const commandId = CommandId.make(`policy-stop-descendants:delegate:${label}`);
    const wrapEventSink = (sink: EventSink.EventSinkV2Shape): EventSink.EventSinkV2Shape => ({
      ...sink,
      commitCommand: Effect.fn("PolicyWorkStopDescendants.test.pausePlannedDelegation")(
        function* (input) {
          if (input.commandId === commandId) {
            yield* Deferred.succeed(planned, input);
            yield* Deferred.await(release);
          }
          return yield* sink.commitCommand(input);
        },
      ),
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const owned = yield* seedActivePolicyExecution(
        "policy-stop-commit-race",
        provider,
        undefined,
        "initial",
      );
      const racing = yield* orchestrator
        .dispatch(descendantRequest(owned.run, label))
        .pipe(Effect.result, Effect.forkScoped);
      const decision = yield* Deferred.await(planned);
      const created = decision.events.find((event) => event.type === "thread.created");
      assert.isDefined(created);
      if (created === undefined) return yield* Effect.die("The request must have planned a child.");
      assert.isTrue(
        decision.events.some(
          (event) =>
            event.type === "subagent.updated" && event.payload.childThreadId === created.threadId,
        ),
      );
      assert.isTrue(
        decision.effects.some((effect) => effect.request.type === "provider-turn.start"),
      );
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("policy-stop-commit-race:parent-stop"),
        threadId: owned.parentId,
      });
      yield* Deferred.succeed(release, undefined);
      const outcome = yield* Fiber.join(racing);
      assert.isTrue(Result.isFailure(outcome));
      if (Result.isFailure(outcome)) {
        assert.strictEqual(outcome.failure._tag, "ThreadPolicyRefusal");
        if (outcome.failure._tag === "ThreadPolicyRefusal")
          assert.strictEqual(outcome.failure.reason, "stale-decision");
      }
      assert.isNull(yield* projections.findThread(created.threadId));
      assert.isFalse(
        (yield* orchestrator.getThreadProjection(owned.childId)).subagents.some(
          (task) => task.prompt === label,
        ),
      );
      assert.isEmpty(yield* outbox.listByCommandId(commandId));
      assert.isEmpty(yield* Ref.get(provider.exactCalls));
      assert.isEmpty(yield* Ref.get(provider.genericCalls));
    }).pipe(
      Effect.provide(
        layerRuntime("policy-stop-commit-race", undefined, provider.layer, wrapEventSink),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
