import * as FileSystem from "effect/FileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ComposerContextId,
  EnvironmentId,
  ProjectFactId,
  ProjectKnowledgeError,
  ServerSettingsError,
  type ProjectKnowledgeDelivery,
} from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { claudeProvider, disabledLayer, makeFixture } from "../pstack/PstackPack.testkit.ts";
import * as ServerSettings from "../serverSettings.ts";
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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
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
import * as ProjectKnowledge from "../project/knowledge/ProjectKnowledge.ts";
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
      findThreadIdByNativeThreadId: () => Effect.die("unused findThreadIdByNativeThreadId"),
      findOwnedNativeThreadIds: () => Effect.die("unused findOwnedNativeThreadIds"),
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
        Layer.provide(Layer.mock(ProjectKnowledge.ProjectKnowledge)({})),
        Layer.provide(disabledLayer),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mergeAll(
            layerProjection,
            layerSessionManager,
            Layer.mock(EventSink.EventSinkV2)({ latestSequence: () => Effect.succeed(0) }),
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

it.effect.each([
  true,
  false,
  "agent-authored",
  "local-peer",
  "linked-peer",
  "notification",
  "delegated-completion",
  "no-mention",
  "plain-name",
  "record-only",
  "project-disabled",
  "pack-failure",
  "settings-failure",
] as const)("steer consumes pstack before native projection, enabled=%s", (mode) =>
  Effect.gen(function* () {
    const enabled = mode !== false;
    const authoredByUser = !["agent-authored", "local-peer", "linked-peer"].includes(String(mode));
    const shouldExpand =
      enabled &&
      authoredByUser &&
      mode !== "notification" &&
      mode !== "delegated-completion" &&
      mode !== "no-mention" &&
      mode !== "plain-name";
    const fixture = yield* makeFixture(
      [claudeProvider],
      mode === "settings-failure"
        ? Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.fail(
              new ServerSettingsError({
                operation: "read-file",
                settingsPath: "/fixture/settings.json",
              }),
            ),
          })
        : undefined,
    );
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(`${fixture.stateDir}/pstack`, { recursive: true });
    yield* fs.writeFileString(
      `${fixture.stateDir}/pstack/models.md`,
      "architect runners: claudeAgent/claude-opus-5-5 effort=xhigh fastMode=false",
    );
    if (mode === "pack-failure") yield* fs.remove(fixture.sourceRoot, { recursive: true });
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("pstack-steer");
    const providerSessionId = ProviderSessionId.make("pstack-steer-session");
    const providerThreadId = ProviderThreadId.make("pstack-steer-thread");
    const providerTurnId = ProviderTurnId.make("pstack-steer-turn");
    const messageId = MessageId.make("pstack-steer-message");
    const runId = RunId.make("pstack-steer-run");
    const attemptId = RunAttemptId.make("pstack-steer-attempt");
    const senderThreadId = ThreadId.make("thread:peer-coordinator");
    const linkedSender = {
      environmentId: EnvironmentId.make("environment:peer-coordinator"),
      threadId: senderThreadId,
      title: "Peer coordinator",
    };
    const providerThread: OrchestrationV2ProviderThread = {
      id: providerThreadId,
      driver,
      providerInstanceId,
      providerSessionId,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "not_loaded",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    };
    const projection = makeProjection({
      now,
      threadId,
      providerThread,
      providerTurnId,
      attemptId,
    });
    const record = {
      version: 1 as const,
      kind: "skill" as const,
      contextId: ComposerContextId.make("pstack-steer"),
      name: "pstack:architect",
      label: "architect",
    };
    const native = {
      ...record,
      contextId: ComposerContextId.make("native-steer"),
      name: "native:review",
      label: "review",
    };
    const received: string[] = [];
    const receivedMessages: ProviderAdapter.ProviderAdapterV2TurnMessage[] = [];
    let threadReads = 0;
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
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
      events: Stream.empty,
      ensureThread: () => Effect.die("unused ensureThread"),
      resumeThread: () => Effect.die("unused resumeThread"),
      startTurn: () => Effect.die("unused startTurn"),
      steerTurn: (input) =>
        Effect.sync(() => {
          received.push(input.message.text);
          receivedMessages.push(input.message);
        }),
      interruptTurn: () => Effect.die("unused interruptTurn"),
      respondToRuntimeRequest: () => Effect.die("unused respondToRuntimeRequest"),
      readThreadSnapshot: () => Effect.die("unused readThreadSnapshot"),
      rollbackThread: () => Effect.die("unused rollbackThread"),
      forkThread: () => Effect.die("unused forkThread"),
    };
    const layers = ProviderTurnControlService.layer.pipe(
      Layer.provide(Layer.mock(ProjectKnowledge.ProjectKnowledge)({})),
      Layer.provide(McpAppModelContext.layerEmpty),
      Layer.provide(
        Layer.mergeAll(
          fixture.layer,
          fixture.settingsLayer,
          Layer.mock(EventSink.EventSinkV2)({}),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThread: () =>
              Effect.sync(() => {
                threadReads += 1;
                return projection.thread;
              }),
            getThreadRecords: () =>
              Effect.succeed({
                ...projection,
                runs: [
                  {
                    id: runId,
                    threadId,
                    ordinal: 1,
                    providerInstanceId,
                    modelSelection,
                    providerThreadId,
                    userMessageId: messageId,
                    rootNodeId: null,
                    activeAttemptId: attemptId,
                    status: "running" as const,
                    requestedAt: now,
                    startedAt: now,
                    completedAt: null,
                    checkpointId: null,
                    contextHandoffId: null,
                    delegatedCompletion: {
                      disposition: "open" as const,
                      nextGeneration: 2,
                      delivery: { messageId, generation: 1, taskIds: [NodeId.make("child")] },
                    },
                  },
                ],
              }),
            getProviderControlContext: () =>
              Effect.succeed({
                providerThread,
                providerTurn: projection.providerTurns[0],
                attempt: undefined,
                run: { id: runId } as OrchestrationV2ThreadProjection["runs"][number],
                message: {
                  id: messageId,
                  text:
                    mode === "plain-name"
                      ? `Discuss pstack:architect ${formatComposerContextReference(native)}`
                      : mode === "no-mention"
                        ? `Refine ${formatComposerContextReference(native)}`
                        : `${mode === "record-only" ? "" : "Result mentions $pstack:architect then "}${formatComposerContextReference(record)} refine ${formatComposerContextReference(native)}`,
                  context: {
                    version: 1,
                    records:
                      mode === "no-mention" || mode === "plain-name" ? [native] : [record, native],
                  },
                  ...(mode === "notification"
                    ? {
                        notification: {
                          source: { kind: "command" },
                          outcome: "completed",
                          summary: "Task finished",
                        },
                      }
                    : {}),
                  ...(mode === "delegated-completion"
                    ? {
                        delegatedCompletion: {
                          parentRunId: runId,
                          generation: 1,
                          taskIds: [NodeId.make("child")],
                        },
                      }
                    : {}),
                  attachments: [],
                  createdBy: authoredByUser ? "user" : "agent",
                  creationSource: authoredByUser ? "web" : "mcp",
                  ...(mode === "local-peer" ? { senderThreadId } : {}),
                  ...(mode === "linked-peer" ? { linkedSender } : {}),
                } as unknown as OrchestrationV2ThreadProjection["messages"][number],
              }),
          }),
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
            get: () => Effect.succeedSome(runtime),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      if (mode !== "settings-failure")
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          pstackEnabled: enabled,
          ...(mode === "project-disabled"
            ? {
                projectSettingsOverrides: {
                  [projection.thread.projectId]: {
                    providerInstances: { [claudeProvider.instanceId]: { enabled: false } },
                  },
                },
              }
            : {}),
        });
      yield* (yield* ProviderTurnControlService.ProviderTurnControlServiceV2).steer({
        threadId,
        providerSessionId,
        providerThreadId,
        providerTurnId,
        messageId,
      });
    }).pipe(Effect.provide(Layer.merge(layers, fixture.settingsLayer)));
    const locates = mode === "plain-name";
    // Thread policy pins the thread when steering starts and checks it again at the boundary.
    const policyReads = 2;
    assert.equal(
      threadReads,
      policyReads + (shouldExpand || locates || mode === "local-peer" ? 1 : 0),
    );
    assert.lengthOf(received, 1);
    assert.include(received[0]!, "native:review");
    if (mode === "local-peer" || mode === "linked-peer") {
      assert.include(received[0]!, senderThreadId);
      assert.include(received[0]!, "agent");
      if (mode === "linked-peer") {
        assert.include(received[0]!, linkedSender.environmentId);
        assert.deepEqual(receivedMessages[0]!.linkedSender, linkedSender);
      } else {
        assert.equal(receivedMessages[0]!.senderThreadId, senderThreadId);
      }
    }
    if (mode === "pack-failure" || mode === "settings-failure") {
      assert.include(received[0]!, "pstack is unavailable:");
      assert.include(received[0]!, "$pstack:architect");
      assert.notInclude(received[0]!, "<t3_pstack>");
    } else if (shouldExpand) {
      if (mode === "project-disabled")
        assert.include(received[0]!, "Fallback: architect runners seat 1");
      else assert.notInclude(received[0]!, "Fallback:");
      assert.include(received[0]!, "<t3_pstack>");
      assert.notInclude(received[0]!, "$pstack:architect");
    } else if (locates) {
      assert.include(received[0]!, "pstack is built into T3 Code.");
      assert.notInclude(received[0]!, "Resolved roles");
    } else {
      assert.notInclude(received[0]!, "<t3_pstack>");
      if (mode !== "no-mention") assert.include(received[0]!, "pstack:architect");
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  "sent",
  "stale",
  "budget",
  "budget-null-turn-window",
  "uncertain",
  "turn-ended",
  "sent-replaced",
  "uncertain-replaced",
  "uncertain-replaced-legacy",
  "stale-during-history",
  "recovered-history",
  "current-history-budget",
  "delivered-knowledge-budget",
] as const)(
  "delivers selected knowledge through active steering with %s receipt semantics",
  (mode) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("knowledge-steer-thread");
      const projectId = ProjectId.make("knowledge-steer-project");
      const providerSessionId = ProviderSessionId.make("knowledge-steer-session");
      const providerThreadId = ProviderThreadId.make("knowledge-steer-provider-thread");
      const providerTurnId = ProviderTurnId.make("knowledge-steer-turn");
      const attemptId = RunAttemptId.make("knowledge-steer-attempt");
      const messageId = MessageId.make("knowledge-steer-message");
      const runId = RunId.make("knowledge-steer-run");
      const providerThread: OrchestrationV2ProviderThread = {
        id: providerThreadId,
        driver,
        providerInstanceId,
        providerSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: { driver, nativeId: "knowledge-native-thread", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        ...(mode.startsWith("budget")
          ? { contextUsage: { usedTokens: 128_000, maxTokens: 128_000 } }
          : {}),
      };
      const projection = makeProjection({
        now,
        threadId,
        providerThread,
        providerTurnId,
        attemptId,
      });
      const historicalRunId = RunId.make("knowledge-steer-history-run");
      const historicalAttemptId = RunAttemptId.make("knowledge-steer-history-attempt");
      const historicalProviderTurnId = ProviderTurnId.make("knowledge-steer-history-turn");
      const hasLargeHistory = mode === "recovered-history" || mode === "current-history-budget";
      const history: OrchestrationV2ThreadProjection["turnItems"] = hasLargeHistory
        ? [
            {
              id: TurnItemId.make("knowledge-steer-history-item"),
              threadId,
              runId: historicalRunId,
              nodeId: null,
              providerThreadId,
              providerTurnId: historicalProviderTurnId,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "user_message",
              messageId: MessageId.make("knowledge-steer-history-message"),
              inputIntent: "turn_start",
              text: "x".repeat(512_000),
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          ]
        : [];
      const record = {
        version: 1 as const,
        kind: "project-knowledge" as const,
        contextId: ComposerContextId.make("knowledge-steer-context"),
        label: "Testing convention",
        knowledge: {
          environmentId: EnvironmentId.make("knowledge-steer-environment"),
          projectId,
          selections: [
            { kind: "fact" as const, factId: ProjectFactId.make("test-runner"), revision: 1 },
          ],
          maxBytes: 48000,
        },
      };
      const receipts: ProjectKnowledgeDelivery[] = [];
      const received: string[] = [];
      let resolved = 0;
      let completed = false;
      let replaced = false;
      let sourceChanged = false;
      const historyStarted = yield* Deferred.make<void>();
      const releaseHistory = yield* Deferred.make<void>();
      const uncertain = mode.startsWith("uncertain");
      const layers = ProviderTurnControlService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            disabledLayer,
            McpAppModelContext.layerEmpty,
            ServerSettings.layerTest(),
            Layer.mock(EventSink.EventSinkV2)({}),
            Layer.mock(ProjectKnowledge.ProjectKnowledge)({
              nativeDeliveryEstimate: (target) =>
                Effect.sync(() => {
                  assert.deepEqual(target, {
                    projectId,
                    threadId,
                    providerInstanceId,
                    providerThreadId,
                    nativeThreadId: "knowledge-native-thread",
                  });
                  return mode === "delivered-knowledge-budget" ? 150_000 : 0;
                }),
              resolveForTurn: (context) =>
                Effect.suspend(() => {
                  resolved += 1;
                  if ((resolved > 1 && mode === "stale") || sourceChanged) {
                    return Effect.fail(
                      new ProjectKnowledgeError({ reason: "stale_context", projectId }),
                    );
                  }
                  if (resolved > 1 && mode === "turn-ended") completed = true;
                  return Effect.succeed({
                    context,
                    text: "Use the project-selected test runner.",
                    byteLength: 37,
                  });
                }),
              readDeliveryState: (target) =>
                Effect.sync(() => {
                  const matching = receipts.filter(
                    (receipt) =>
                      receipt.messageId === target.messageId &&
                      receipt.providerInstanceId === target.providerInstanceId &&
                      (target.scope === "attempt"
                        ? receipt.attemptId === target.attemptId &&
                          (receipt.providerThreadId === undefined ||
                            receipt.providerThreadId === target.providerThreadId)
                        : receipt.providerThreadId === target.providerThreadId &&
                          receipt.nativeThreadId === target.nativeThreadId &&
                          (receipt.nativeThreadId != null ||
                            receipt.attemptId === target.attemptId)),
                  );
                  return {
                    sent: matching.some((receipt) => receipt.status === "sent"),
                    sentThisAttempt: matching.some(
                      (receipt) =>
                        receipt.status === "sent" && receipt.attemptId === target.attemptId,
                    ),
                    uncertain: matching.some(
                      (receipt) => receipt.status === "prepared" || receipt.status === "uncertain",
                    ),
                  };
                }),
              recordDelivery: (receipt) =>
                Effect.sync(() => {
                  const index = receipts.findIndex(
                    (existing) =>
                      existing.attemptId === receipt.attemptId &&
                      existing.messageId === receipt.messageId,
                  );
                  if (index < 0) receipts.push(receipt);
                  else receipts[index] = receipt;
                }),
            }),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThread: () => Effect.succeed({ ...projection.thread, projectId }),
              getThreadRecords: () =>
                Effect.succeed({
                  ...projection,
                  attempts: [
                    ...projection.attempts,
                    {
                      ...projection.attempts[0]!,
                      id: historicalAttemptId,
                      runId: historicalRunId,
                      providerTurnId: historicalProviderTurnId,
                      nativeThreadId:
                        mode === "recovered-history"
                          ? "old-native-thread"
                          : "knowledge-native-thread",
                    },
                  ],
                  providerTurns: [
                    ...projection.providerTurns,
                    {
                      ...projection.providerTurns[0]!,
                      id: historicalProviderTurnId,
                      runAttemptId: historicalAttemptId,
                    },
                  ],
                }),
              getTurnStartHistory: () =>
                mode === "stale-during-history"
                  ? Deferred.succeed(historyStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseHistory)),
                      Effect.as([]),
                    )
                  : Effect.succeed(history),
              getProviderControlContext: (_threadId, input) =>
                Effect.succeed({
                  providerThread: replaced
                    ? {
                        ...providerThread,
                        nativeThreadRef: {
                          driver,
                          nativeId: "replacement-native-thread",
                          strength: "strong",
                        },
                      }
                    : providerThread,
                  providerTurn: {
                    ...projection.providerTurns[0]!,
                    status: completed ? "completed" : "running",
                    ...(mode === "budget-null-turn-window"
                      ? {
                          tokenUsage: {
                            usedTokens: 128_000,
                            maxTokens: null,
                            updatedAt: DateTime.formatIso(now),
                          },
                        }
                      : {}),
                  },
                  attempt:
                    input.attemptId === undefined
                      ? undefined
                      : {
                          ...projection.attempts[0]!,
                          id: attemptId,
                          runId,
                          ...(mode === "uncertain-replaced-legacy"
                            ? {}
                            : { nativeThreadId: "knowledge-native-thread" }),
                        },
                  run: replaced
                    ? undefined
                    : {
                        ...projection.runs[0]!,
                        id: runId,
                        activeAttemptId: attemptId,
                        providerInstanceId,
                        modelSelection,
                      },
                  message: {
                    id: input.messageId!,
                    threadId,
                    runId,
                    nodeId: null,
                    role: "user",
                    streaming: false,
                    createdAt: now,
                    updatedAt: now,
                    text: `Follow this decision: ${formatComposerContextReference(record)}`,
                    context: { version: 1, records: [record] },
                    attachments: [],
                    createdBy: "user",
                    creationSource: "web",
                  } satisfies OrchestrationV2ThreadProjection["messages"][number],
                }),
            }),
            Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
              get: () =>
                Effect.succeedSome({
                  driver,
                  instanceId: providerInstanceId,
                  providerSessionId,
                  providerSession: {
                    id: providerSessionId,
                    driver,
                    providerInstanceId,
                    status: "running",
                    cwd: "/workspace",
                    model: modelSelection.model,
                    capabilities: CodexProviderCapabilitiesV2,
                    createdAt: now,
                    updatedAt: now,
                    lastError: null,
                  },
                  events: Stream.empty,
                  ensureThread: () => Effect.die("unused ensureThread"),
                  resumeThread: () => Effect.die("unused resumeThread"),
                  startTurn: () => Effect.die("unused startTurn"),
                  interruptTurn: () => Effect.die("unused interruptTurn"),
                  respondToRuntimeRequest: () => Effect.die("unused respondToRuntimeRequest"),
                  readThreadSnapshot: () => Effect.die("unused readThreadSnapshot"),
                  rollbackThread: () => Effect.die("unused rollbackThread"),
                  forkThread: () => Effect.die("unused forkThread"),
                  getModelContextWindow: () =>
                    mode === "delivered-knowledge-budget" ? 200_000 : undefined,
                  steerTurn: (input: ProviderAdapter.ProviderAdapterV2SteerInput) =>
                    Effect.suspend(() => {
                      received.push(input.message.text);
                      if (uncertain) completed = true;
                      return uncertain
                        ? Effect.fail(
                            new ProviderAdapter.ProviderAdapterSteerRunError({
                              driver,
                              providerThreadId,
                              providerTurnId,
                            }),
                          )
                        : Effect.void;
                    }),
                } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime),
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
        const input = { threadId, providerSessionId, providerThreadId, providerTurnId, messageId };
        const first = yield* mode === "stale-during-history"
          ? Effect.gen(function* () {
              const sending = yield* control.steer(input).pipe(Effect.result, Effect.forkChild);
              yield* Deferred.await(historyStarted);
              sourceChanged = true;
              yield* Deferred.succeed(releaseHistory, undefined);
              return yield* Fiber.join(sending);
            })
          : control.steer(input).pipe(Effect.result);
        if (mode.includes("replaced")) {
          assert.equal(first._tag, uncertain ? "Failure" : "Success");
          completed = true;
          replaced = true;
          if (mode === "uncertain-replaced-legacy") {
            const { providerThreadId: _destination, ...legacyReceipt } = receipts[0]!;
            receipts[0] = { ...legacyReceipt, nativeThreadId: null };
          }
          const retried = yield* control.steer(input).pipe(Effect.result);
          if (uncertain) {
            assert.equal(retried._tag, "Failure");
            if (retried._tag === "Failure") assert.notEqual(retried.failure.turnCompleted, true);
          } else {
            assert.equal(retried._tag, "Success");
          }
          assert.lengthOf(received, 1);
          return;
        }
        if (mode === "recovered-history") {
          assert.equal(first._tag, "Success");
          assert.lengthOf(received, 1);
          assert.equal(receipts[0]?.status, "sent");
          assert.include(received[0]!, "Use the project-selected test runner.");
        } else if (mode === "sent") {
          assert.equal(first._tag, "Success");
          completed = true;
          yield* control.steer(input);
          completed = false;
          yield* control.steer({ ...input, messageId: MessageId.make("knowledge-steer-followup") });
          assert.lengthOf(received, 2);
          assert.lengthOf(receipts, 2);
          assert.isTrue(receipts.every((receipt) => receipt.status === "sent"));
          assert.isTrue(
            received.every((text) => text.includes("Use the project-selected test runner.")),
          );
          assert.isTrue(
            received.every((text) => !text.includes("Selected project knowledge is unavailable")),
          );
        } else if (mode === "uncertain") {
          assert.equal(first._tag, "Failure");
          assert.equal((yield* control.steer(input).pipe(Effect.result))._tag, "Failure");
          assert.lengthOf(received, 1);
          assert.equal(receipts[0]?.status, "uncertain");
        } else {
          assert.equal(first._tag, "Failure");
          assert.lengthOf(received, 0);
          assert.equal(receipts[0]?.status, "failed");
        }
      }).pipe(Effect.provide(layers));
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
            () =>
              Effect.succeed({
                ...projection.thread,
                lineage: {
                  ...projection.thread.lineage,
                  relationshipToParent: "subagent",
                  parentThreadId: ThreadId.make("thread:steer-sender"),
                },
              }),
          ),
          layerSessions(sessionId, runtime),
          Layer.mock(EventSink.EventSinkV2)({}),
          Layer.mock(ProjectKnowledge.ProjectKnowledge)({}),
          ServerSettings.layerTest(),
          disabledLayer,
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
    assert.include(
      steered[0]!.message.text,
      '[T3 message source: agent (thread "thread:steer-sender")]',
    );
    assert.include(steered[0]!.message.text, "Your parent agent assigned this work to you.");
    assert.isTrue(steered[0]!.message.text.endsWith("What did the app report?"));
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
    let current: ProjectionStore.ProjectionProviderControlContext = {
      providerThread,
      providerTurn: projection.providerTurns[0],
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
          Layer.mock(ProjectKnowledge.ProjectKnowledge)({}),
          ServerSettings.layerTest(),
          disabledLayer,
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
              Layer.mock(ProjectKnowledge.ProjectKnowledge)({}),
              ServerSettings.layerTest(),
              disabledLayer,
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
      if (result._tag === "Failure")
        assert.isTrue("unresponsive" in result.failure && result.failure.unresponsive);
    } else {
      assert.equal(result._tag, "Success");
      if (result._tag === "Success")
        assert.equal(result.success, change === "current" ? "interrupted" : "stale");
    }
  }),
);
