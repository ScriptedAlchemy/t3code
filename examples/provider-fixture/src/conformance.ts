import {
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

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
    exposesToolItemIds: false,
    emitsToolStarted: false,
    emitsToolCompleted: false,
    emitsToolOutput: false,
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: false,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: false,
    approvalCallbacksAreLiveOnly: true,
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

/** Each reply reports the input the provider received, so a check can read it from the transcript. */
const FixtureProviderEvidence = Schema.fromJsonString(
  Schema.Struct({
    phase: Schema.Literals(["start", "steer"]),
    threadId: ThreadId,
    runId: RunId,
    providerTurnId: ProviderTurnId,
    messageId: MessageId,
    messageText: Schema.String,
  }),
);
const encodeEvidence = Schema.encodeEffect(FixtureProviderEvidence);

interface ActiveTurn {
  readonly input: ProviderAdapter.ProviderAdapterTurnInput;
  readonly turn: OrchestrationV2ProviderTurn;
  itemOrdinal: number;
  approval?: RuntimeRequestId;
}

export const makeConformanceAdapter = (
  instanceId: ProviderInstanceId,
): ProviderAdapter.ProviderAdapter["Service"] => ({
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
    opened: ProviderAdapter.ProviderAdapterOpenSessionInput,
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
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
    const lock = yield* Semaphore.make(1);
    let thread: OrchestrationV2ProviderThread | undefined;
    let active: ActiveTurn | undefined;
    let closed = false;
    let replies = 0;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closed = true;
        active = undefined;
        thread = undefined;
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
    const matchesTurn = (input: ProviderAdapter.ProviderAdapterInterruptInput) =>
      active !== undefined &&
      ownsThread(input.providerThread) &&
      input.providerTurnId === active.turn.id;
    const emit = (event: ProviderAdapter.ProviderAdapterEvent) =>
      Queue.offer(events, event).pipe(Effect.asVoid);
    const reply = Effect.fn("FixtureAdapter.reply")(function* (
      execution: ActiveTurn,
      phase: typeof FixtureProviderEvidence.Type.phase,
      message: ProviderAdapter.ProviderAdapterTurnMessage,
    ) {
      const timestamp = yield* DateTime.now;
      const { input, turn } = execution;
      const text = yield* encodeEvidence({
        phase,
        threadId: input.threadId,
        runId: input.runId,
        providerTurnId: turn.id,
        messageId: message.messageId,
        messageText: message.text,
      }).pipe(
        Effect.map((encoded) => `T3_FIXTURE_EVIDENCE:${encoded}`),
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: "The conformance evidence could not be encoded",
              cause,
            }),
        ),
      );
      // Numbered per session, so an input received twice leaves two replies.
      const nativeId = `${turn.id}:reply:${++replies}`;
      const nodeId = NodeId.make(`node:${nativeId}`);
      const replyId = MessageId.make(`message:${nativeId}`);
      const nativeItemRef = { driver, nativeId, strength: "strong" as const };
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
    /** Holds the turn on a command approval until the user answers it. */
    const requestApproval = Effect.fn("FixtureAdapter.requestApproval")(function* (
      execution: ActiveTurn,
    ) {
      const { input, turn } = execution;
      const createdAt = yield* DateTime.now;
      const nativeId = `${turn.id}:approval`;
      const requestId = RuntimeRequestId.make(`request:${nativeId}`);
      const nodeId = NodeId.make(`node:${nativeId}`);
      const nativeItemRef = { driver, nativeId, strength: "strong" as const };
      execution.approval = requestId;
      yield* emit({
        type: "node.updated",
        driver,
        node: {
          id: nodeId,
          threadId: input.threadId,
          runId: input.runId,
          parentNodeId: input.rootNodeId,
          rootNodeId: input.rootNodeId,
          kind: "approval_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.id,
          nativeItemRef,
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: createdAt,
          completedAt: null,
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
          status: "waiting",
          title: null,
          startedAt: createdAt,
          completedAt: null,
          updatedAt: createdAt,
          type: "approval_request",
          requestId,
          requestKind: "command",
          prompt: "fixture --check",
        },
      });
      yield* emit({
        type: "runtime_request.updated",
        driver,
        threadId: input.threadId,
        runtimeRequest: {
          id: requestId,
          nodeId,
          providerTurnId: turn.id,
          nativeRequestRef: nativeItemRef,
          kind: "command",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: opened.providerSessionId },
          createdAt,
          resolvedAt: null,
        },
      });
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
        input: ProviderAdapter.ProviderAdapterEnsureThreadInput,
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
      }: Parameters<ProviderAdapter.ProviderAdapterSessionRuntime["resumeThread"]>[0]) {
        if (!ownsThread(providerThread) || thread === undefined)
          return yield* new ProviderAdapter.ProviderAdapterResumeThreadError({
            driver,
            providerSessionId: opened.providerSessionId,
            providerThreadId: providerThread.id,
          });
        return thread;
      }, useSession),
      startTurn: Effect.fn("FixtureAdapter.startTurn")(function* (
        input: ProviderAdapter.ProviderAdapterTurnInput,
      ) {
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
        yield* emit({ type: "provider_thread.updated", driver, providerThread: thread });
        yield* emit({
          type: "provider_turn.updated",
          driver,
          threadId: input.threadId,
          providerTurn: turn,
        });
        yield* reply(execution, "start", input.message);
        // Earlier context can quote this control, so only the end of the message counts.
        const text = input.message.text.trimEnd();
        if (text.endsWith("[fixture:approve]")) yield* requestApproval(execution);
        else if (!text.endsWith("[fixture:hold]")) yield* finish(execution, "completed");
      }, useSession),
      steerTurn: Effect.fn("FixtureAdapter.steerTurn")(function* (
        input: ProviderAdapter.ProviderAdapterSteerInput,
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
        yield* reply(execution, "steer", input.message);
        yield* emit({
          type: "steer.updated",
          driver,
          threadId: input.threadId,
          runId: input.runId,
          messageId: input.message.messageId,
          status: "completed",
        });
      }, useSession),
      interruptTurn: Effect.fn("FixtureAdapter.interruptTurn")(function* (
        input: ProviderAdapter.ProviderAdapterInterruptInput,
      ) {
        if (!matchesTurn(input) || active === undefined)
          return yield* new ProviderAdapter.ProviderAdapterInterruptError({
            driver,
            providerThreadId: input.providerThread.id,
            providerTurnId: input.providerTurnId,
          });
        yield* finish(active, "interrupted");
      }, useSession),
      readThreadSnapshot: Effect.fn("FixtureAdapter.readThreadSnapshot")(function* ({
        providerThread,
      }: ProviderAdapter.ProviderAdapterReadThreadSnapshotInput) {
        if (!ownsThread(providerThread) || thread === undefined)
          return yield* new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
            driver,
            providerThreadId: providerThread.id,
          });
        return { providerThread: thread, messages: [], runtimeRequests: [] };
      }, useSession),
      // The host records the answer. The turn ends only once that answer arrives here.
      respondToRuntimeRequest: Effect.fn("FixtureAdapter.respondToRuntimeRequest")(function* ({
        requestId,
        decision,
      }: Parameters<ProviderAdapter.ProviderAdapterSessionRuntime["respondToRuntimeRequest"]>[0]) {
        if (active === undefined || active.approval !== requestId || decision === undefined)
          return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
            driver,
            requestId,
          });
        yield* finish(active, "completed");
      }, useSession),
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
    } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
  }),
});
