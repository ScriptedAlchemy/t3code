import { ProviderTurnId, type RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderTurn } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";

export const makeControlledProvider = Effect.fn("ControlledProvider.make")(function* (
  providerInstanceId: ProviderInstanceId,
  options: {
    readonly beforeStart?: (
      input: ProviderAdapter.ProviderAdapterTurnInput,
    ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterError>;
    readonly onSteer?: (
      input: ProviderAdapter.ProviderAdapterSteerInput,
    ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterError>;
    /** The agent takes steers, but nothing reports that it read them. */
    readonly leavesSteersUnread?: boolean;
    /** The provider's own record names every steer as read. */
    readonly recordsSteersAsRead?: boolean;
    readonly beforeExact?: Effect.Effect<void>;
    readonly beforeGeneric?: Effect.Effect<void>;
    readonly onGeneric?: (
      input: ProviderAdapter.ProviderAdapterInterruptInput,
    ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterError>;
    readonly failExact?: boolean;
    /** Supports the exact stop but cannot use it for the running turn, as Codex with a goal. */
    readonly declinesExact?: boolean;
    readonly failExactFor?: number;
    readonly supportsExact?: boolean;
    readonly supportsInterrupt?: boolean;
    readonly supportsSteering?: boolean;
    /** Waits before answering a start; the provider goes on even if its caller gives up. */
    readonly answerStart?: (input: ProviderAdapter.ProviderAdapterTurnInput) => Effect.Effect<void>;
  } = {},
) {
  const driver = ProviderDriverKind.make("codex");
  const exactFailuresLeft = yield* Ref.make(options.failExactFor ?? 0);
  const exactCalls = yield* Ref.make<
    ReadonlyArray<ProviderAdapter.ProviderAdapterExactInterruptInput>
  >([]);
  const genericCalls = yield* Ref.make<
    ReadonlyArray<ProviderAdapter.ProviderAdapterInterruptInput>
  >([]);
  const executions = new Map<
    RunId,
    {
      readonly input: ProviderAdapter.ProviderAdapterTurnInput;
      readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>;
      turn: OrchestrationV2ProviderTurn;
    }
  >();
  const matchesExecution = (
    input: Omit<ProviderAdapter.ProviderAdapterExactInterruptInput, "isCurrent">,
  ) => {
    const execution = executions.get(input.runId);
    return (
      execution?.turn.status === "running" &&
      execution.input.threadId === input.threadId &&
      execution.input.attemptId === input.attemptId &&
      execution.turn.id === input.providerTurnId &&
      execution.turn.providerThreadId === input.providerThread.id &&
      execution.turn.nativeTurnRef?.nativeId === input.nativeTurnId &&
      execution.input.providerThread.nativeThreadRef?.nativeId === input.nativeThreadId
    );
  };
  const finish = Effect.fn("ControlledProvider.finish")(function* (
    runId: RunId,
    status: "completed" | "interrupted" | "failed",
  ) {
    const execution = executions.get(runId);
    if (execution === undefined) return yield* Effect.die(`Missing fixture provider run ${runId}.`);
    const now = yield* DateTime.now;
    execution.turn = { ...execution.turn, status, completedAt: now };
    yield* Queue.offer(execution.events, {
      type: "provider_turn.updated",
      driver,
      threadId: execution.input.threadId,
      providerTurn: execution.turn,
    });
    yield* Queue.offer(execution.events, {
      type: "turn.terminal",
      driver,
      providerThreadId: execution.turn.providerThreadId,
      providerTurnId: execution.turn.id,
      runOrdinal: execution.input.runOrdinal,
      ...(status === "failed"
        ? {
            status,
            failureItemOrdinal: 1,
            failure: {
              class: "validation_error",
              message: "The provider rejected the original prompt.",
              code: null,
              retryable: false,
            },
          }
        : { status, failure: null }),
      threadDisposition: "reusable",
    });
  });
  const reportSteer = Effect.fn("ControlledProvider.reportSteer")(function* (
    input: ProviderAdapter.ProviderAdapterSteerInput,
    status: "pending" | "completed",
  ) {
    const execution = executions.get(input.runId);
    if (execution === undefined)
      return yield* Effect.die(`Missing fixture provider run ${input.runId}.`);
    yield* Queue.offer(execution.events, {
      type: "steer.updated",
      driver,
      threadId: input.threadId,
      runId: input.runId,
      messageId: input.message.messageId,
      status,
    });
  });
  const capabilities = {
    ...CodexProviderCapabilities,
    turns: {
      ...CodexProviderCapabilities.turns,
      supportsInterrupt: options.supportsInterrupt ?? true,
      ...(options.supportsSteering === false
        ? { supportsActiveSteering: false, supportsSteeringByInterruptRestart: false }
        : {}),
    },
  };
  const adapter = ProviderAdapter.ProviderAdapter.of({
    ...(options.recordsSteersAsRead === true && {
      readSteers: ({ steers }) => Effect.succeed(steers.map((steer) => steer.messageId)),
    }),
    instanceId: providerInstanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (opened) =>
      Effect.gen(function* () {
        const cwd = opened.runtimePolicy.cwd;
        if (cwd === null) return yield* Effect.die("The fixture requires a workspace.");
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        yield* Effect.addFinalizer(() => Queue.shutdown(events));
        return {
          instanceId: providerInstanceId,
          driver,
          providerSessionId: opened.providerSessionId,
          providerSession: {
            id: opened.providerSessionId,
            providerInstanceId,
            driver,
            status: "ready",
            cwd,
            model: opened.modelSelection.model,
            capabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          hasPendingBackgroundWork: Effect.succeed(false),
          hasPendingBackgroundWorkForThread: () => Effect.succeed(false),
          ensureThread: (input) =>
            input.existingProviderThread === undefined
              ? Effect.die("The fixture requires the host's persisted provider thread.")
              : Effect.succeed({
                  ...input.existingProviderThread,
                  providerSessionId: opened.providerSessionId,
                  nativeThreadRef: {
                    driver,
                    nativeId: `native:${input.existingProviderThread.id}`,
                    strength: "strong",
                  },
                  status: "idle",
                }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (input) =>
            Effect.gen(function* () {
              const startedAt = yield* DateTime.now;
              const turn: OrchestrationV2ProviderTurn = {
                id: ProviderTurnId.make(`child-work:turn:${input.attemptId}`),
                providerThreadId: input.providerThread.id,
                nodeId: input.rootNodeId,
                runAttemptId: input.attemptId,
                nativeTurnRef: {
                  driver,
                  nativeId: `native:${input.attemptId}`,
                  strength: "strong",
                },
                ordinal: input.providerTurnOrdinal,
                status: "running",
                startedAt,
                completedAt: null,
              };
              executions.set(input.runId, { input, turn, events });
              yield* options.beforeStart?.(input) ?? Effect.void;
              const answered = yield* Effect.forkDetach(
                (options.answerStart?.(input) ?? Effect.void).pipe(
                  Effect.andThen(
                    Queue.offer(events, {
                      type: "provider_turn.updated",
                      driver,
                      threadId: input.threadId,
                      providerTurn: turn,
                    }),
                  ),
                ),
                { startImmediately: true },
              );
              yield* Fiber.join(answered);
            }),
          // Like Codex, reports the steer as waiting to be read before sending it.
          steerTurn: (input) =>
            options.onSteer === undefined
              ? Effect.die("The fixture must not steer another execution.")
              : reportSteer(input, "pending").pipe(
                  Effect.andThen(options.onSteer(input)),
                  Effect.andThen(
                    options.leavesSteersUnread === true
                      ? Effect.void
                      : reportSteer(input, "completed"),
                  ),
                ),
          interruptTurn: (input) =>
            Effect.gen(function* () {
              yield* Ref.update(genericCalls, (calls) => [...calls, input]);
              yield* options.beforeGeneric ?? Effect.void;
              yield* options.onGeneric?.(input) ?? Effect.void;
              const execution = [...executions.values()].find(
                (entry) =>
                  entry.turn.providerThreadId === input.providerThread.id &&
                  entry.turn.id === input.providerTurnId &&
                  entry.turn.status === "running",
              );
              if (execution === undefined)
                return yield* Effect.die("Generic Stop requires an active fixture turn.");
              yield* finish(execution.input.runId, "interrupted");
            }),
          ...(options.supportsExact === false
            ? {}
            : {
                exactInterrupt: {
                  canInterrupt: (
                    input: Omit<ProviderAdapter.ProviderAdapterExactInterruptInput, "isCurrent">,
                  ) => Effect.sync(() => options.declinesExact !== true && matchesExecution(input)),
                  interrupt: (input: ProviderAdapter.ProviderAdapterExactInterruptInput) =>
                    Effect.gen(function* () {
                      yield* options.beforeExact ?? Effect.void;
                      if (!(yield* input.isCurrent)) return "stale" as const;
                      if (!matchesExecution(input)) return "stale" as const;
                      yield* Ref.update(exactCalls, (calls) => [...calls, input]);
                      const exhaustible =
                        (yield* Ref.getAndUpdate(exactFailuresLeft, (left) =>
                          Math.max(0, left - 1),
                        )) > 0;
                      if (options.failExact === true || exhaustible) {
                        return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                          driver,
                          providerThreadId: input.providerThread.id,
                          providerTurnId: input.providerTurnId,
                          timeoutMs: 1,
                        });
                      }
                      yield* finish(input.runId, "interrupted");
                      return "interrupted" as const;
                    }),
                },
              }),
          unloadThread: () => Effect.void,
          respondToRuntimeRequest: () => Effect.die("No approval is pending in this fixture."),
          readThreadSnapshot: ({ providerThread }) =>
            Effect.succeed({ providerThread, messages: [], runtimeRequests: [] }),
          rollbackThread: () => Effect.die("The interruption must not roll back a thread."),
          forkThread: () => Effect.die("The active source uses portable context in this fixture."),
        } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
      }),
  });
  return {
    layer: ProviderAdapterRegistry.layerSingle(adapter),
    finish,
    exactCalls,
    genericCalls,
  };
});
