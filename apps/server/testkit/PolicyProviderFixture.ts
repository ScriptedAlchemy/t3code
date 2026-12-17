import {
  MessageId,
  ProviderDriverKind,
  ProviderThreadId,
  ProviderTurnId,
  TurnItemId,
  type ProviderInstanceId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";

interface StartedTurn {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly text: string;
  readonly complete: (responseText?: string) => Effect.Effect<void>;
}

export class StartedTurns extends Context.Service<StartedTurns, Queue.Queue<StartedTurn>>()(
  "t3/testkit/PolicyProviderFixture/StartedTurns",
) {}

export const startedTurnsLayer = Layer.effect(StartedTurns, Queue.unbounded<StartedTurn>());
export const layerProvider = (providerInstanceId: ProviderInstanceId) =>
  ProviderAdapterRegistry.layerFromAdaptersEffect(
    Effect.gen(function* () {
      const started = yield* StartedTurns;
      const driver = ProviderDriverKind.make("codex");
      return [
        {
          instanceId: providerInstanceId,
          driver,
          getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
          openSession: (input) =>
            Effect.gen(function* () {
              const cwd = input.runtimePolicy.cwd;
              if (cwd === null) throw new Error("The fixture provider requires a workspace");
              const now = yield* DateTime.now;
              const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
              return {
                instanceId: providerInstanceId,
                driver,
                providerSessionId: input.providerSessionId,
                providerSession: {
                  id: input.providerSessionId,
                  driver,
                  providerInstanceId,
                  status: "ready",
                  cwd,
                  model: input.modelSelection.model,
                  capabilities: CodexProviderCapabilities,
                  createdAt: now,
                  updatedAt: now,
                  lastError: null,
                },
                events: Stream.fromQueue(events),
                ensureThread: ({ threadId }) =>
                  Effect.succeed({
                    id: ProviderThreadId.make(`provider-thread:${threadId}`),
                    driver,
                    providerInstanceId,
                    providerSessionId: input.providerSessionId,
                    appThreadId: threadId,
                    ownerNodeId: null,
                    nativeThreadRef: { driver, nativeId: threadId, strength: "strong" },
                    nativeConversationHeadRef: null,
                    status: "idle",
                    firstRunOrdinal: null,
                    lastRunOrdinal: null,
                    handoffIds: [],
                    forkedFrom: null,
                    createdAt: now,
                    updatedAt: now,
                  }),
                resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
                startTurn: (turn) =>
                  Effect.gen(function* () {
                    const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
                    yield* Queue.offer(events, {
                      type: "provider_turn.updated",
                      driver,
                      providerTurn: {
                        id: providerTurnId,
                        providerThreadId: turn.providerThread.id,
                        nodeId: turn.rootNodeId,
                        runAttemptId: turn.attemptId,
                        nativeTurnRef: { driver, nativeId: turn.attemptId, strength: "strong" },
                        ordinal: turn.providerTurnOrdinal,
                        status: "running",
                        startedAt: yield* DateTime.now,
                        completedAt: null,
                      },
                    });
                    yield* Queue.offer(started, {
                      threadId: turn.threadId,
                      runId: turn.runId,
                      text: turn.message.text,
                      complete: (responseText) =>
                        Effect.gen(function* () {
                          if (responseText !== undefined) {
                            const now = yield* DateTime.now;
                            yield* Queue.offer(events, {
                              type: "turn_item.updated",
                              driver,
                              turnItem: {
                                id: TurnItemId.make(`fixture-answer:${turn.runId}`),
                                type: "assistant_message",
                                messageId: MessageId.make(`fixture-answer:${turn.runId}`),
                                text: responseText,
                                phase: "final_answer",
                                streaming: false,
                                threadId: turn.threadId,
                                runId: turn.runId,
                                nodeId: turn.rootNodeId,
                                providerThreadId: turn.providerThread.id,
                                providerTurnId,
                                nativeItemRef: null,
                                parentItemId: null,
                                ordinal: 2,
                                status: "completed",
                                title: null,
                                startedAt: now,
                                completedAt: now,
                                updatedAt: now,
                              },
                            });
                          }
                          yield* Queue.offer(events, {
                            type: "turn.terminal",
                            driver,
                            providerThreadId: turn.providerThread.id,
                            providerTurnId,
                            runOrdinal: turn.runOrdinal,
                            status: "completed",
                            failure: null,
                            threadDisposition: "reusable",
                          });
                        }),
                    });
                  }),
                steerTurn: () => Effect.die("Unexpected steer"),
                interruptTurn: () => Effect.die("Unexpected interrupt"),
                respondToRuntimeRequest: () => Effect.die("Unexpected runtime request"),
                readThreadSnapshot: () => Effect.die("Unexpected snapshot read"),
                rollbackThread: () => Effect.die("Unexpected rollback"),
                forkThread: () => Effect.die("Unexpected fork"),
              };
            }),
        },
      ] satisfies ProviderAdapter.ProviderAdapter["Service"][];
    }),
  ).pipe(Layer.provide(startedTurnsLayer));

export const finishTurn = Effect.fn("PolicyProviderFixture.finishTurn")(function* (
  threadId: ThreadId,
  responseText?: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const started = yield* StartedTurns;
  yield* worker.drain();
  const turn = Option.getOrThrowWith(
    yield* Queue.poll(started),
    () => new Error("The provider did not start a turn"),
  );
  if (turn.threadId !== threadId)
    throw new Error(`The provider started a turn for ${turn.threadId} instead of ${threadId}`);
  yield* turn.complete(responseText);
  yield* orchestrator.streamStoredEvents.pipe(
    Stream.filter(
      ({ event }) =>
        event.threadId === threadId &&
        event.type === "run.updated" &&
        event.runId === turn.runId &&
        event.payload.status === "completed",
    ),
    Stream.take(1),
    Stream.runDrain,
  );
  return turn.runId;
});
