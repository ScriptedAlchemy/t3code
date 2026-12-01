import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, type OrchestrationV2Run, type RunId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { makeControlledProvider } from "./testkit/ControlledProvider.ts";
import {
  awaitRunStatus,
  layerRuntime,
  providerInstanceId,
  seedActivePolicyExecution,
  send,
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

const createDescendant = Effect.fn("PolicyWorkStopDescendants.test.createDescendant")(function* (
  parent: OrchestrationV2Run,
  label: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  if (parent.rootNodeId === null) return yield* Effect.die("Delegation requires a root node.");
  yield* orchestrator.dispatch({
    type: "delegated_task.request",
    commandId: CommandId.make(`policy-stop-descendants:delegate:${label}`),
    parentThreadId: parent.threadId,
    parentRunId: parent.id,
    parentNodeId: parent.rootNodeId,
    task: label,
    modelSelection: parent.modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    completionWake: "always",
    createdBy: "agent",
    creationSource: "mcp",
  });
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
