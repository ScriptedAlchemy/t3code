import { assert, it } from "@effect/vitest";
import {
  CommandId,
  TurnItemId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import type { ThreadPolicyBinding } from "@t3tools/contracts";
import * as ThreadPolicyRegistry from "../plugins/ThreadPolicyRegistry.ts";
import * as ContextCoordinator from "../plugins/ContextCoordinator.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Stream from "effect/Stream";
import type { PolicyOwnedInterruptTarget } from "./EffectOutbox.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";

const driver = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.4",
} satisfies ModelSelection;

function makeProjection(input: {
  readonly now: DateTime.Utc;
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly providerTurnId: ProviderTurnId;
  readonly attemptId: RunAttemptId;
}): OrchestrationV2ThreadProjection {
  const runId = RunId.make("run:restart-session");
  const nodeId = NodeId.make("node:restart-session");
  return {
    thread: {
      createdBy: "user",
      creationSource: "web",
      id: input.threadId,
      projectId: ProjectId.make("project:restart-session"),
      title: "Restart session",
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: "/workspace",
      activeProviderThreadId: input.providerThread.id,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: input.threadId,
      },
      forkedFrom: null,
      createdAt: input.now,
      updatedAt: input.now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    runs: [],
    attempts: [
      {
        id: input.attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId: nodeId,
        providerInstanceId,
        providerThreadId: input.providerThread.id,
        providerTurnId: input.providerTurnId,
        reason: "initial",
        status: "superseded",
        startedAt: input.now,
        completedAt: input.now,
      },
    ],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [input.providerThread],
    providerTurns: [
      {
        id: input.providerTurnId,
        providerThreadId: input.providerThread.id,
        nodeId,
        runAttemptId: input.attemptId,
        nativeTurnRef: {
          driver,
          nativeId: "native-turn:restart-session",
          strength: "strong",
        },
        ordinal: 1,
        status: "running",
        startedAt: input.now,
        completedAt: null,
      },
    ],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: input.now,
  };
}

const replay = ProviderReplayHarness.layerWithRegistry(
  { name: "context-steer" },
  ProviderAdapterRegistry.layerFromAdapters([]),
  { runEffectWorker: false },
);

it.layer(replay)("context steering", (it) => {
  it.effect.each([
    "ready",
    "required-source",
    "full-turn",
    "budget-exhausted",
    "project-moved",
    "thread-deleted",
    "message-edited",
    "sender-replaced",
    "attempt-replaced",
    "provider-rebound",
    "scope-read-failed",
    "policy-unloaded",
    "policy-rebound",
    "policy-missing",
  ] as const)("checks federated context at the real steering boundary: %s", (change) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:federated-steer");
      const sessionId = ProviderSessionId.make("provider-session:federated-steer");
      const providerTurnId = ProviderTurnId.make("provider-turn:federated-steer");
      const attemptId = RunAttemptId.make("run-attempt:federated-steer");
      const messageId = MessageId.make("message:federated-steer");
      const providerThread = {
        id: ProviderThreadId.make("provider-thread:federated-steer"),
        driver,
        providerInstanceId,
        providerSessionId: sessionId,
        nativeThreadRef: { driver, nativeId: "native-thread:federated-steer", strength: "strong" },
      } as OrchestrationV2ProviderThread;
      const projection = makeProjection({
        now,
        threadId,
        providerThread,
        providerTurnId,
        attemptId,
      });
      const binding: ThreadPolicyBinding = {
        kind: { pluginId: "example/thread-kind", localId: "review", contractVersion: "1" },
        configVersion: 1,
        config: { label: "review" },
        revision: 3,
      };
      let thread = { ...projection.thread, policyBinding: binding };
      let policyLive = true;
      const registry = ThreadPolicyRegistry.ThreadPolicyRegistry.of({
        configure: () => Effect.void,
        resolveDistributionDefault: Effect.die("Unexpected distribution default resolution."),
        ready: Effect.void,
        finish: Effect.void,
        register: () => Effect.void,
        resolve: (selected) =>
          Effect.succeed({
            binding: selected,
            releaseId: "review-1",
            generation: "review-generation-1",
            supportsRelatedWork: false,
            supportsRelatedWorkInterrupts: false,
            supportsInitialRelatedWork: false,
            isCurrent: () => policyLive,
          }),
      });

      const fullTurn = {
        ...projection.providerTurns[0]!,
        tokenUsage: { usedTokens: 31_500, maxTokens: 32_000, updatedAt: DateTime.formatIso(now) },
      };
      let current: ProjectionStore.ProjectionProviderControlContext = {
        providerThread,
        providerTurn: change === "full-turn" ? fullTurn : projection.providerTurns[0],
        attempt: projection.attempts[0],
        message: {
          id: messageId,
          threadId,
          runId: RunId.make("run:federated-steer"),
          nodeId: null,
          role: "user",
          text: "Apply the new constraint.",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("thread:steering-sender"),
          createdAt: now,
          updatedAt: now,
        },
        run: {
          id: RunId.make("run:federated-steer"),
          status: "running",
          activeAttemptId: attemptId,
        } as OrchestrationV2Run,
      };
      let failScopeRead = false;
      const steered: ProviderAdapter.ProviderAdapterSteerInput[] = [];
      const runtime = {
        instanceId: providerInstanceId,
        driver,
        providerSessionId: sessionId,
        steerTurn: (input: ProviderAdapter.ProviderAdapterSteerInput) =>
          Effect.sync(() => void steered.push(input)),
      } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime;
      const coordinator = ContextCoordinator.ContextCoordinator.of({
        hasSessionTransitions: Effect.succeed(false),
        prepareSessionTransition: () => Effect.succeedNone,
        hasContributors: () => Effect.succeed(true),
        checkReplay: () => Effect.void,
        deliver: (input, send) =>
          Effect.gen(function* () {
            switch (change) {
              case "project-moved":
                thread = { ...thread, projectId: ProjectId.make("project:other") };
                break;
              case "thread-deleted":
                thread = { ...thread, deletedAt: now };
                break;
              case "message-edited":
                current = { ...current, message: { ...current.message!, text: "Newer message." } };
                break;
              case "sender-replaced":
                current = {
                  ...current,
                  message: {
                    ...current.message!,
                    senderThreadId: ThreadId.make("thread:replacement-sender"),
                  },
                };
                break;
              case "attempt-replaced":
                current = {
                  ...current,
                  run: {
                    ...current.run!,
                    activeAttemptId: RunAttemptId.make("attempt:replacement"),
                  },
                };
                break;
              case "provider-rebound":
                current = {
                  ...current,
                  providerThread: {
                    ...providerThread,
                    providerSessionId: ProviderSessionId.make("session:replacement"),
                  },
                };
                break;
              case "scope-read-failed":
                failScopeRead = true;
                break;
              case "budget-exhausted":
                current = { ...current, providerTurn: fullTurn };
                break;
              case "policy-unloaded":
                policyLive = false;
                break;
              case "policy-rebound":
                thread = { ...thread, policyBinding: { ...binding, revision: 4 } };
                break;
            }
            if (
              change !== "policy-unloaded" &&
              change !== "policy-rebound" &&
              !(yield* input.isCurrent)
            )
              return yield* new ContextCoordinator.ContextPreparationError({ reason: "stale" });
            const available =
              typeof input.budgetBytes === "number" ? input.budgetBytes : yield* input.budgetBytes;
            if (available === 0)
              return yield* new ContextCoordinator.ContextPreparationError({ reason: "budget" });
            if (change === "required-source")
              return yield* new ContextCoordinator.ContextPreparationError({
                reason: "unavailable",
                pluginId: "example/required-policy",
              });
            return yield* send(`Policy for ${input.turn.phase} in ${input.turn.threadId}`);
          }),
        dropped: () => Effect.void,
      });
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const layerControl = Layer.fresh(ProviderTurnControlService.layer).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ProjectionStore.ProjectionStoreV2, {
              ...store,
              getProviderControlContext: () => Effect.succeed(current),
              getThread: () =>
                failScopeRead ? Effect.die("Scope read failed.") : Effect.succeed(thread),
            }),
            Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, {
              ...manager,
              get: () => Effect.succeedSome(runtime),
            }),
            McpAppModelContext.layerEmpty,
            Layer.succeed(ContextCoordinator.ContextCoordinator, coordinator),
            change === "policy-missing"
              ? Layer.empty
              : Layer.succeed(ThreadPolicyRegistry.ThreadPolicyRegistry, registry),
          ),
        ),
      );
      const result = yield* Effect.gen(function* () {
        return yield* (yield* ProviderTurnControlService.ProviderTurnControlServiceV2).steer({
          threadId,
          providerSessionId: sessionId,
          providerThreadId: providerThread.id,
          providerTurnId,
          messageId,
        });
      }).pipe(Effect.provide(layerControl), Effect.result);
      if (
        change === "policy-missing" ||
        change === "policy-unloaded" ||
        change === "policy-rebound"
      ) {
        if (result._tag !== "Failure") throw new Error("Steer succeeded");
        assert.strictEqual(result.failure._tag, "ProviderTurnControlError");
        assert.strictEqual(result.failure.operation, "steer");
        const cause = result.failure.cause;
        assert.instanceOf(cause, ThreadPolicyRegistry.ThreadPolicyResolutionError);
        assert.strictEqual(cause.reason, change === "policy-missing" ? "unavailable" : "stale");
        assert.deepEqual(steered, []);
        return;
      }
      if (change === "ready") {
        assert.equal(result._tag, "Success");
        assert.equal(steered.length, 1);
        assert.equal(steered[0]!.message.messageId, messageId);
        assert.include(steered[0]!.message.text, "Policy for steer in thread:federated-steer");
        assert.include(steered[0]!.message.text, "Apply the new constraint.");
        assert.include(steered[0]!.message.text, "thread:steering-sender");
      } else {
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure") {
          assert.equal(result.failure._tag, "ProviderTurnControlError");
          assert.equal(result.failure.operation, "steer");
        }
        assert.deepEqual(steered, []);
      }
    }),
  );

  it.effect.each([
    "current",
    "missing-marker",
    "new-runtime",
    "changed-before-native",
    "timeout",
  ] as const)("delivers an accepted exact interrupt only to its captured runtime: %s", (change) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:exact-interrupt-control");
      const providerSessionId = ProviderSessionId.make("session:exact-interrupt-control");
      const providerThread: OrchestrationV2ProviderThread = {
        id: ProviderThreadId.make("provider-thread:exact-interrupt-control"),
        driver,
        providerInstanceId,
        providerSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      const target: PolicyOwnedInterruptTarget = {
        requestId: TurnItemId.make("request:exact-interrupt-control"),
        sourceCommandId: CommandId.make("command:exact-interrupt-control"),
        runId: RunId.make("run:exact-interrupt-control"),
        messageId: MessageId.make("message:exact-interrupt-control"),
        attemptId: RunAttemptId.make("attempt:exact-interrupt-control"),
        providerThreadId: providerThread.id,
        providerTurnId: ProviderTurnId.make("turn:exact-interrupt-control"),
        providerSessionId,
        nativeThreadId: "native-thread",
        nativeTurnId: "native-turn",
        runtimeGeneration: "generation-1",
        policyWork: {
          parentThreadId: ThreadId.make("parent:exact-interrupt-control"),
          parentRunId: RunId.make("parent-run:exact-interrupt-control"),
          taskId: NodeId.make("task:exact-interrupt-control"),
          key: "followup",
          queuedOrdinal: 1,
          commandId: CommandId.make("enqueue:exact-interrupt-control"),
          owner: {
            pluginId: "example/policy",
            domainId: "work",
            kindLocalId: "review",
            kindContractVersion: "1",
            bindingRevision: 1,
            key: "child",
          },
        },
      };
      const nodeId = NodeId.make("node:exact-interrupt-control");
      const context: ProjectionStore.PolicyOwnedInterruptContext = {
        run: {
          id: target.runId,
          threadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: target.providerThreadId,
          userMessageId: target.messageId,
          rootNodeId: nodeId,
          activeAttemptId: target.attemptId,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
          policyWork: target.policyWork,
          delegatedTaskId: target.policyWork.taskId,
        },
        attempt: {
          id: target.attemptId,
          runId: target.runId,
          attemptOrdinal: 1,
          rootNodeId: nodeId,
          providerInstanceId,
          providerThreadId: target.providerThreadId,
          providerTurnId: target.providerTurnId,
          nativeThreadId: target.nativeThreadId,
          reason: "initial",
          status: "running",
          startedAt: now,
          completedAt: null,
        },
        providerThread,
        providerTurn: {
          id: target.providerTurnId,
          providerThreadId: target.providerThreadId,
          nodeId,
          runAttemptId: target.attemptId,
          nativeTurnRef: { driver, nativeId: target.nativeTurnId, strength: "strong" },
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      };
      let current = change !== "missing-marker";
      const nativeCalls: Array<{
        runId: RunId;
        attemptId: RunAttemptId;
        providerTurnId: ProviderTurnId;
        nativeThreadId: string;
        nativeTurnId: string;
      }> = [];
      const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
        instanceId: providerInstanceId,
        driver,
        providerSessionId,
        providerSession: {
          id: providerSessionId,
          driver,
          providerInstanceId,
          status: "running",
          cwd: "/workspace",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          extensionStatuses: [],
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.empty,
        ensureThread: () => Effect.die("unused"),
        resumeThread: () => Effect.die("unused"),
        forkThread: () => Effect.die("unused"),
        startTurn: () => Effect.die("unused"),
        steerTurn: () => Effect.die("unused"),
        interruptTurn: () => Effect.die("Exact delivery must not use generic Stop."),
        respondToRuntimeRequest: () => Effect.die("unused"),
        readThreadSnapshot: () => Effect.die("unused"),
        rollbackThread: () => Effect.die("unused"),
        exactInterrupt: {
          canInterrupt: () => Effect.succeed(true),
          interrupt: (input) =>
            Effect.gen(function* () {
              if (change === "changed-before-native") current = false;
              if (!(yield* input.isCurrent)) return "stale" as const;
              nativeCalls.push({
                runId: input.runId,
                attemptId: input.attemptId,
                providerTurnId: input.providerTurnId,
                nativeThreadId: input.nativeThreadId,
                nativeTurnId: input.nativeTurnId,
              });
              if (change === "timeout")
                return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                  driver,
                  providerThreadId: target.providerThreadId,
                  providerTurnId: target.providerTurnId,
                  timeoutMs: 10,
                });
              return "interrupted" as const;
            }),
        },
      };
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const manager = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const result = yield* Effect.gen(function* () {
        return yield* (yield* ProviderTurnControlService.ProviderTurnControlServiceV2).interruptExact(
          { threadId, target },
        );
      }).pipe(
        Effect.provide(
          Layer.fresh(ProviderTurnControlService.layer).pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(ProjectionStore.ProjectionStoreV2, {
                  ...store,
                  getPolicyOwnedInterruptContext: () =>
                    Effect.succeed(current ? context : undefined),
                  getProviderControlContext: () =>
                    Effect.succeed({
                      ...context,
                      message: undefined,
                      providerTurn: { ...context.providerTurn, status: "interrupted" as const },
                      attempt: { ...context.attempt, status: "interrupted" as const },
                    }),
                }),
                Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, {
                  ...manager,
                  getExactInterruptRuntime: () =>
                    Effect.succeedSome({
                      runtime,
                      generation: change === "new-runtime" ? "generation-2" : "generation-1",
                    }),
                }),
                McpAppModelContext.layerEmpty,
              ),
            ),
          ),
        ),
        Effect.result,
      );
      assert.deepEqual(
        nativeCalls,
        change === "current" || change === "timeout"
          ? [
              {
                runId: target.runId,
                attemptId: target.attemptId,
                providerTurnId: target.providerTurnId,
                nativeThreadId: "native-thread",
                nativeTurnId: "native-turn",
              },
            ]
          : [],
      );
      if (change === "timeout") {
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure") assert.isTrue(result.failure.unresponsive);
      } else {
        assert.equal(result._tag, "Success");
        if (result._tag === "Success")
          assert.equal(result.success, change === "current" ? "interrupted" : "stale");
      }
    }),
  );
});
