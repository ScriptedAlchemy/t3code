import {
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  TurnItemId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2TurnItem,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  FIXTURE_PROVIDER_EVIDENCE_PREFIX,
  FixtureProviderEvidence,
} from "./conformanceEvidence.ts";
import { LOST_START_ACK, type ConformanceDeliveryFault } from "./conformanceFaults.ts";
import { fixtureDriverKind as driver } from "./identity.ts";

const capabilities = {
  runtimePolicy: { enforcement: "client-boundary" },
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: false,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: false,
    supportsActiveSteering: true,
    activeSteeringAcceptsAttachments: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: false,
    streamsReasoning: false,
    streamsToolOutput: false,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: false,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: false,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: false,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: false,
    approvalCallbacksAreLiveOnly: false,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: false,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: false,
    supportsDeltaHandoff: false,
    supportsFullThreadHandoff: false,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: false,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "strong",
    nativeItemIds: "strong",
    nativeRequestIds: "none",
  },
} satisfies OrchestrationV2ProviderCapabilities;

const encodeEvidence = Schema.encodeEffect(FixtureProviderEvidence);

interface ActiveTurn {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly turn: OrchestrationV2ProviderTurn;
  itemOrdinal: number;
}

export const makeConformanceAdapter = (
  instanceId: ProviderInstanceId,
  recordDeliveryFault: (
    value: ConformanceDeliveryFault,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>,
): ProviderAdapter.ProviderAdapterV2["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(capabilities),
  planSelectionTransition: ({ target }) =>
    Effect.succeed(
      target.instanceId === instanceId
        ? { type: "apply_on_next_turn" as const }
        : { type: "reject" as const, reason: "The fixture cannot switch provider instances." },
    ),
  openSession: Effect.fn("FixtureAdapter.openSession")(function* (
    opened: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
  ) {
    if (
      opened.runtimePolicy.cwd === null ||
      opened.modelSelection.instanceId !== instanceId ||
      opened.initialNativeThreadId !== undefined ||
      opened.resumeFromSession !== undefined
    )
      return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
        driver,
        providerSessionId: opened.providerSessionId,
      });
    const now = yield* DateTime.now;
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    const lock = yield* Semaphore.make(1);
    const messages = new Map<MessageId, OrchestrationV2ConversationMessage>();
    let thread: OrchestrationV2ProviderThread | undefined;
    let active: ActiveTurn | undefined;
    let closed = false;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closed = true;
        active = undefined;
        thread = undefined;
        messages.clear();
      }).pipe(Effect.andThen(Queue.shutdown(events))),
    );
    const assertOpen = Effect.suspend(() =>
      closed
        ? Effect.fail(new ProviderAdapter.ProviderAdapterSessionStoppedError({ driver }))
        : Effect.void,
    );
    const useSession = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
      lock.withPermits(1)(assertOpen.pipe(Effect.andThen(operation)));
    const ownsThread = (candidate: OrchestrationV2ProviderThread) =>
      thread !== undefined &&
      candidate.id === thread.id &&
      candidate.providerInstanceId === instanceId &&
      candidate.providerSessionId === opened.providerSessionId &&
      candidate.appThreadId === opened.threadId;
    const matchesTurn = (input: ProviderAdapter.ProviderAdapterV2InterruptInput) =>
      active !== undefined &&
      ownsThread(input.providerThread) &&
      input.providerTurnId === active.turn.id;
    const matchesExact = (
      input: Omit<ProviderAdapter.ProviderAdapterV2ExactInterruptInput, "isCurrent">,
    ) =>
      matchesTurn(input) &&
      active?.input.threadId === input.threadId &&
      active.input.runId === input.runId &&
      active.input.attemptId === input.attemptId &&
      active.turn.nativeTurnRef?.nativeId === input.nativeTurnId &&
      thread?.nativeThreadRef?.nativeId === input.nativeThreadId;
    const emit = (event: ProviderAdapter.ProviderAdapterV2Event) =>
      Queue.offer(events, event).pipe(Effect.asVoid);
    const reply = Effect.fn("FixtureAdapter.reply")(function* (
      execution: ActiveTurn,
      phase: typeof FixtureProviderEvidence.Type.phase,
      message: ProviderAdapter.ProviderAdapterV2TurnMessage,
      appContext: ProviderAdapter.ProviderAdapterV2TurnInput["appContext"],
      acknowledge = true,
    ) {
      const timestamp = yield* DateTime.now;
      const { input, turn } = execution;
      const text = yield* encodeEvidence({
        phase,
        instanceId,
        sessionId: opened.providerSessionId,
        threadId: input.threadId,
        runId: input.runId,
        providerTurnId: turn.id,
        messageId: message.messageId,
        messageText: message.text,
        appContext: appContext ?? [],
      }).pipe(
        Effect.map((encoded) => `${FIXTURE_PROVIDER_EVIDENCE_PREFIX}${encoded}`),
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: "The conformance evidence could not be encoded",
              cause,
            }),
        ),
      );
      const nativeId = `${turn.id}:reply:${message.messageId}`;
      const nodeId = NodeId.make(`node:${nativeId}`);
      const replyId = MessageId.make(`message:${nativeId}`);
      const nativeItemRef = { driver, nativeId, strength: "strong" as const };
      messages.set(message.messageId, {
        id: message.messageId,
        threadId: input.threadId,
        runId: input.runId,
        nodeId: input.rootNodeId,
        role: "user",
        text: message.text,
        attachments: message.attachments,
        createdBy: message.createdBy,
        creationSource: message.creationSource,
        ...(message.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: message.scheduledTaskId }),
        ...(message.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
        streaming: false,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      const assistant: OrchestrationV2ConversationMessage = {
        id: replyId,
        threadId: input.threadId,
        runId: input.runId,
        nodeId,
        role: "assistant",
        text,
        attachments: [],
        createdBy: "agent",
        creationSource: "provider",
        streaming: false,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      messages.set(replyId, assistant);
      if (!acknowledge) return;
      yield* emit({
        type: "node.updated",
        driver,
        node: {
          id: nodeId,
          threadId: input.threadId,
          runId: input.runId,
          parentNodeId: input.rootNodeId,
          rootNodeId: input.rootNodeId,
          kind: "assistant_message",
          status: "completed",
          countsForRun: false,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          nativeItemRef,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: timestamp,
          completedAt: timestamp,
        },
      });
      yield* emit({
        type: "turn_item.updated",
        driver,
        turnItem: {
          id: TurnItemId.make(`item:${nativeId}`),
          threadId: input.threadId,
          runId: input.runId,
          nodeId,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          nativeItemRef,
          parentItemId: null,
          ordinal: ++execution.itemOrdinal,
          status: "completed",
          title: null,
          startedAt: timestamp,
          completedAt: timestamp,
          updatedAt: timestamp,
          type: "assistant_message",
          messageId: replyId,
          text,
          streaming: false,
        },
      });
      yield* emit({ type: "message.updated", driver, message: assistant });
    });
    const followWork = Effect.fn("FixtureAdapter.followWork")(function* (
      execution: ActiveTurn,
      message: ProviderAdapter.ProviderAdapterV2TurnMessage,
    ) {
      const stage = /\[fixture:follow:(file|diff|command)\]$/.exec(message.text.trimEnd())?.[1];
      if (stage === undefined) return;
      const timestamp = yield* DateTime.now;
      const { input, turn } = execution;
      const nativeId = `${turn.id}:follow:${message.messageId}`;
      const nodeId = NodeId.make(`node:${nativeId}`);
      const nativeItemRef = { driver, nativeId, strength: "strong" as const };
      const base = {
        id: TurnItemId.make(`item:${nativeId}`),
        threadId: input.threadId,
        runId: input.runId,
        nodeId,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        nativeItemRef,
        parentItemId: null,
        ordinal: ++execution.itemOrdinal,
        status: "completed" as const,
        title: null,
        startedAt: timestamp,
        completedAt: timestamp,
        updatedAt: timestamp,
      };
      const turnItem: OrchestrationV2TurnItem =
        stage === "file"
          ? {
              ...base,
              type: "file_search",
              pattern: "FOLLOW_FILE_BEFORE",
              results: [{ fileName: "src/follow.ts", line: 2, preview: "FOLLOW_FILE_BEFORE" }],
            }
          : stage === "diff"
            ? {
                ...base,
                type: "file_change",
                fileName: "src/follow.ts",
                additions: 1,
                deletions: 1,
                diffStr:
                  "diff --git a/src/follow.ts b/src/follow.ts\n--- a/src/follow.ts\n+++ b/src/follow.ts\n@@ -1,2 +1,2 @@\n // Packaged Follow fixture\n-export const value = 'FOLLOW_FILE_BEFORE';\n+export const value = 'FOLLOW_DIFF_AFTER';\n",
                changes: [{ operation: "modify", path: "src/follow.ts" }],
              }
            : {
                ...base,
                type: "command_execution",
                input: "printf '%s%s\\n' FOLLOW_COMMAND_ OUTPUT",
                output: "FOLLOW_COMMAND_OUTPUT\n",
                exitCode: 0,
              };
      yield* emit({
        type: "node.updated",
        driver,
        node: {
          id: nodeId,
          threadId: input.threadId,
          runId: input.runId,
          parentNodeId: input.rootNodeId,
          rootNodeId: input.rootNodeId,
          kind: "tool_call",
          status: "completed",
          countsForRun: false,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          nativeItemRef,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: timestamp,
          completedAt: timestamp,
        },
      });
      yield* emit({ type: "turn_item.updated", driver, turnItem });
    });
    const finish = Effect.fn("FixtureAdapter.finish")(function* (
      execution: ActiveTurn,
      status: "completed" | "interrupted",
    ) {
      const completedAt = yield* DateTime.now;
      active = undefined;
      yield* emit({
        type: "provider_turn.updated",
        driver,
        threadId: execution.input.threadId,
        providerTurn: { ...execution.turn, status, completedAt },
      });
      if (thread !== undefined) {
        thread = { ...thread, status: "idle", updatedAt: completedAt };
        yield* emit({ type: "provider_thread.updated", driver, providerThread: thread });
      }
      yield* emit({
        type: "turn.terminal",
        driver,
        providerThreadId: execution.turn.providerThreadId,
        providerTurnId: execution.turn.id,
        runOrdinal: execution.input.runOrdinal,
        status,
        failure: null,
        threadDisposition: "reusable",
      });
    });
    return {
      instanceId,
      driver,
      providerSessionId: opened.providerSessionId,
      providerSession: {
        id: opened.providerSessionId,
        providerInstanceId: instanceId,
        driver,
        status: "ready",
        cwd: opened.runtimePolicy.cwd,
        model: opened.modelSelection.model,
        capabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
      canResumeAfterRestart: false,
      events: Stream.fromQueue(events),
      hasPendingBackgroundWork: Effect.succeed(false),
      hasPendingBackgroundWorkForThread: () => Effect.succeed(false),
      ensureThread: Effect.fn("FixtureAdapter.ensureThread")(function* (
        input: ProviderAdapter.ProviderAdapterV2EnsureThreadInput,
      ) {
        const existing = input.existingProviderThread;
        if (
          input.threadId !== opened.threadId ||
          input.modelSelection.instanceId !== instanceId ||
          (existing !== undefined && existing.providerInstanceId !== instanceId) ||
          (existing?.appThreadId != null && existing.appThreadId !== input.threadId) ||
          (thread !== undefined && existing !== undefined && existing.id !== thread.id)
        )
          return yield* new ProviderAdapter.ProviderAdapterEnsureThreadError({
            driver,
            threadId: input.threadId,
          });
        if (thread !== undefined) return thread;
        const createdAt = yield* DateTime.now;
        thread = {
          id: existing?.id ?? ProviderThreadId.make(`fixture:${instanceId}:${input.threadId}`),
          driver,
          providerInstanceId: instanceId,
          providerSessionId: opened.providerSessionId,
          appThreadId: input.threadId,
          ownerNodeId: existing?.ownerNodeId ?? null,
          nativeThreadRef: {
            driver,
            nativeId: `fixture:${opened.providerSessionId}:${input.threadId}`,
            strength: "strong",
          },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: existing?.firstRunOrdinal ?? null,
          lastRunOrdinal: existing?.lastRunOrdinal ?? null,
          handoffIds: existing?.handoffIds ?? [],
          forkedFrom: existing?.forkedFrom ?? null,
          createdAt: existing?.createdAt ?? createdAt,
          updatedAt: createdAt,
        };
        return thread;
      }, useSession),
      resumeThread: Effect.fn("FixtureAdapter.resumeThread")(function* ({
        providerThread,
      }: Parameters<ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"]>[0]) {
        if (!ownsThread(providerThread) || thread === undefined)
          return yield* new ProviderAdapter.ProviderAdapterResumeThreadError({
            driver,
            providerSessionId: opened.providerSessionId,
            providerThreadId: providerThread.id,
          });
        return thread;
      }, useSession),
      startTurn: Effect.fn("FixtureAdapter.startTurn")(function* (
        input: ProviderAdapter.ProviderAdapterV2TurnInput,
      ) {
        const loseAcknowledgement = input.message.text.trimEnd().endsWith(LOST_START_ACK);
        const delivery = {
          instanceId,
          sessionId: opened.providerSessionId,
          threadId: input.threadId,
          runId: input.runId,
          attemptId: input.attemptId,
          providerThreadId: input.providerThread.id,
          messageId: input.message.messageId,
          messageText: input.message.text,
          appContext: input.appContext ?? [],
        };
        if (loseAcknowledgement) yield* recordDeliveryFault({ ...delivery, stage: "attempted" });
        if (
          active !== undefined ||
          !ownsThread(input.providerThread) ||
          thread === undefined ||
          input.threadId !== opened.threadId ||
          input.modelSelection.instanceId !== instanceId ||
          input.resume === true
        )
          return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
            driver,
            threadId: input.threadId,
            providerThreadId: input.providerThread.id,
            runId: input.runId,
            refusedBeforePrompt: true,
          });
        const startedAt = yield* DateTime.now;
        const turn: OrchestrationV2ProviderTurn = {
          id: ProviderTurnId.make(`fixture:${opened.providerSessionId}:${input.attemptId}`),
          providerThreadId: thread.id,
          nodeId: input.rootNodeId,
          runAttemptId: input.attemptId,
          nativeTurnRef: { driver, nativeId: `fixture:${input.attemptId}`, strength: "strong" },
          ordinal: input.providerTurnOrdinal,
          status: "running",
          startedAt,
          completedAt: null,
        };
        const execution: ActiveTurn = { input, turn, itemOrdinal: 0 };
        active = execution;
        thread = {
          ...thread,
          status: "active",
          firstRunOrdinal: thread.firstRunOrdinal ?? input.runOrdinal,
          lastRunOrdinal: input.runOrdinal,
          updatedAt: startedAt,
        };
        if (loseAcknowledgement) {
          // Consume the native input before failing, without emitting any acceptance frame.
          yield* reply(execution, "start", input.message, input.appContext, false);
          yield* recordDeliveryFault({
            ...delivery,
            stage: "accepted",
            providerTurnId: turn.id,
          });
          return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
            driver,
            threadId: input.threadId,
            providerThreadId: input.providerThread.id,
            runId: input.runId,
          });
        }
        yield* emit({ type: "provider_thread.updated", driver, providerThread: thread });
        yield* emit({
          type: "provider_turn.updated",
          driver,
          threadId: input.threadId,
          providerTurn: turn,
        });
        yield* reply(execution, "start", input.message, input.appContext);
        yield* followWork(execution, input.message);
        // Earlier context can quote these controls; only the latest message's tail controls a turn.
        if (!input.message.text.trimEnd().endsWith("[fixture:hold]"))
          yield* finish(execution, "completed");
      }, useSession),
      steerTurn: Effect.fn("FixtureAdapter.steerTurn")(function* (
        input: ProviderAdapter.ProviderAdapterV2SteerInput,
      ) {
        if (
          !matchesTurn(input) ||
          active === undefined ||
          active.input.runId !== input.runId ||
          active.input.threadId !== input.threadId ||
          input.message.attachments.length > 0 ||
          (input.modelSelection !== undefined && input.modelSelection.instanceId !== instanceId)
        )
          return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
            driver,
            providerThreadId: input.providerThread.id,
            providerTurnId: input.providerTurnId,
          });
        const execution = active;
        yield* reply(execution, "steer", input.message, input.appContext);
        yield* followWork(execution, input.message);
        yield* emit({
          type: "steer.updated",
          driver,
          threadId: input.threadId,
          runId: input.runId,
          messageId: input.message.messageId,
          status: "completed",
        });
        if (input.message.text.trimEnd().endsWith("[fixture:complete]"))
          yield* finish(execution, "completed");
      }, useSession),
      interruptTurn: Effect.fn("FixtureAdapter.interruptTurn")(function* (
        input: ProviderAdapter.ProviderAdapterV2InterruptInput,
      ) {
        if (!matchesTurn(input) || active === undefined)
          return yield* new ProviderAdapter.ProviderAdapterInterruptError({
            driver,
            providerThreadId: input.providerThread.id,
            providerTurnId: input.providerTurnId,
          });
        yield* finish(active, "interrupted");
      }, useSession),
      exactInterrupt: {
        canInterrupt: (input) => useSession(Effect.sync(() => matchesExact(input))),
        interrupt: Effect.fn("FixtureAdapter.interruptTurnExact")(function* (
          input: ProviderAdapter.ProviderAdapterV2ExactInterruptInput,
        ) {
          if (!(yield* input.isCurrent) || !matchesExact(input) || active === undefined)
            return "stale" as const;
          yield* finish(active, "interrupted");
          return "interrupted" as const;
        }, useSession),
      },
      readThreadSnapshot: Effect.fn("FixtureAdapter.readThreadSnapshot")(function* ({
        providerThread,
      }: ProviderAdapter.ProviderAdapterV2ReadThreadSnapshotInput) {
        if (!ownsThread(providerThread) || thread === undefined)
          return yield* new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
            driver,
            providerThreadId: providerThread.id,
          });
        return { providerThread: thread, messages: [...messages.values()], runtimeRequests: [] };
      }, useSession),
      respondToRuntimeRequest: ({ requestId }) =>
        Effect.fail(
          new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({ driver, requestId }),
        ),
      rollbackThread: ({ providerThread, target }) =>
        Effect.fail(
          new ProviderAdapter.ProviderAdapterRollbackThreadError({
            driver,
            providerThreadId: providerThread.id,
            checkpointId: target.checkpointId,
          }),
        ),
      forkThread: ({ sourceProviderThread }) =>
        Effect.fail(
          new ProviderAdapter.ProviderAdapterForkThreadError({
            driver,
            providerThreadId: sourceProviderThread.id,
          }),
        ),
    } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
  }),
});
