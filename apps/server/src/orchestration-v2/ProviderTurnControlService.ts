import * as ServerSettings from "../serverSettings.ts";
import { referencesPstack } from "../pstack/composer.ts";
import * as PstackPack from "../pstack/PstackPack.ts";
import {
  collectComposerContextReferences,
  projectComposerContextForProvider,
} from "@t3tools/shared/composerContextReferences";
import * as ProjectKnowledge from "../project/knowledge/ProjectKnowledge.ts";
import {
  prepareKnowledgeDelivery,
  readKnowledgeDeliveryState,
} from "../project/knowledge/delivery.ts";
import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffBudget,
  handoffBudgetAssumptions,
  handoffTokenCapConfig,
  nativeContextHistory,
} from "@t3tools/provider-core/server/handoffBudget";
import * as ThreadPolicyRegistry from "../plugins/ThreadPolicyRegistry.ts";
import * as ContextCoordinator from "../plugins/ContextCoordinator.ts";
import { sameContextMessage, withInlineContext } from "./ContextHandoffDelivery.ts";
import {
  formatMessageWithProvenance,
  liveMessagePurpose,
  messageProvenance,
} from "@t3tools/provider-core/server/messageProvenance";
import { Quiescence } from "@t3tools/shared/Quiescence";
import {
  MessageId,
  type ModelSelection,
  type NodeId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2ProviderThread,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  ThreadId,
  ThreadPolicyRefusal,
  isBuiltinChatPolicy,
  sameThreadPolicy,
  threadPolicyOf,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { isNativeMaintenanceCommand, parseNativeGoalCommand } from "./CommandPolicy.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import * as EventSink from "./EventSink.ts";
import { isPendingSteer } from "./unconfirmedSteer.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import type { PolicyOwnedInterruptTarget } from "./EffectOutbox.ts";
import { samePolicyRunWork, type PolicyWorkStopTarget } from "./PolicyWorkStop.ts";

function withTurnUsage(
  thread: OrchestrationV2ProviderThread,
  usage: OrchestrationV2ProviderTurnTokenUsage | undefined,
) {
  if (!usage) return thread;
  return {
    ...thread,
    contextUsage: {
      ...thread.contextUsage,
      usedTokens: usage.usedTokens,
      ...(usage.maxTokens != null && usage.maxTokens > 0 ? { maxTokens: usage.maxTokens } : {}),
      ...(usage.autoCompactThreshold === undefined
        ? {}
        : { autoCompactThreshold: usage.autoCompactThreshold }),
    },
  };
}

const INTERRUPT_CONFIRMATION_TIMEOUT = "2 seconds";

export class ProviderTurnControlError extends Schema.TaggedError<ProviderTurnControlError>()(
  "ProviderTurnControlError",
  {
    threadId: ThreadId,
    operation: Schema.Literals(["interrupt", "restart", "steer"]),
    providerTurnId: ProviderTurnId,
    turnCompleted: Schema.optional(Schema.Boolean),
    /** The steer never reached the provider, so sending it as the next turn cannot repeat it. */
    steerDeclined: Schema.optional(Schema.Boolean),
    /** The provider never confirmed the stop; Force stop is the way out. */
    unresponsive: Schema.optional(Schema.Boolean),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isProviderTurnControlError = Schema.is(ProviderTurnControlError);
const isThreadPolicyRefusal = Schema.is(ThreadPolicyRefusal);

type PrepareExactInterruptInput = Pick<
  PolicyOwnedInterruptTarget,
  | "requestId"
  | "sourceCommandId"
  | "runId"
  | "messageId"
  | "attemptId"
  | "providerThreadId"
  | "providerTurnId"
> & {
  readonly threadId: ThreadId;
  /** Internal only: the orchestrator has verified this accepted Stop's durable scope. */
  readonly stoppedWork?: PolicyWorkStopTarget;
};

export interface ProviderTurnControlServiceV2Shape {
  readonly prepareExactInterrupt: (
    input: PrepareExactInterruptInput,
  ) => Effect.Effect<PolicyOwnedInterruptTarget, ThreadPolicyRefusal>;
  readonly interruptExact: (input: {
    readonly threadId: ThreadId;
    readonly target: PolicyOwnedInterruptTarget;
  }) => Effect.Effect<"interrupted" | "stale", ProviderTurnControlError>;
  readonly interrupt: (input: {
    readonly subagent?: {
      readonly id: NodeId;
      readonly nativeTaskId: string;
      readonly requestedAt?: DateTime.Utc;
    };
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly providerTurnId: ProviderTurnId;
  }) => Effect.Effect<
    void | ProviderAdapter.ProviderAdapterSubagentOutcome,
    ProviderTurnControlError
  >;
  readonly steer: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly providerTurnId: ProviderTurnId;
    readonly messageId: MessageId;
    readonly modelSelection?: ModelSelection;
  }) => Effect.Effect<void, ProviderTurnControlError>;
  /** Best effort: a turn that ended or moved sessions picks the selection up when it next starts. */
  readonly applyModelSelection: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<
    void,
    | ProjectionStore.ProjectionStoreV2Error
    | ProviderSessionManager.ProviderSessionManagerV2Error
    | ProviderAdapter.ProviderAdapterError
  >;
  /** Best effort: a provider thread that is no longer live picks the title up when its next turn starts. */
  readonly applyThreadTitle: (input: {
    readonly threadId: ThreadId;
    readonly title: string;
  }) => Effect.Effect<
    void,
    | ProjectionStore.ProjectionStoreV2Error
    | ProviderSessionManager.ProviderSessionManagerV2Error
    | ProviderAdapter.ProviderAdapterError
  >;
  readonly interruptAndAwaitTerminal: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly replacementProviderSessionId?: ProviderSessionId;
    readonly providerThreadId: ProviderThreadId;
    readonly providerTurnId: ProviderTurnId;
    readonly interruptedAttemptId: RunAttemptId;
  }) => Effect.Effect<void, ProviderTurnControlError>;
}

export class ProviderTurnControlServiceV2 extends Context.Service<
  ProviderTurnControlServiceV2,
  ProviderTurnControlServiceV2Shape
>()("t3/orchestration-v2/ProviderTurnControlService/ProviderTurnControlServiceV2") {}

export const layer: Layer.Layer<
  ProviderTurnControlServiceV2,
  never,
  | EventSink.EventSinkV2
  | McpAppModelContext.McpAppModelContext
  | ProjectionStore.ProjectionStoreV2
  | ProviderSessionManager.ProviderSessionManagerV2
  | PstackPack.PstackPack
  | ProjectKnowledge.ProjectKnowledge
  | ServerSettings.ServerSettingsService
> = Layer.effect(
  ProviderTurnControlServiceV2,
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const pstack = yield* PstackPack.PstackPack;
    const settings = yield* ServerSettings.ServerSettingsService;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const knowledge = yield* ProjectKnowledge.ProjectKnowledge;
    const mcpAppModelContext = yield* McpAppModelContext.McpAppModelContext;
    // Plugin context is optional host composition; without it steering dispatches as before.
    const threadPolicies = yield* ThreadPolicyRegistry.optionalThreadPolicyRegistry;
    const featureContext = yield* Effect.serviceOption(ContextCoordinator.ContextCoordinator);

    /**
     * Routes a steer through final plugin context delivery when the host composes it. Returns
     * undefined when this exact steer already delivered its plugin context.
     */
    const steerWithPluginContext = Effect.fn("ProviderTurnControlService.steerWithPluginContext")(
      function* (steer: {
        readonly input: {
          readonly threadId: ThreadId;
          readonly providerSessionId: ProviderSessionId;
          readonly providerThreadId: ProviderThreadId;
          readonly providerTurnId: ProviderTurnId;
          readonly messageId?: MessageId;
        };
        readonly loaded: {
          readonly providerThread: Parameters<
            ProviderAdapter.ProviderAdapterSessionRuntime["steerTurn"]
          >[0]["providerThread"];
          readonly providerTurn: { readonly runAttemptId: RunAttemptId | null };
        };
        readonly run: { readonly id: Parameters<typeof projections.getRun>[1] };
        readonly message: OrchestrationV2ConversationMessage;
        readonly providerText: string;
        readonly authorize: Effect.Effect<void, ProviderTurnControlError>;
        readonly send: (
          pluginContext: string,
        ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterError | ProviderTurnControlError>;
      }) {
        if (Option.isNone(featureContext)) return steer.send("");
        const coordinator = featureContext.value;
        const { input, loaded, run } = steer;
        const attemptId = loaded.providerTurn.runAttemptId;
        if (attemptId === null) {
          // Without an attempt there is no receipt key; required context must not be bypassed.
          if (yield* coordinator.hasContributors("steer"))
            return yield* new ContextCoordinator.ContextPreparationError({ reason: "stale" });
          return steer.send("");
        }
        const thread = yield* projections.getThread(input.threadId);
        const nativeThreadId = loaded.providerThread.nativeThreadRef?.nativeId ?? null;
        const turn: ContextCoordinator.ContextTurn = {
          threadId: input.threadId,
          projectId: thread.projectId,
          runId: run.id,
          attemptId,
          messageId: steer.message.id,
          providerThreadId: loaded.providerThread.id,
          ...(nativeThreadId === null ? {} : { nativeThreadId }),
          phase: "steer",
          text: steer.message.text,
        };
        const replay = yield* coordinator.checkReplay(turn).pipe(
          Effect.as("fresh" as const),
          Effect.catchTags({
            ContextDeliveryError: (error) =>
              error.reason === "already-delivered"
                ? Effect.succeed("delivered" as const)
                : Effect.fail(error),
          }),
        );
        if (replay === "delivered") return undefined;
        const tokenCap = yield* handoffTokenCapConfig.pipe(
          Effect.orElseSucceed(() => DEFAULT_HANDOFF_TOKEN_CAP),
        );
        const budgetBytes = Effect.gen(function* () {
          const { providerThread, providerTurn } = yield* projections.getProviderControlContext(
            input.threadId,
            input,
          );
          if (
            !providerThread ||
            !providerTurn ||
            providerThread.id !== turn.providerThreadId ||
            providerTurn.id !== input.providerTurnId ||
            providerTurn.providerThreadId !== providerThread.id ||
            providerTurn.runAttemptId !== attemptId
          )
            return 0;
          return Math.max(
            0,
            handoffBudget({
              tokenCap,
              userText: steer.providerText,
              attachments: steer.message.attachments,
              providerThread: withTurnUsage(providerThread, providerTurn.tokenUsage),
              nativeContextEstimate: 0,
            }) - 32,
          );
        }).pipe(Effect.orElseSucceed(() => 0));
        // Host reads only: final plugin context delivery runs this inside its source transaction.
        const isCurrent = Effect.gen(function* () {
          const current = yield* projections.getProviderControlContext(input.threadId, input);
          const currentThread = yield* projections.getThread(input.threadId);
          return (
            currentThread.deletedAt === null &&
            currentThread.projectId === thread.projectId &&
            sameContextMessage(current.message, steer.message) &&
            current.run?.id === run.id &&
            current.run.activeAttemptId === attemptId &&
            current.providerTurn?.id === input.providerTurnId &&
            current.providerTurn.providerThreadId === loaded.providerThread.id &&
            current.providerTurn.runAttemptId === attemptId &&
            current.providerTurn.status === "running" &&
            current.providerThread?.id === loaded.providerThread.id &&
            current.providerThread?.providerSessionId === loaded.providerThread.providerSessionId &&
            (current.providerThread.nativeThreadRef?.nativeId ?? null) === nativeThreadId
          );
        }).pipe(Effect.catchCause(() => Effect.succeed(false)));
        // A required contributor can retire with the policy before the send callback runs.
        return Effect.andThen(steer.authorize, () =>
          coordinator.deliver({ turn, budgetBytes, isCurrent }, steer.send, (error) =>
            isProviderTurnControlError(error) || ProviderAdapter.providerInputWasNotSent(error)
              ? "unsent"
              : "uncertain",
          ),
        );
      },
    );

    const load = Effect.fn("ProviderTurnControlService.load")(function* (input: {
      readonly threadId: ThreadId;
      readonly providerSessionId: ProviderSessionId;
      readonly replacementProviderSessionId?: ProviderSessionId;
      readonly providerThreadId: ProviderThreadId;
      readonly providerTurnId: ProviderTurnId;
      readonly operation: "interrupt" | "restart" | "steer";
      readonly messageId?: MessageId;
    }) {
      const context = yield* projections.getProviderControlContext(input.threadId, input);
      const { providerThread, providerTurn } = context;
      const targetsRecordedSession = providerThread?.providerSessionId === input.providerSessionId;
      const targetsCommittedReplacement =
        input.operation === "restart" &&
        input.replacementProviderSessionId !== undefined &&
        providerThread?.providerSessionId === input.replacementProviderSessionId;
      if (
        providerThread === undefined ||
        providerTurn === undefined ||
        (!targetsRecordedSession && !targetsCommittedReplacement) ||
        providerTurn.providerThreadId !== providerThread.id ||
        // A replacement already owns this run. Retrying the retired attempt cannot succeed.
        (input.operation === "steer" &&
          providerTurn.runAttemptId !== null &&
          context.run !== undefined &&
          context.run.activeAttemptId !== providerTurn.runAttemptId)
      ) {
        return yield* new ProviderTurnControlError({
          threadId: input.threadId,
          operation: input.operation,
          providerTurnId: input.providerTurnId,
          ...(input.operation === "steer" ? { steerDeclined: true } : {}),
          cause: "The recorded provider execution target is no longer valid.",
        });
      }
      // A restart-session command commits the replacement binding before its
      // process-bound effect runs. The old live runtime must still receive
      // the interrupt, but only when the projection matches the exact
      // replacement captured by that same durable effect.
      const interruptProviderThread = targetsRecordedSession
        ? providerThread
        : { ...providerThread, providerSessionId: input.providerSessionId };
      const continuingRun =
        input.operation === "steer" &&
        context.run?.status === "running" &&
        context.run.activeAttemptId === providerTurn.runAttemptId;
      if (providerTurn.status !== "running" && !continuingRun) {
        if (input.operation === "steer") {
          return yield* new ProviderTurnControlError({
            threadId: input.threadId,
            operation: "steer",
            providerTurnId: input.providerTurnId,
            ...(providerTurn.status === "completed"
              ? { turnCompleted: true }
              : { steerDeclined: true }),
            cause: "The provider turn ended before the steering message was delivered.",
          });
        }
        return {
          context,
          providerThread: interruptProviderThread,
          providerTurn,
          session: Option.none(),
        };
      }
      const session = yield* sessions.get(input.providerSessionId);
      if (Option.isNone(session)) {
        // Interrupt/restart against a already-released session must not fail
        // the durable effect (and retry 5x). The turn may still look running
        // in projection until recovery/finalization; there is no live adapter
        // to interrupt.
        if (input.operation === "interrupt" || input.operation === "restart") {
          yield* Effect.logWarning(
            "Provider interrupt/restart found no live session; treating as already stopped",
            {
              threadId: input.threadId,
              operation: input.operation,
              providerSessionId: input.providerSessionId,
              providerTurnId: input.providerTurnId,
              providerTurnStatus: providerTurn.status,
            },
          );
          return {
            context,
            providerThread: interruptProviderThread,
            providerTurn,
            session: Option.none(),
          };
        }
        return yield* new ProviderTurnControlError({
          threadId: input.threadId,
          operation: input.operation,
          providerTurnId: input.providerTurnId,
          ...(input.operation === "steer" ? { steerDeclined: true } : {}),
          cause: `Provider session ${input.providerSessionId} is not active.`,
        });
      }
      return { context, providerThread: interruptProviderThread, providerTurn, session };
    });

    const quiescence = yield* Quiescence;

    const awaitSettled = Effect.fn("ProviderTurnControlService.awaitSettled")(function* (
      threadId: ThreadId,
      target: ProjectionStore.ProjectionProviderControlTarget,
    ) {
      const isSettled = projections
        .getProviderControlContext(threadId, target)
        .pipe(
          Effect.map(
            ({ providerTurn, attempt }) =>
              providerTurn?.status !== "running" && attempt?.status !== "running",
          ),
        );
      const afterSequence = yield* eventSink.latestSequence({ threadId });
      if (yield* isSettled) return;
      yield* quiescence.waiting(
        eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "provider-turn.updated" || event.type === "run-attempt.updated",
          ),
          Stream.mapEffect(() => isSettled),
          Stream.takeUntil((settled) => settled),
          Stream.runDrain,
        ),
      );
    });

    return ProviderTurnControlServiceV2.of({
      prepareExactInterrupt: Effect.fn("ProviderTurnControlService.prepareExactInterrupt")(
        function* (input) {
          const refusal = (reason: ThreadPolicyRefusal["reason"]) =>
            new ThreadPolicyRefusal({ threadId: input.threadId, reason });
          // A plugin waits for an exact stop. A user's Stop uses the ordinary interrupt instead.
          const notExact = () => refusal(input.stoppedWork === undefined ? "busy" : "unavailable");
          const records = yield* projections.getThreadRecords(
            input.threadId,
            ["runs", "attempts", "providerThreads", "providerTurns"],
            {
              runIds: [input.runId],
              attemptIds: [input.attemptId],
              providerThreadIds: [input.providerThreadId],
              providerTurnAttemptIds: [input.attemptId],
              providerTurnThreadIds: [input.providerThreadId],
              providerTurnStatuses: ["running"],
              providerTurnLimit: 2,
            },
          );
          const run = records.runs.find((row) => row.id === input.runId);
          const attempt = records.attempts.find((row) => row.id === input.attemptId);
          const providerThread = records.providerThreads.find(
            (row) => row.id === input.providerThreadId,
          );
          const providerTurn = records.providerTurns.find((row) => row.id === input.providerTurnId);
          if (run?.policyWork === undefined) return yield* refusal("invalid-decision");
          if (run.status !== "running") return yield* refusal("busy");
          if (
            run.userMessageId !== input.messageId ||
            run.activeAttemptId !== input.attemptId ||
            run.providerThreadId !== input.providerThreadId ||
            run.rootNodeId === null ||
            attempt?.runId !== run.id ||
            attempt.status !== "running" ||
            attempt.providerThreadId !== input.providerThreadId ||
            (attempt.providerTurnId !== null && attempt.providerTurnId !== input.providerTurnId) ||
            attempt.rootNodeId !== run.rootNodeId ||
            attempt.providerInstanceId !== run.providerInstanceId ||
            providerThread?.appThreadId !== input.threadId ||
            providerThread.providerInstanceId !== run.providerInstanceId ||
            providerThread.providerSessionId === null ||
            records.providerTurns.length !== 1 ||
            providerTurn?.status !== "running" ||
            providerTurn.providerThreadId !== providerThread.id ||
            providerTurn.runAttemptId !== attempt.id ||
            providerTurn.nodeId !== run.rootNodeId
          )
            return yield* refusal("stale-decision");
          if (input.stoppedWork === undefined) {
            yield* projections.assertThreadPolicyWork(run, records.thread);
          } else {
            const stopped = input.stoppedWork;
            if (
              stopped.childThreadId !== input.threadId ||
              stopped.runId !== run.id ||
              stopped.messageId !== run.userMessageId ||
              stopped.attemptId !== attempt.id ||
              stopped.parentThreadId !== run.policyWork.parentThreadId ||
              (stopped.providerTurnId !== null && stopped.providerTurnId !== providerTurn.id) ||
              !samePolicyRunWork(stopped.policyWork, run.policyWork)
            )
              return yield* refusal("stale-decision");
          }
          const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
          const nativeTurnId = providerTurn.nativeTurnRef?.nativeId;
          if (
            nativeThreadId == null ||
            nativeTurnId == null ||
            (attempt.nativeThreadId !== undefined && attempt.nativeThreadId !== nativeThreadId) ||
            (providerTurn.nativeThreadRef !== undefined &&
              providerTurn.nativeThreadRef.nativeId !== nativeThreadId)
          )
            return yield* notExact();
          const live = yield* sessions.getExactInterruptRuntime(providerThread.providerSessionId);
          if (Option.isNone(live)) return yield* refusal("unavailable");
          const { exactInterrupt } = live.value.runtime;
          if (exactInterrupt === undefined) return yield* refusal("unavailable");
          if (live.value.runtime.instanceId !== run.providerInstanceId)
            return yield* refusal("stale-decision");
          if (
            !(yield* exactInterrupt.canInterrupt({
              threadId: input.threadId,
              runId: run.id,
              attemptId: attempt.id,
              providerThread,
              providerTurnId: providerTurn.id,
              nativeThreadId,
              nativeTurnId,
            }))
          )
            return yield* notExact();
          return {
            requestId: input.requestId,
            sourceCommandId: input.sourceCommandId,
            runId: run.id,
            messageId: run.userMessageId,
            policyWork: run.policyWork,
            attemptId: attempt.id,
            providerThreadId: providerThread.id,
            providerTurnId: providerTurn.id,
            providerSessionId: providerThread.providerSessionId,
            nativeThreadId,
            nativeTurnId,
            runtimeGeneration: live.value.generation,
          };
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isThreadPolicyRefusal(cause)
                ? cause
                : new ThreadPolicyRefusal({ threadId: input.threadId, reason: "unavailable" }),
            ),
          ),
      ),
      interruptExact: Effect.fn("ProviderTurnControlService.interruptExact")(
        function* ({ threadId, target }) {
          const current = yield* projections.getPolicyOwnedInterruptContext(threadId, target);
          if (current === undefined) return "stale" as const;
          const live = yield* sessions.getExactInterruptRuntime(target.providerSessionId);
          if (
            Option.isNone(live) ||
            live.value.generation !== target.runtimeGeneration ||
            live.value.runtime.instanceId !== current.run.providerInstanceId
          )
            return "stale" as const;
          const { runtime } = live.value;
          const { exactInterrupt } = runtime;
          if (exactInterrupt === undefined) return "stale" as const;
          const isCurrent = Effect.gen(function* () {
            const context = yield* projections.getPolicyOwnedInterruptContext(threadId, target);
            const latest = yield* sessions.getExactInterruptRuntime(target.providerSessionId);
            return (
              context !== undefined &&
              Option.isSome(latest) &&
              latest.value.generation === target.runtimeGeneration &&
              latest.value.runtime === runtime
            );
          }).pipe(Effect.catchCause(() => Effect.succeed(false)));
          const input = {
            threadId,
            runId: target.runId,
            attemptId: target.attemptId,
            providerThread: current.providerThread,
            providerTurnId: target.providerTurnId,
            nativeThreadId: target.nativeThreadId,
            nativeTurnId: target.nativeTurnId,
            isCurrent,
          };
          if (!(yield* exactInterrupt.canInterrupt(input)) || !(yield* isCurrent))
            return "stale" as const;
          const outcome = yield* exactInterrupt.interrupt(input);
          if (outcome === "interrupted")
            yield* awaitSettled(threadId, {
              providerThreadId: target.providerThreadId,
              providerTurnId: target.providerTurnId,
              attemptId: target.attemptId,
            }).pipe(Effect.timeoutOption("2 seconds"));
          return outcome;
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnControlError(cause)
                ? cause
                : new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "interrupt",
                    providerTurnId: input.target.providerTurnId,
                    ...(cause._tag === "ProviderAdapterInterruptTimeoutError"
                      ? { unresponsive: true }
                      : {}),
                    cause,
                  }),
            ),
          ),
      ),
      applyModelSelection: Effect.fn("ProviderTurnControlService.applyModelSelection")(
        function* (input) {
          const { providerThread, providerTurn } = yield* projections.getRunningTurnContext(
            input.threadId,
          );
          if (
            providerThread?.id !== input.providerThreadId ||
            providerThread.providerSessionId !== input.providerSessionId ||
            providerTurn === undefined
          ) {
            return;
          }
          const session = yield* sessions.get(input.providerSessionId);
          if (Option.isNone(session) || session.value.applyModelSelection === undefined) return;
          yield* session.value.applyModelSelection({
            providerThread,
            modelSelection: input.modelSelection,
          });
        },
      ),
      applyThreadTitle: Effect.fn("ProviderTurnControlService.applyThreadTitle")(function* (input) {
        const { thread, providerThreads } = yield* projections.getThreadRecords(input.threadId, [
          "providerThreads",
        ]);
        const providerThread = providerThreads.find(
          (candidate) => candidate.id === thread.activeProviderThreadId,
        );
        if (!providerThread?.providerSessionId) return;
        const session = yield* sessions.get(providerThread.providerSessionId);
        if (Option.isNone(session) || session.value.applyThreadTitle === undefined) return;
        yield* session.value.applyThreadTitle({ providerThread, title: input.title });
      }),
      interrupt: Effect.fn("ProviderTurnControlService.interrupt")(
        function* (input) {
          const loaded = yield* load({ ...input, operation: "interrupt" });
          const session = Option.isSome(loaded.session)
            ? loaded.session
            : yield* sessions.get(input.providerSessionId);
          if (Option.isNone(session)) {
            if (input.subagent !== undefined) {
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "interrupt",
                providerTurnId: input.providerTurnId,
                cause: "No live provider session can confirm this subagent's outcome.",
              });
            }
            return;
          }
          if (input.subagent !== undefined) {
            if (session.value.stopSubagent === undefined) {
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "interrupt",
                providerTurnId: input.providerTurnId,
                cause: "The provider does not support stopping a native subagent.",
              });
            }
            return yield* session.value.stopSubagent({
              providerThread: loaded.providerThread,
              nativeTaskId: input.subagent.nativeTaskId,
              ...(input.subagent.requestedAt === undefined
                ? {}
                : { requestedAt: input.subagent.requestedAt }),
            });
          }
          // Settled turns still reach adapters, which alone know whether background work remains.
          yield* session.value
            .interruptTurn({
              providerThread: loaded.providerThread,
              providerTurnId: loaded.providerTurn.id,
              requestRuntimeRestart: true,
            })
            .pipe(
              Effect.catchTags({
                ProviderAdapterInterruptTimeoutError: (cause) =>
                  Effect.fail(
                    new ProviderTurnControlError({
                      threadId: input.threadId,
                      operation: "interrupt",
                      providerTurnId: input.providerTurnId,
                      unresponsive: true,
                      cause,
                    }),
                  ),
              }),
            );
          if (loaded.providerTurn.status === "running") {
            // Let native terminal ingestion finalize the attempt before the Stop follow-up repairs it.
            const { runAttemptId } = loaded.providerTurn;
            yield* awaitSettled(input.threadId, {
              providerThreadId: input.providerThreadId,
              providerTurnId: input.providerTurnId,
              ...(runAttemptId === null ? {} : { attemptId: runAttemptId }),
            }).pipe(Effect.timeoutOption(INTERRUPT_CONFIRMATION_TIMEOUT));
          }
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnControlError(cause)
                ? cause
                : new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "interrupt",
                    providerTurnId: input.providerTurnId,
                    cause,
                  }),
            ),
          ),
      ),
      interruptAndAwaitTerminal: Effect.fn("ProviderTurnControlService.interruptAndAwaitTerminal")(
        function* (input) {
          const loaded = yield* load({ ...input, operation: "restart" });
          if (Option.isNone(loaded.session)) {
            // Without a live adapter, no terminal event can arrive; proceed to detach/start without polling.
            if (loaded.providerTurn.status === "running") {
              yield* Effect.logWarning(
                "Provider restart interrupt skipped; no live session for a still-projected running turn",
                {
                  threadId: input.threadId,
                  providerSessionId: input.providerSessionId,
                  providerTurnId: input.providerTurnId,
                },
              );
            }
            return;
          }

          yield* loaded.session.value.interruptTurn({
            providerThread: loaded.providerThread,
            providerTurnId: loaded.providerTurn.id,
          });

          const settled = yield* awaitSettled(input.threadId, {
            providerThreadId: input.providerThreadId,
            providerTurnId: input.providerTurnId,
            attemptId: input.interruptedAttemptId,
          }).pipe(Effect.timeoutOption(INTERRUPT_CONFIRMATION_TIMEOUT));
          if (Option.isSome(settled)) return;
          return yield* new ProviderTurnControlError({
            threadId: input.threadId,
            operation: "restart",
            providerTurnId: input.providerTurnId,
            cause: `Provider turn ${input.providerTurnId} did not terminalize before restart.`,
          });
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnControlError(cause)
                ? cause
                : new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "restart",
                    providerTurnId: input.providerTurnId,
                    cause,
                  }),
            ),
          ),
      ),
      steer: Effect.fn("ProviderTurnControlService.steer")(
        function* (input) {
          const steerError = (cause: unknown) =>
            new ProviderTurnControlError({
              threadId: input.threadId,
              providerTurnId: input.providerTurnId,
              operation: "steer",
              cause,
            });
          const updateSteer = (transition: EventSink.SteerTransition) =>
            eventSink.updateSteer({ ...input, ...transition }).pipe(
              // Retry the database write only. A worker retry sees the committed offer and
              // cannot send a second copy if the write failed persistently.
              Effect.retry({ times: 2 }),
              Effect.mapError(steerError),
            );
          const context = yield* projections.getProviderControlContext(input.threadId, input);
          const hasKnowledge =
            context.message?.context?.records.some(
              (record) => record.kind === "project-knowledge",
            ) === true ||
            collectComposerContextReferences(context.message?.text ?? "").some(
              (reference) => reference.kind === "project-knowledge",
            );
          const targetAttemptId = context.providerTurn?.runAttemptId;
          let originalAttempt = context.attempt;
          // Check receipts before loading a live turn: completion must not turn an uncertain send into a new prompt.
          if (
            hasKnowledge &&
            context.message !== undefined &&
            context.providerThread !== undefined &&
            targetAttemptId != null
          ) {
            const thread = yield* projections.getThread(input.threadId);
            originalAttempt ??= (yield* projections.getProviderControlContext(input.threadId, {
              ...input,
              attemptId: targetAttemptId,
            })).attempt;
            const state = yield* readKnowledgeDeliveryState(
              {
                projectId: thread.projectId,
                threadId: input.threadId,
                messageId: input.messageId,
                attemptId: targetAttemptId,
                providerInstanceId:
                  originalAttempt?.providerInstanceId ?? context.providerThread.providerInstanceId,
                providerThreadId: originalAttempt?.providerThreadId ?? context.providerThread.id,
                nativeThreadId:
                  originalAttempt?.nativeThreadId ??
                  context.providerThread.nativeThreadRef?.nativeId ??
                  null,
              },
              "attempt",
            ).pipe(Effect.provideService(ProjectKnowledge.ProjectKnowledge, knowledge));
            if (state.sentThisAttempt) return;
            if (state.uncertain) {
              yield* updateSteer({ signal: "unknown" });
              return;
            }
          }
          const ownership = context.message?.delegatedCompletion;
          if (ownership !== undefined) {
            const projection = yield* projections.getThreadRecords(input.threadId, ["runs"], {
              runIds: [ownership.parentRunId],
            });
            const cohort = projection.runs.find(
              (run) => run.id === ownership.parentRunId,
            )?.delegatedCompletion;
            if (
              cohort?.disposition !== "open" ||
              cohort.delivery?.messageId !== input.messageId ||
              cohort.delivery.generation !== ownership.generation ||
              cohort.delivery.taskIds.length === 0
            )
              return;
          }
          const loaded = yield* load({ ...input, operation: "steer" });
          if (Option.isNone(loaded.session)) return;
          const { message, run } = loaded.context;
          if (message === undefined || run === undefined) {
            return yield* new ProviderTurnControlError({
              threadId: input.threadId,
              operation: "steer",
              providerTurnId: input.providerTurnId,
              cause: "The persisted steering message or target run is missing.",
            });
          }
          const supportsNativeGoals =
            loaded.session.value.driver === "codex" ||
            loaded.session.value.driver === "claudeAgent" ||
            loaded.session.value.providerSession.capabilities.turns.supportsNativeGoals === true;
          const provenance =
            isNativeMaintenanceCommand(message) ||
            (supportsNativeGoals && parseNativeGoalCommand(message) !== null)
              ? undefined
              : messageProvenance(message);
          const getThread = yield* Effect.cached(projections.getThread(input.threadId));
          let authorizeSteer: Effect.Effect<void, ProviderTurnControlError> = Effect.void;
          if (
            threadPolicies !== undefined &&
            message.delegatedCompletion === undefined &&
            message.notification === undefined
          ) {
            const thread = yield* getThread;
            if (!isBuiltinChatPolicy(threadPolicyOf(thread))) {
              const binding = yield* projections.getThreadPolicyBinding(thread);
              // Capture the generation now but let an existing receipt settle before refusing a new send.
              const admission = yield* Effect.result(threadPolicies.resolve(binding));
              authorizeSteer = Effect.gen(function* () {
                const policy = yield* Effect.fromResult(admission);
                const current = yield* projections.getThread(input.threadId);
                if (
                  current.deletedAt !== null ||
                  !sameThreadPolicy(threadPolicyOf(current), policy.binding) ||
                  !policy.isCurrent()
                )
                  return yield* new ThreadPolicyRegistry.ThreadPolicyResolutionError({
                    reason: "stale",
                  });
              }).pipe(Effect.mapError(steerError));
            }
          }
          const purpose = liveMessagePurpose(
            message,
            message.senderThreadId === undefined &&
              message.linkedSender?.fromOriginatingLink !== true
              ? undefined
              : yield* getThread,
          );
          let composer = { text: message.text, records: message.context?.records ?? [] };
          if (
            referencesPstack(composer, message) &&
            (yield* settings.getSettings.pipe(
              Effect.map((current) => current.pstackEnabled),
              // Expansion reports settings failures without preventing message delivery.
              Effect.orElseSucceed(() => true),
            ))
          ) {
            const thread = yield* getThread;
            composer = yield* pstack.expandComposer(
              {
                ...composer,
                projectId: thread.projectId,
                parentModelSelection: thread.modelSelection,
                supportsOrchestrationTools:
                  loaded.session.value.supportsT3Tools ??
                  loaded.session.value.providerSession.capabilities.tools.supportsMcpTools,
              },
              message,
            );
          }
          let text = projectComposerContextForProvider(composer);
          let knowledgeDelivery:
            | Effect.Success<ReturnType<typeof prepareKnowledgeDelivery>>
            | undefined;
          if (hasKnowledge) {
            const thread = yield* getThread;
            const attemptId = loaded.providerTurn.runAttemptId;
            if (attemptId === null)
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "steer",
                providerTurnId: input.providerTurnId,
                cause: "The steering target has no recorded run attempt.",
              });
            knowledgeDelivery = yield* prepareKnowledgeDelivery({
              target: {
                attemptId,
                runId: run.id,
                threadId: input.threadId,
                messageId: message.id,
                projectId: thread.projectId,
                providerInstanceId: run.providerInstanceId,
                providerThreadId: loaded.providerThread.id,
                nativeThreadId: loaded.providerThread.nativeThreadRef?.nativeId ?? null,
              },
              ...composer,
            }).pipe(Effect.provideService(ProjectKnowledge.ProjectKnowledge, knowledge));
            const current = yield* load({ ...input, operation: "steer" });
            if (
              current.providerTurn.runAttemptId !== attemptId ||
              current.context.run?.activeAttemptId !== attemptId
            ) {
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "steer",
                providerTurnId: input.providerTurnId,
                cause: "The steering run attempt changed while resolving project knowledge.",
              });
            }
            const providerThread = withTurnUsage(
              current.providerThread,
              current.providerTurn.tokenUsage,
            );
            const tokenCap = yield* handoffTokenCapConfig.pipe(
              Effect.orElseSucceed(() => DEFAULT_HANDOFF_TOKEN_CAP),
            );
            let nativeContextEstimate = 0;
            if (providerThread.contextUsage?.usedTokens === undefined) {
              const history = yield* projections.getThreadRecords(input.threadId, [
                "runs",
                "attempts",
                "providerTurns",
                "contextHandoffs",
              ]);
              const knowledgeEstimate = yield* knowledge.nativeDeliveryEstimate({
                projectId: thread.projectId,
                threadId: input.threadId,
                providerInstanceId: run.providerInstanceId,
                providerThreadId: providerThread.id,
                nativeThreadId: providerThread.nativeThreadRef?.nativeId ?? null,
              });
              nativeContextEstimate =
                knowledgeEstimate +
                nativeContextHistory(history, providerThread).estimate(
                  (yield* projections.getTurnStartHistory(input.threadId)).filter(
                    (item) => item.type !== "user_message" || item.messageId !== message.id,
                  ),
                );
            }
            const state = yield* knowledgeDelivery.readState;
            yield* knowledgeDelivery.checkBudget(
              handoffBudgetAssumptions({
                tokenCap,
                userText: formatMessageWithProvenance(
                  knowledgeDelivery.composer.baseText,
                  provenance,
                  purpose,
                ),
                attachments: message.attachments,
                providerThread,
                nativeContextEstimate,
                modelContextWindow: loaded.session.value.getModelContextWindow?.(
                  run.modelSelection,
                  thread.worktreePath,
                ),
              }),
              state.sent,
            );
            if (state.sentThisAttempt) return;
            if (state.uncertain) {
              yield* updateSteer({ signal: "unknown" });
              return;
            }
            text = state.sent
              ? knowledgeDelivery.composer.baseText
              : knowledgeDelivery.composer.text;
            yield* knowledgeDelivery.record("prepared");
            // Long budget/history reads must finish before the last source check.
            // Revalidation records a failed receipt itself when the source is stale.
            yield* knowledgeDelivery.revalidate;
            const refusedBeforeSend = knowledgeDelivery.settle("failed");
            const final = yield* load({ ...input, operation: "steer" }).pipe(
              Effect.tapError(() => refusedBeforeSend),
            );
            const nativeThreadId =
              originalAttempt?.nativeThreadId ??
              loaded.providerThread.nativeThreadRef?.nativeId ??
              null;
            if (
              final.providerTurn.runAttemptId !== attemptId ||
              final.context.run?.activeAttemptId !== attemptId ||
              (final.providerThread.nativeThreadRef?.nativeId ?? null) !== nativeThreadId
            ) {
              yield* refusedBeforeSend;
              return yield* new ProviderTurnControlError({
                threadId: input.threadId,
                operation: "steer",
                providerTurnId: input.providerTurnId,
                cause: "The steering destination changed before the message was delivered.",
              });
            }
          }
          const appContext = yield* McpAppModelContext.forProvider(
            mcpAppModelContext,
            input.threadId,
          );
          const providerText = formatMessageWithProvenance(text, provenance, purpose);
          const session = loaded.session.value;
          const userSteer =
            message.delegatedCompletion === undefined && message.notification === undefined;
          const sendSteer = Effect.fn("ProviderTurnControlService.sendSteer")(function* (
            pluginContext: string,
          ) {
            yield* authorizeSteer;
            if (userSteer) {
              const claimed = yield* updateSteer({
                signal: "offer",
                attemptId: loaded.providerTurn.runAttemptId,
              });
              // Stop or archive can commit while the writer publishes the claim. Minimize the
              // remaining gap between this read and the first provider call.
              const item = claimed
                ? yield* projections
                    .getTurnItem({
                      threadId: input.threadId,
                      itemId: derive.userTurnItem({ messageId: input.messageId }),
                    })
                    .pipe(
                      Effect.mapError(steerError),
                      Effect.tapError(() => updateSteer({ signal: "refused" })),
                    )
                : undefined;
              if (
                !item ||
                !isPendingSteer(item) ||
                item.steerUnsent ||
                item.providerTurnId !== input.providerTurnId
              )
                return yield* new ProviderTurnControlError({
                  threadId: input.threadId,
                  operation: "steer",
                  providerTurnId: input.providerTurnId,
                  steerDeclined: true,
                });
            }
            return yield* session.steerTurn({
              threadId: input.threadId,
              runId: run.id,
              providerThread: loaded.providerThread,
              providerTurnId: loaded.providerTurn.id,
              ...(input.modelSelection === undefined
                ? {}
                : { modelSelection: input.modelSelection }),
              ...(appContext.length === 0 ? {} : { appContext }),
              message: {
                messageId: message.id,
                text:
                  pluginContext === ""
                    ? providerText
                    : withInlineContext(pluginContext, providerText),
                attachments: message.attachments,
                createdBy: message.createdBy,
                creationSource: message.creationSource,
                ...(message.scheduledTaskId === undefined
                  ? {}
                  : { scheduledTaskId: message.scheduledTaskId }),
                ...(message.senderThreadId === undefined
                  ? {}
                  : { senderThreadId: message.senderThreadId }),
                ...(message.linkedSender === undefined
                  ? {}
                  : { linkedSender: message.linkedSender }),
              },
            });
          });
          const dispatch = yield* steerWithPluginContext({
            input,
            loaded,
            run,
            message,
            providerText,
            authorize: authorizeSteer,
            send: sendSteer,
          });
          if (dispatch === undefined) return;
          const outcome = yield* dispatch.pipe(
            Effect.catch((cause) =>
              Effect.gen(function* () {
                // A declined steer, or plugin context refused at its final check, never
                // reached the provider.
                if (
                  Predicate.isTagged(cause, "ContextPreparationError") ||
                  Predicate.isTagged(cause, "ContextDeliveryError")
                ) {
                  yield* knowledgeDelivery?.settle("failed") ?? Effect.void;
                  if (Predicate.isTagged(cause, "ContextPreparationError")) yield* authorizeSteer;
                  return yield* new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "steer",
                    providerTurnId: input.providerTurnId,
                    cause,
                  });
                }
                if (isProviderTurnControlError(cause)) {
                  yield* knowledgeDelivery?.settle("failed") ?? Effect.void;
                  return yield* cause;
                }
                const refused =
                  Predicate.isTagged(cause, "ProviderAdapterSteerDeclinedError") ||
                  Predicate.isTagged(cause, "ProviderAdapterSteerRunUnsupportedError");
                const unsent = ProviderAdapter.providerInputWasNotSent(cause);
                yield* knowledgeDelivery?.settle(unsent ? "failed" : "uncertain") ?? Effect.void;
                // Child results and other wakes are offered until read, so those may repeat.
                if (userSteer) {
                  if (unsent) yield* updateSteer({ signal: "refused" });
                  else {
                    // A transport can still deliver a read event after an unclassified error.
                    // Leave the offer claimed until that receipt or the run's end. Never retry it.
                    if (
                      Predicate.isTagged(cause, "ProviderAdapterSteerRunError") &&
                      cause.deliveryUnknown === true
                    )
                      yield* updateSteer({ signal: "unknown" });
                    return "unconfirmed" as const;
                  }
                }
                if (refused)
                  return yield* new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "steer",
                    providerTurnId: input.providerTurnId,
                    steerDeclined: true,
                    cause,
                  });
                const current = yield* projections.getProviderControlContext(input.threadId, input);
                const status = current.providerTurn?.status;
                return yield* new ProviderTurnControlError({
                  threadId: input.threadId,
                  operation: "steer",
                  providerTurnId: input.providerTurnId,
                  turnCompleted: knowledgeDelivery === undefined && status === "completed",
                  cause,
                });
              }),
            ),
          );
          if (outcome !== "unconfirmed") yield* knowledgeDelivery?.settle("sent") ?? Effect.void;
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isProviderTurnControlError(cause)
                ? cause
                : new ProviderTurnControlError({
                    threadId: input.threadId,
                    operation: "steer",
                    providerTurnId: input.providerTurnId,
                    cause,
                  }),
            ),
          ),
      ),
    });
  }),
);
