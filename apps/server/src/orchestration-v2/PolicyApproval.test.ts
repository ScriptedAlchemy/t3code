import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadPolicyApproval } from "@t3tools/contracts/threadPolicy";
import type { FeatureThreadRoutingInput } from "@t3tools/plugin-api/feature-thread-policy";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderAdapterTurnInput } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { makeControlledProvider } from "../../testkit/ControlledProvider.ts";
import {
  activate,
  awaitProviderTurn,
  awaitRunStatus,
  create,
  createProject,
  identity,
  layerRuntime,
  plan,
  providerInstanceId,
  send,
} from "../../testkit/ThreadPolicyChildWorkFixture.ts";
import * as ThreadPolicyRegistry from "../plugins/ThreadPolicyRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PolicyApproval from "./PolicyApproval.ts";

const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];

function assertCard(projection: OrchestrationV2ThreadProjection, approval: ThreadPolicyApproval) {
  const cards = projection.visibleTurnItems.flatMap(({ item }) =>
    item.type === "system_notice" && item.policyApproval ? [item.policyApproval] : [],
  );
  const { resultSequence: _, ...expected } = approval;
  assert.deepEqual(cards, [expected]);
}

it.effect("Stop cancels the held owned prompt after restart without the routing plugin", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-held-review-" });
    const database = path.join(root, "state.sqlite");
    const provider = yield* makeControlledProvider(providerInstanceId);
    const parent = create("stop-owned-queue");
    const { childId, queued, manual } = yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* activate();
      yield* createProject(root);
      yield* orchestrator.dispatch(parent);
      yield* worker.drain();
      const [task] = (yield* orchestrator.getThreadProjection(parent.threadId)).subagents;
      if (!task?.childThreadId || !task.runId)
        return yield* Effect.die("Missing owned review child");
      const childId = task.childThreadId;
      const started = yield* orchestrator.getThreadProjection(childId);
      yield* awaitProviderTurn(parent.threadId, task.runId);
      yield* awaitProviderTurn(childId, started.runs[0]!.id);
      const enqueue = send(parent.threadId, "enqueue-review", "enqueue");
      yield* orchestrator.dispatch(enqueue);
      const manual = send(childId, "manual-review", "Keep this request");
      yield* orchestrator.dispatch(manual);
      const before = yield* orchestrator.getThreadProjection(childId);
      const queued = before.runs.find((run) => run.policyWork?.commandId === enqueue.commandId);
      if (queued?.status !== "queued") return yield* Effect.die("Missing queued review");
      return { childId, queued, manual };
    }).pipe(
      Effect.provide(layerRuntime("start-held-review", undefined, provider.layer, database)),
      Effect.scoped,
    );

    for (const phase of ["missing", "restored"]) {
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        if (phase === "missing") {
          const registry = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
          yield* registry.configure({ format: 1, plugins: [] });
          yield* registry.finish;
        } else {
          yield* activate();
        }
        yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService.use((service) =>
          service.reconcile("startup"),
        ).pipe(
          Effect.provide(
            ProviderRuntimeRecovery.layer.pipe(
              Layer.provide(
                Layer.merge(
                  IdAllocator.layer,
                  ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false }),
                ),
              ),
              Layer.provide(SecureRandom.layerWebCrypto),
            ),
          ),
        );
        if (phase === "missing") {
          const recovered = yield* orchestrator.getThreadProjection(childId);
          const owner = yield* orchestrator.getThreadProjection(parent.threadId);
          assert.strictEqual(owner.runs[0]?.status, "cancelled");
          assert.strictEqual(recovered.runs[0]?.status, "cancelled");
          const held = recovered.runs.find((run) => run.id === queued.id);
          assert.strictEqual(held?.status, "queued");
          assert.isTrue(held?.queueHeld);
          const prompt = recovered.messages.find((message) => message.id === queued.userMessageId);
          assert.strictEqual(prompt?.runId, queued.id);
          assert.strictEqual(prompt?.text, "Review the follow-up");
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("stop-review"),
            threadId: parent.threadId,
          });
        }
        yield* worker.drain();
        const child = yield* orchestrator.getThreadProjection(childId);
        const stopped = child.runs.find((run) => run.id === queued.id);
        assert.strictEqual(stopped?.userMessageId, queued.userMessageId);
        assert.strictEqual(stopped?.status, "cancelled");
        assert.isNull(stopped?.startedAt);
        assert.isFalse(
          child.visibleTurnItems.some(
            ({ item }) =>
              item.type === "user_message" &&
              (item.messageId === queued.userMessageId || item.runId === queued.id),
          ),
        );
        const kept = child.runs.find((run) => run.userMessageId === manual.messageId);
        assert.strictEqual(kept?.status, "queued");
        assert.isTrue(kept?.queueHeld);
        assert.strictEqual(
          child.messages.find((message) => message.id === manual.messageId)?.text,
          manual.text,
        );
        assert.lengthOf(child.providerTurns, 1);
      }).pipe(
        Effect.provide(layerRuntime("reopen-" + phase, undefined, undefined, database)),
        Effect.scoped,
      );
    }
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("restores the original user request and delivers its child's result exactly once", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-policy-approval-" });
    const instanceId = ProviderInstanceId.make("codex");
    const starts: ProviderAdapterTurnInput[] = [];
    const provider = yield* makeControlledProvider(instanceId, {
      beforeStart: (input) =>
        Effect.sync(() => {
          starts.push(input);
        }),
    });
    const idle = Quiescence.makeController();
    const runtime = layerRuntime("restore-approval", undefined, provider.layer).pipe(
      Layer.provide(Layer.succeed(Quiescence.Quiescence, idle.tracker)),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const route = (input: FeatureThreadRoutingInput) =>
        input.source?.createdBy === "agent"
          ? { type: "augment" as const, plan: plan(2, []) }
          : {
              type: "needs-approval" as const,
              summary: "Create a review child for this request.",
              plan: plan(1, [
                {
                  type: "related-work.create",
                  key: "review",
                  initialExecutionKey: "initial",
                  task: "Review the change",
                },
              ]),
            };
      const registration = yield* activate(route);
      yield* createProject(root);
      const { initialMessage: _, ...parent } = create("restore-review");
      const { threadId } = parent;
      yield* orchestrator.dispatch({
        ...parent,
        modelSelection: { ...parent.modelSelection, instanceId },
      });
      const request = send(threadId, "propose-review", "Review before starting");
      const principal = "review-session";
      yield* orchestrator
        .dispatch(request)
        .pipe(Effect.provideService(PolicyApproval.RequestPrincipal, principal));
      const scope = identity(threadId).scope;
      const approvals = orchestrator.listThreadPolicyApprovals({ scope }, scopes);
      const saved = yield* approvals;
      assert.lengthOf(saved, 1);
      const proposal = saved[0]!;
      assert.strictEqual(proposal.sourceCommandId, request.commandId);
      assert.strictEqual(proposal.summary, "Create a review child for this request.");
      assert.strictEqual(proposal.status, "pending");
      yield* Scope.close(registration, Exit.void);
      const response = {
        scope,
        proposalId: proposal.id,
        digest: proposal.digest,
        decision: "approve" as const,
        commandId: CommandId.make("approve-review"),
      };
      const approve = orchestrator.respondThreadPolicyApproval(response, scopes, principal);
      assert.strictEqual((yield* approve.pipe(Effect.flip)).refusal?.reason, "unavailable");
      yield* TestClock.adjust("1 hour");
      assert.deepEqual(yield* approvals, saved);
      const pending = yield* orchestrator.getThreadProjection(threadId);
      assertCard(pending, proposal);
      assert.isEmpty(pending.messages);
      assert.isEmpty(pending.runs);
      assert.isEmpty(pending.subagents);

      yield* activate(route);
      const approved = yield* approve;
      const { resolvedAt, resultSequence, ...applied } = approved.approval;
      assert.deepEqual(applied, { ...proposal, status: "approved" });
      assert.strictEqual(resolvedAt, DateTime.formatIso(yield* DateTime.now));
      assert.isNumber(resultSequence);
      assert.deepEqual(yield* approve, approved);
      yield* worker.drain();
      const started = yield* orchestrator.getThreadProjection(threadId);
      const prompt = started.messages.find(
        (message) => message.createdBy === "user" && message.role === "user",
      );
      assert.strictEqual(prompt?.id, request.messageId);
      assert.strictEqual(prompt?.text, request.text);
      const source = started.runs.find((run) => run.userMessageId === prompt?.id);
      if (!source) return yield* Effect.die("Missing run for the approved user request");
      const [task] = started.subagents;
      if (!task?.childThreadId) return yield* Effect.die("Missing approved child");
      assert.strictEqual(task.runId, source.id);
      const child = yield* orchestrator.getThreadProjection(task.childThreadId);
      assert.lengthOf(child.runs, 1);
      const execution = child.runs[0]!;
      assert.strictEqual(execution.policyWork?.commandId, request.commandId);
      yield* awaitProviderTurn(threadId, source.id);
      yield* awaitProviderTurn(task.childThreadId, execution.id);
      const sourceStarts = starts.filter((input) => input.runId === source.id);
      assert.lengthOf(sourceStarts, 1);
      const input = sourceStarts[0]!;
      assert.strictEqual(input.threadId, threadId);
      assert.strictEqual(input.message.messageId, request.messageId);
      assert.isTrue(input.message.text.endsWith(request.text));
      const childStarts = starts.filter((input) => input.threadId === task.childThreadId);
      assert.lengthOf(childStarts, 1);
      assert.strictEqual(childStarts[0]!.runId, execution.id);
      assert.strictEqual(childStarts[0]!.message.messageId, execution.userMessageId);
      assert.isTrue(childStarts[0]!.message.text.endsWith("Review the change"));
      yield* provider.finish(source.id, "completed");
      yield* awaitRunStatus(threadId, source.id, "completed", 0);
      yield* worker.drain();
      yield* provider.finish(execution.id, "completed");
      yield* awaitRunStatus(task.childThreadId, execution.id, "completed", 0);
      yield* worker.drain();
      yield* idle.awaitIdle;
      yield* worker.drain();
      const restored = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(restored.runs, 2);
      assert.lengthOf(restored.subagents, 1);
      const wake = restored.runs.find((run) => run.id !== source.id)!;
      yield* awaitProviderTurn(threadId, wake.id);
      yield* provider.finish(wake.id, "completed");
      yield* awaitRunStatus(threadId, wake.id, "completed", 0);
      yield* worker.drain();
      const final = yield* orchestrator.getThreadProjection(threadId);
      assertCard(final, approved.approval);
      assert.deepEqual(yield* approvals, [approved.approval]);
      const userInputs = final.messages.filter(
        (message) => message.role === "user" && message.createdBy === "user",
      );
      assert.deepEqual(
        userInputs.map((message) => message.id),
        [request.messageId],
      );
      assert.deepEqual(
        final.runs.map((run) => run.status),
        ["completed", "completed"],
      );
      assert.lengthOf(
        final.runs.filter((run) => run.userMessageId === request.messageId),
        1,
      );
      assert.lengthOf(final.providerTurns, 2);
      assert.lengthOf(starts, 3);
      assert.strictEqual(final.subagents[0]?.completionDelivery?.state, "delivered");
      assert.deepEqual(
        final.visibleTurnItems.flatMap(({ item }) =>
          item.type === "notification" && item.source.kind === "delegated_task"
            ? [{ runId: item.runId, taskIds: item.source.taskIds }]
            : [],
        ),
        [{ runId: wake.id, taskIds: [task.id] }],
      );
    }).pipe(Effect.provide(runtime));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
