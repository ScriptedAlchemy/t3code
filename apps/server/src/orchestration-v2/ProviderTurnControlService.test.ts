import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type ThreadPolicyBinding,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as ContextCoordinator from "../plugins/ContextCoordinator.ts";
import * as ThreadPolicyRegistry from "../plugins/ThreadPolicyRegistry.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { PolicyOwnedInterruptTarget } from "./EffectOutbox.ts";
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

function layerProjectionStore(
  getProviderControlContext: ProjectionStore.ProjectionStoreV2["Service"]["getProviderControlContext"],
  getThread: ProjectionStore.ProjectionStoreV2["Service"]["getThread"] = () =>
    Effect.die("unused getThread"),
) {
  return Layer.succeed(
    ProjectionStore.ProjectionStoreV2,
    ProjectionStore.ProjectionStoreV2.of({
      readEvidenceRecords: () => Effect.die("unused readEvidenceRecords"),
      readEvidenceRecord: () => Effect.die("unused readEvidenceRecord"),
      apply: () => Effect.void,
      getLimitRecoveryCandidates: () => Effect.die("unused getLimitRecoveryCandidates"),
      getLimitRecoveryWakeAt: () => Effect.die("unused getLimitRecoveryWakeAt"),
      getOpenRemoteDelegatedTasks: Effect.die("unused getOpenRemoteDelegatedTasks"),
      getAgentAwarenessSnapshot: () => Effect.die("unused awareness snapshot"),
      getShellSnapshot: () => Effect.die("unused getShellSnapshot"),
      listActiveSubagentThreadIds: () => Effect.die("unused listActiveSubagentThreadIds"),
      countThreads: () => Effect.die("unused countThreads"),
      listActiveShellIndex: () => Effect.die("unused listActiveShellIndex"),
      listActiveThreads: () => Effect.die("unused listActiveThreads"),
      listOlderSettledThreads: () => Effect.die("unused listOlderSettledThreads"),
      readShellSnapshot: () => Effect.die("unused readShellSnapshot"),
      getThreadShell: () => Effect.die("unused getThreadShell"),
      hasProviderThread: () => Effect.die("unused hasProviderThread"),
      getForkSourceRunIds: () => Effect.die("unused getForkSourceRunIds"),
      getThreadTitles: () => Effect.die("unused getThreadTitles"),
      getThreadLinkMetadata: () => Effect.die("unused getThreadLinkMetadata"),
      findGuestShareThreadId: () => Effect.die("unused findGuestShareThreadId"),
      getThread,
      getThreadPolicyHistory: () => Effect.die("unused policy history"),
      assertThreadPolicyRebindAllowed: () => Effect.die("unused policy rebind"),
      assertThreadPolicyWork: () => Effect.die("unused policy work"),
      hasThreadPolicyWorkKey: () => Effect.die("unused policy work key"),
      findThread: () => Effect.die("unused findThread"),
      getSettlementCandidates: () => Effect.die("unused getSettlementCandidates"),
      getThreadsWithPullRequests: () => Effect.die("unused getThreadsWithPullRequests"),
      getThreadWorktreePaths: () => Effect.die("unused getThreadWorktreePaths"),
      getThreadProjection: () => Effect.die("control effects must not load transcript"),
      getTurnStartContext: () => Effect.die("unused"),
      getTurnStartHistory: () => Effect.die("unused"),
      getProviderSwitchHistory: () => Effect.die("unused"),
      getInheritedBackgroundTurnItems: () => Effect.die("unused"),
      getRuntimeRecoveryProjection: () => Effect.die("unused getRuntimeRecoveryProjection"),
      getPlan: () => Effect.die("unused"),
      hasUnpairedRunInterruptRequest: () => Effect.die("unused interrupt read"),
      hasRunInterruptRequest: () => Effect.die("unused stop read"),
      getRunProviderRecords: () => Effect.die("unused run provider read"),
      getRunCardRecords: () => Effect.die("unused run card read"),
      getThreadAttachmentIds: () => Effect.die("Unused attachment lookup"),
      searchThread: () => Effect.die("unused"),
      searchThreadStream: () => Stream.empty,
      getThreadHistoryPage: () => Effect.die("unused"),
      getTimelinePage: () => Effect.die("Unused timeline read"),
      getMessageCount: () => Effect.die("unused message count"),
      getTranscriptByteFloor: () => Effect.die("unused transcript byte floor"),
      hasPendingDelegatedCompletion: () => Effect.die("unused hasPendingDelegatedCompletion"),
      getSubagentCount: () => Effect.die("unused subagent count"),
      getRunCount: () => Effect.die("unused run count"),
      listAppOwnedChildThreadIds: () => Effect.die("unused listAppOwnedChildThreadIds"),
      findAppOwnedTaskThreadId: () => Effect.die("unused findAppOwnedTaskThreadId"),
      readDelegationLinks: () => Effect.die("unused readDelegationLinks"),
      listLiveNestedThreads: () => Effect.die("unused listLiveNestedThreads"),
      getNextTurnItemOrdinal: () => Effect.die("unused ordinal read"),
      getTurnItem: () => Effect.die("unused turn item read"),
      getMessagesById: () => Effect.die("unused getMessagesById"),
      getThreadRecords: () => Effect.die("unused record read"),
      getRuntimeRequest: () => Effect.die("unused getRuntimeRequest"),
      getRunningTurnContext: () => Effect.die("unused getRunningTurnContext"),
      getThreadProviderContext: () => Effect.die("unused getThreadProviderContext"),
      getRuntimeResponseContext: () => Effect.die("unused getRuntimeResponseContext"),
      getPendingNativeUserInputs: () => Effect.die("unused getPendingNativeUserInputs"),
      getProviderControlContext,
      getPolicyOwnedInterruptContext: () => Effect.die("unused exact interrupt read"),
      getCheckpointContext: () => Effect.die("not used"),
      getCheckpointRefresh: () => Effect.die("not used"),
      getCheckpointRollbackContext: () => Effect.die("unused rollback context"),
      getCheckpointCaptureContext: () => Effect.die("not used"),
      getRunMessage: () => Effect.die("not used"),
      getDelegatedChildControls: () => Effect.die("not used"),
      getRun: () => Effect.die("not used"),
      isNodeStored: () => Effect.die("not used"),
      canStartQueuedRun: () => Effect.die("not used"),
      getHeldQueuedRuns: () => Effect.die("not used"),
      getRecoveryThreadIds: () => Effect.die("unused getRecoveryThreadIds"),
      getUnreadableThreadIds: () => Effect.die("unused getUnreadableThreadIds"),
      getThreadSnapshot: () => Effect.die("unused getThreadSnapshot"),
      getThreadSnapshotWindow: () => Effect.die("unused getThreadSnapshotWindow"),
      getPullRequestSnapshot: () => Effect.die("unused getPullRequestSnapshot"),
    }),
  );
}

function layerSessions(
  liveSessionId: ProviderSessionId,
  runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
) {
  return Layer.succeed(
    ProviderSessionManager.ProviderSessionManagerV2,
    ProviderSessionManager.ProviderSessionManagerV2.of({
      shutdown: Effect.void,
      checkCompatible: () => Effect.void,
      open: () => Effect.die("unused open"),
      get: (providerSessionId) =>
        Effect.succeed(providerSessionId === liveSessionId ? Option.some(runtime) : Option.none()),
      getExactInterruptRuntime: (providerSessionId) =>
        Effect.succeed(
          providerSessionId === liveSessionId
            ? Option.some({ runtime, generation: "test-generation" })
            : Option.none(),
        ),
      isLive: (providerSessionId) => Effect.succeed(providerSessionId === liveSessionId),
      close: () => Effect.void,
      closeInstance: () => Effect.void,
      release: () => Effect.void,
      detach: () => Effect.void,
      otherWorkingThreads: () => Effect.succeed([]),
      releaseUnlessBusy: () => Effect.succeed(true),
      forgetLoadedProviderThread: () => Effect.void,
      subscribePromptSuggestion: () => Stream.empty,
    }),
  );
}

it.effect(
  "interrupts the historical session only for the exact committed restart replacement",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:restart-session");
      const oldSessionId = ProviderSessionId.make("provider-session:restart-session:old");
      const replacementSessionId = ProviderSessionId.make(
        "provider-session:restart-session:replacement",
      );
      const unrelatedSessionId = ProviderSessionId.make(
        "provider-session:restart-session:unrelated",
      );
      const providerThreadId = ProviderThreadId.make("provider-thread:restart-session");
      const providerTurnId = ProviderTurnId.make("provider-turn:restart-session");
      const attemptId = RunAttemptId.make("run-attempt:restart-session");
      const providerThread: OrchestrationV2ProviderThread = {
        id: providerThreadId,
        driver,
        providerInstanceId,
        providerSessionId: replacementSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: {
          driver,
          nativeId: "native-thread:restart-session",
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "not_loaded",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      const projection = yield* Ref.make(
        makeProjection({ now, threadId, providerThread, providerTurnId, attemptId }),
      );
      const interruptedThread = yield* Ref.make<OrchestrationV2ProviderThread | null>(null);
      const providerSession = {
        id: oldSessionId,
        driver,
        providerInstanceId,
        status: "running" as const,
        cwd: "/workspace",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
        instanceId: providerInstanceId,
        driver,
        providerSessionId: oldSessionId,
        providerSession,
        events: Stream.empty,
        ensureThread: () => Effect.die("unused ensureThread"),
        resumeThread: () => Effect.die("unused resumeThread"),
        startTurn: () => Effect.die("unused startTurn"),
        steerTurn: () => Effect.die("unused steerTurn"),
        interruptTurn: ({ providerThread: target }) =>
          Effect.all(
            [
              Ref.set(interruptedThread, target),
              Ref.update(projection, (current) => ({
                ...current,
                providerTurns: current.providerTurns.map((turn) =>
                  turn.id === providerTurnId
                    ? { ...turn, status: "interrupted" as const, completedAt: now }
                    : turn,
                ),
              })),
            ],
            { discard: true },
          ),
        respondToRuntimeRequest: () => Effect.die("unused respondToRuntimeRequest"),
        readThreadSnapshot: () => Effect.die("unused readThreadSnapshot"),
        rollbackThread: () => Effect.die("unused rollbackThread"),
        forkThread: () => Effect.die("unused forkThread"),
      };
      const layerProjection = layerProjectionStore((_threadId, target) =>
        Ref.get(projection).pipe(
          Effect.map((current) => ({
            providerThread: current.providerThreads.find(
              (thread) => thread.id === target.providerThreadId,
            ),
            providerTurn: current.providerTurns.find((turn) => turn.id === target.providerTurnId),
            attempt: current.attempts.find((attempt) => attempt.id === target.attemptId),
            message: undefined,
            run: undefined,
          })),
        ),
      );
      const layerSessionManager = layerSessions(oldSessionId, runtime);
      const layerControl = ProviderTurnControlService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerProjection,
            layerSessionManager,
            Layer.mock(EventSink.EventSinkV2)({}),
            McpAppModelContext.layerEmpty,
          ),
        ),
      );

      const [ordinaryInterrupt, unrelatedRestart] = yield* Effect.gen(function* () {
        const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
        const ordinary = yield* Effect.exit(
          control.interrupt({
            threadId,
            providerSessionId: oldSessionId,
            providerThreadId,
            providerTurnId,
          }),
        );
        const unrelated = yield* Effect.exit(
          control.interruptAndAwaitTerminal({
            threadId,
            providerSessionId: oldSessionId,
            replacementProviderSessionId: unrelatedSessionId,
            providerThreadId,
            providerTurnId,
            interruptedAttemptId: attemptId,
          }),
        );
        return [ordinary, unrelated] as const;
      }).pipe(Effect.provide(layerControl));

      assert.isTrue(Exit.isFailure(ordinaryInterrupt));
      assert.isTrue(Exit.isFailure(unrelatedRestart));
      assert.isNull(yield* Ref.get(interruptedThread));

      yield* Effect.gen(function* () {
        const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
        yield* control.interruptAndAwaitTerminal({
          threadId,
          providerSessionId: oldSessionId,
          replacementProviderSessionId: replacementSessionId,
          providerThreadId,
          providerTurnId,
          interruptedAttemptId: attemptId,
        });
      }).pipe(Effect.provide(layerControl));

      const interrupted = yield* Ref.get(interruptedThread);
      assert.isNotNull(interrupted);
      assert.equal(interrupted?.providerSessionId, oldSessionId);
      assert.equal(interrupted?.id, providerThreadId);
      assert.equal(interrupted?.nativeThreadRef?.nativeId, "native-thread:restart-session");
    }),
);

it.effect("steers a running turn with its sender and the thread's MCP app model context", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:steer-app-context");
    const sessionId = ProviderSessionId.make("provider-session:steer-app-context");
    const providerTurnId = ProviderTurnId.make("provider-turn:steer-app-context");
    const attemptId = RunAttemptId.make("run-attempt:steer-app-context");
    const providerThread = {
      id: ProviderThreadId.make("provider-thread:steer-app-context"),
      driver,
      providerInstanceId,
      providerSessionId: sessionId,
    } as OrchestrationV2ProviderThread;
    const projection = makeProjection({ now, threadId, providerThread, providerTurnId, attemptId });
    const steered: Array<ProviderAdapter.ProviderAdapterV2SteerInput> = [];
    const runtime = {
      instanceId: providerInstanceId,
      driver,
      providerSessionId: sessionId,
      steerTurn: (input: ProviderAdapter.ProviderAdapterV2SteerInput) =>
        Effect.sync(() => void steered.push(input)),
    } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
    const layerControl = ProviderTurnControlService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerProjectionStore(
            () =>
              Effect.succeed({
                providerThread,
                providerTurn: projection.providerTurns[0],
                attempt: projection.attempts[0],
                message: {
                  id: MessageId.make("message:steer-app-context"),
                  text: "What did the app report?",
                  attachments: [],
                  createdBy: "agent",
                  creationSource: "mcp",
                  senderThreadId: ThreadId.make("thread:steer-sender"),
                } as unknown as NonNullable<
                  ProjectionStore.ProjectionProviderControlContext["message"]
                >,
                run: {
                  id: RunId.make("run:steer-app-context"),
                  status: "running",
                  activeAttemptId: attemptId,
                } as OrchestrationV2Run,
              }),
            () => Effect.succeed(projection.thread),
          ),
          layerSessions(sessionId, runtime),
          Layer.mock(EventSink.EventSinkV2)({}),
          Layer.mock(McpAppModelContext.McpAppModelContext)({
            forThread: () =>
              Effect.succeed([
                {
                  itemId: "turn-item:call-1",
                  server: "tools",
                  tool: "picker",
                  text: "Pressed: blue",
                  updatedAt: "2026-11-23T14:02:17.000Z",
                },
              ]),
          }),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
      yield* control.steer({
        threadId,
        providerSessionId: sessionId,
        providerThreadId: providerThread.id,
        providerTurnId,
        messageId: MessageId.make("message:steer-app-context"),
      });
    }).pipe(Effect.provide(layerControl));

    assert.equal(steered.length, 1);
    assert.equal(
      steered[0]!.message.text,
      '[T3 Code: the agent in T3 thread "thread:steer-sender" sent this message, not the user.]\n\nWhat did the app report?',
    );
    assert.deepEqual("appContext" in steered[0]! ? steered[0].appContext : undefined, [
      {
        key: "mcp_app_turn-item_call-1",
        text: "Pressed: blue",
        updatedAt: "2026-11-23T14:02:17.000Z",
      },
    ]);
  }),
);

it.effect.each([
  "ready",
  "required-source",
  "project-moved",
  "thread-deleted",
  "message-edited",
  "sender-replaced",
  "attempt-replaced",
  "provider-rebound",
  "full-turn",
  "budget-exhausted",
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
    const projection = makeProjection({ now, threadId, providerThread, providerTurnId, attemptId });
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
      ready: Effect.void,
      finish: Effect.void,
      resolveDistributionDefault: Effect.die("Unexpected distribution default resolution."),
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
    const steered: ProviderAdapter.ProviderAdapterV2SteerInput[] = [];
    const runtime = {
      instanceId: providerInstanceId,
      driver,
      providerSessionId: sessionId,
      steerTurn: (input: ProviderAdapter.ProviderAdapterV2SteerInput) =>
        Effect.sync(() => void steered.push(input)),
    } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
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
                run: { ...current.run!, activeAttemptId: RunAttemptId.make("attempt:replacement") },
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
            case "budget-exhausted":
              current = { ...current, providerTurn: fullTurn };
              break;
            case "scope-read-failed":
              failScopeRead = true;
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
          if (
            (typeof input.budgetBytes === "number"
              ? input.budgetBytes
              : yield* input.budgetBytes) === 0
          )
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
    const layerControl = ProviderTurnControlService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerProjectionStore(
            () => Effect.succeed(current),
            () => (failScopeRead ? Effect.die("Scope read failed.") : Effect.succeed(thread)),
          ),
          layerSessions(sessionId, runtime),
          Layer.mock(EventSink.EventSinkV2)({}),
          Layer.mock(McpAppModelContext.McpAppModelContext)({
            forThread: () => Effect.succeed([]),
          }),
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
    const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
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
        capabilities: CodexProviderCapabilitiesV2,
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
    const result = yield* Effect.gen(function* () {
      return yield* (yield* ProviderTurnControlService.ProviderTurnControlServiceV2).interruptExact(
        { threadId, target },
      );
    }).pipe(
      Effect.provide(
        ProviderTurnControlService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getPolicyOwnedInterruptContext: () => Effect.succeed(current ? context : undefined),
                getProviderControlContext: () =>
                  Effect.succeed({
                    ...context,
                    message: undefined,
                    providerTurn: { ...context.providerTurn, status: "interrupted" as const },
                    attempt: { ...context.attempt, status: "interrupted" as const },
                  }),
              }),
              Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
                getExactInterruptRuntime: () =>
                  Effect.succeedSome({
                    runtime,
                    generation: change === "new-runtime" ? "generation-2" : "generation-1",
                  }),
              }),
              Layer.mock(EventSink.EventSinkV2)({ latestSequence: () => Effect.succeed(0) }),
              Layer.mock(McpAppModelContext.McpAppModelContext)({}),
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
