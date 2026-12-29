import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it, rs } from "effect-rstest";
import { CommandId, MessageId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ServerSettings from "../serverSettings.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as EffectWorker from "./EffectWorker.ts";
import { projectThreadProjectionForWire } from "./WireProjection.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import { CLAUDE_MODEL_SELECTION, CODEX_MODEL_SELECTION } from "../../testkit/fixtures/shared.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import {
  threadId,
  projectId,
  CODEX_DRIVER,
  CLAUDE_DRIVER,
  layerTitleProject,
  type CapturedTurn,
  makeTestAdapter,
  waitForIdle,
  unverifiedReplacementHarness,
} from "../../testkit/ProviderSwitchHarness.ts";

describe("conversation history across a handoff", () => {
  // A held message keeps its history item while its run waits or after it is deleted. A run stopped
  // after it started can be stored as cancelled too, but the agent worked in it, so it must stay.
  it.live.each([
    ["deleted from the queue", "a fresh session"],
    ["deleted after a restart held it", "a fresh session"],
    ["deleted after a restart held it", "another provider the running turn is moved to"],
    ["waiting after a restart held it", "a fresh session"],
    ["waiting after a restart held it", "another provider the running turn is moved to"],
  ] as const)("keeps a message %s out of the history for %s", ([fate, destination]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const held = fate !== "deleted from the queue";
        const waiting = fate === "waiting after a restart held it";
        const moved = destination !== "a fresh session";
        const name = `unsent-${waiting ? "waiting" : held ? "held" : "queued"}-${moved ? "moved" : "fresh"}`;
        const cwd = yield* checkpointWorkspace(name);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const failResumeOnce = yield* Ref.make(false);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilities,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: { 3: "WORK_BEFORE_THE_STOP" },
            capturedTurns,
            failResumeOnce,
            nativeThreadGeneration: yield* Ref.make(0),
            ...(held && !moved ? {} : { holdFirstTurn: started, releaseFirstTurn: release }),
            ...(moved ? { holdRunOrdinal: 3 } : {}),
            ...(held ? {} : { cancelledRunOrdinals: new Set([3]) }),
            ...(moved
              ? {
                  heldRunningToolCall: {
                    id: TurnItemId.make(`${name}:tool`),
                    toolName: "Read",
                  },
                }
              : {}),
          }),
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const send = (
            text: string,
            modelSelection: ModelSelection,
            dispatchMode: Extract<
              Parameters<typeof orchestrator.dispatch>[0],
              { readonly type: "message.dispatch" }
            >["dispatchMode"],
          ) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`${name}:${text}`),
              threadId,
              messageId: MessageId.make(`${name}:${text}`),
              createdBy: "user",
              creationSource: "web",
              text,
              attachments: [],
              modelSelection,
              dispatchMode,
            });
          const deleteNewest = Effect.gen(function* () {
            const run = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
            assert.equal(run.status, "queued");
            yield* orchestrator.dispatch({
              type: "queued-run.cancel",
              commandId: CommandId.make(`${name}:delete`),
              threadId,
              runId: run.id,
            });
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`${name}:create`),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: name,
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          const now = { type: "start_immediately" } as const;
          const queue = { type: "queue_after_active" } as const;
          if (held) {
            yield* send("FIRST_REQUEST", CODEX_MODEL_SELECTION, now);
            yield* worker.drain();
            yield* waitForIdle(threadId);
            yield* worker.drain();
            // No worker is running, so the restart finds this message unstarted.
            yield* send("UNSENT_REQUEST", CODEX_MODEL_SELECTION, now);
            yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService.use(
              (recovery) => recovery.recover,
            );
            if (!waiting) yield* deleteNewest;
            yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
            if (moved) {
              yield* send("MOVED_REQUEST", CODEX_MODEL_SELECTION, now);
              // The turn can only be moved once its provider turn is stored.
              yield* orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "turn-item.updated" && event.payload.type === "dynamic_tool",
                ),
                Stream.runHead,
              );
            }
          } else {
            yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
            yield* send("FIRST_REQUEST", CODEX_MODEL_SELECTION, now);
            yield* Deferred.await(started);
            yield* send("UNSENT_REQUEST", CODEX_MODEL_SELECTION, queue);
            yield* deleteNewest;
            yield* send("STOPPED_REQUEST", CODEX_MODEL_SELECTION, queue);
            yield* Deferred.succeed(release, undefined);
            yield* waitForIdle(threadId);
          }

          const before = yield* orchestrator.getThreadProjection(threadId);
          const loseSession = Effect.gen(function* () {
            yield* worker.drain();
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make(`${name}:detach:${(yield* Ref.get(capturedTurns)).length}`),
              threadId,
              providerSessionId: before.providerThreads[0]!.providerSessionId!,
            });
            yield* worker.drain();
            yield* Ref.set(failResumeOnce, true);
          });
          if (moved) {
            yield* send("NEXT_REQUEST", CLAUDE_MODEL_SELECTION, {
              type: "restart_active",
              targetRunId: before.runs[2]!.id,
            });
            yield* Deferred.succeed(release, undefined);
          } else {
            yield* loseSession;
            yield* send("NEXT_REQUEST", CODEX_MODEL_SELECTION, now);
          }
          yield* waitForIdle(threadId);

          const turns = yield* Ref.get(capturedTurns);
          const prompt = turns.find((turn) => turn.text.endsWith("NEXT_REQUEST"))!;
          assert.include(prompt.text, "Context handoff (full_thread_summary)");
          assert.include(prompt.text, "NEXT_REQUEST");
          assert.lengthOf(prompt.text.split("\nFIRST_REQUEST"), 2);
          if (!held) {
            assert.lengthOf(prompt.text.split("\nSTOPPED_REQUEST"), 2);
            assert.lengthOf(prompt.text.split("WORK_BEFORE_THE_STOP"), 2);
          }
          // Neither its text nor its item ID, which the agent could read back.
          assert.notInclude(prompt.text, "UNSENT_REQUEST");

          // A waiting message is sent once as its own turn, and is history from then on.
          assert.lengthOf(
            turns.filter((turn) => turn.text.endsWith("UNSENT_REQUEST")),
            waiting ? 1 : 0,
          );
          if (waiting && !moved) yield* loseSession;
          yield* send("LATER_REQUEST", prompt.modelSelection, now);
          yield* waitForIdle(threadId);
          const later = (yield* Ref.get(capturedTurns)).at(-1)!;
          if (waiting) {
            assert.lengthOf(later.text.split("\nUNSENT_REQUEST"), 2);
            if (!moved) assert.lengthOf(later.text.split("\nNEXT_REQUEST"), 2);
          } else {
            assert.equal(later.nativeThreadId, prompt.nativeThreadId);
            assert.equal(later.text, "LATER_REQUEST");
          }
        }).pipe(
          // Stops the effect worker before the layer removes the workspace it writes to.
          Effect.scoped,
          Effect.provide(
            ProviderRuntimeRecoveryService.layer.pipe(
              Layer.provide(
                Layer.mergeAll(IdAllocator.layer, ServerSettings.layerTest(), layerRegistry),
              ),
              Layer.provide(SqlitePersistence.layerMemory),
              Layer.provide(SecureRandom.layerWebCrypto),
              Layer.provideMerge(
                ProviderReplayHarness.layerWithRegistry(
                  {
                    name,
                    runtimePolicyOverride: {
                      cwd,
                      approvalPolicy: "never",
                      sandboxPolicy: { type: "readOnly" },
                    },
                  },
                  layerRegistry,
                  { runEffectWorker: false },
                ),
              ),
            ),
          ),
        );
      }),
    ),
  );

  it.live("moves a running turn to another provider without the runs that were rolled back", () =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const failResumeOnce = yield* Ref.make(false);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* unverifiedReplacementHarness(
        "moved-turn-rollback",
        [
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilities,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            rollback: "truncates",
            holdFirstTurn: started,
            releaseFirstTurn: release,
            holdRunOrdinal: 3,
            heldRunningToolCall: {
              id: TurnItemId.make("moved-turn-rollback:tool"),
              toolName: "Read",
            },
          }),
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            rollback: "truncates",
            failResumeOnce,
            nativeThreadGeneration: yield* Ref.make(0),
          }),
        ],
        ({ orchestrator, worker, dispatchRequest }) =>
          Effect.gen(function* () {
            const eventSink = yield* EventSink.EventSinkV2;
            const settle = waitForIdle(threadId).pipe(
              Effect.andThen(worker.drain()),
              Effect.andThen(orchestrator.getThreadProjection(threadId)),
            );
            // Asks for a rollback and returns a wait for its outcome: rolled back, or refused.
            const rollbackTo = Effect.fn("rollbackTo")(function* (name: string, ordinal: number) {
              const { checkpoints } = yield* orchestrator.getThreadProjection(threadId);
              const target = checkpoints.find(
                ({ appRunOrdinal, status }) => appRunOrdinal === ordinal && status === "ready",
              )!;
              const commandId = CommandId.make(`moved-turn-rollback:${name}`);
              const afterSequence = yield* eventSink.latestSequence();
              yield* orchestrator.dispatch({
                type: "checkpoint.rollback",
                commandId,
                threadId,
                scopeId: target.scopeId,
                checkpointId: target.id,
                restoreFiles: false,
              });
              return eventSink.stream({ afterSequence }).pipe(
                Stream.filter(
                  ({ event }) =>
                    (event.type === "run.updated" &&
                      event.payload.status === "rolled_back" &&
                      event.payload.ordinal === ordinal + 1) ||
                    (event.type === "thread.metadata-updated" &&
                      event.payload.rollbackFailure?.requestId === commandId),
                ),
                Stream.runHead,
              );
            });
            const requestsIn = (text: string) =>
              [...text.matchAll(/^Request \d$/gm)].map(([request]) => request);

            yield* dispatchRequest(1, CODEX_MODEL_SELECTION);
            yield* settle;
            yield* dispatchRequest(2, CODEX_MODEL_SELECTION);
            yield* settle;
            yield* yield* rollbackTo("before", 1);
            yield* worker.drain();
            yield* dispatchRequest(3, CODEX_MODEL_SELECTION);
            // The turn can only be moved once its provider turn is stored.
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "turn-item.updated" && event.payload.type === "dynamic_tool",
              ),
              Stream.runHead,
            );
            const running = yield* orchestrator.getThreadProjection(threadId);
            assert.deepEqual(
              running.runs.map(({ status }) => status),
              ["completed", "rolled_back", "running"],
            );
            // The turn is moved before this rollback gets to run.
            const refusal = yield* rollbackTo("during", 1);
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("moved-turn-rollback:move"),
              threadId,
              messageId: MessageId.make("moved-turn-rollback:move"),
              createdBy: "user",
              creationSource: "web",
              text: "Request 4",
              attachments: [],
              modelSelection: CLAUDE_MODEL_SELECTION,
              dispatchMode: { type: "restart_active", targetRunId: running.runs[2]!.id },
            });
            yield* Deferred.succeed(release, undefined);
            assert.equal(
              Option.getOrThrow(yield* refusal).event.type,
              "thread.metadata-updated",
              "a rollback asked for before the move must not apply after it",
            );
            const afterMove = yield* settle;
            assert.deepEqual(
              afterMove.runs.map(({ status }) => status),
              ["completed", "rolled_back", "completed"],
            );
            const moved = (yield* Ref.get(capturedTurns)).at(-1)!;
            assert.equal(moved.driver, CLAUDE_DRIVER);
            assert.deepEqual(requestsIn(moved.text), ["Request 1", "Request 3", "Request 4"]);
            assert.include(moved.text, "codex response for run 1");
            assert.notInclude(moved.text, "codex response for run 2");

            // A run rolled back after the move leaves the history too, and the moved turn stays.
            yield* dispatchRequest(5, CLAUDE_MODEL_SELECTION);
            yield* settle;
            yield* yield* rollbackTo("after", 3);
            const { providerThreads, thread } = yield* settle;
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("moved-turn-rollback:detach"),
              threadId,
              providerSessionId: providerThreads.find(
                ({ id }) => id === thread.activeProviderThreadId,
              )!.providerSessionId!,
            });
            yield* worker.drain();
            yield* Ref.set(failResumeOnce, true);
            yield* dispatchRequest(6, CLAUDE_MODEL_SELECTION);
            yield* settle;
            const fresh = (yield* Ref.get(capturedTurns)).at(-1)!;
            assert.notEqual(fresh.nativeThreadId, moved.nativeThreadId);
            assert.deepEqual(requestsIn(fresh.text), [
              "Request 1",
              "Request 3",
              "Request 4",
              "Request 6",
            ]);
          }),
      );
    }),
  );

  it.live.each([
    ["the first turn of a fork", false, 1, false],
    ["a later turn of a fork", false, 3, false],
    ["a later turn of a side chat", true, 3, false],
    ["a later turn of a cleared fork", false, 3, true],
  ] as const)("moves %s with the history it inherited or kept", ([, sideChat, turn, cleared]) =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const name = `moved-inherited-${sideChat ? "side" : cleared ? "cleared" : "fork"}-${turn}`;
      const forkId = ThreadId.make(`thread:${name}`);
      yield* unverifiedReplacementHarness(
        name,
        [
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilities,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            rollback: "truncates",
            holdFirstTurn: started,
            releaseFirstTurn: release,
            holdRunOrdinal: turn,
            holdThreadId: forkId,
            heldRunningToolCall: { id: TurnItemId.make("moved-inherited:tool"), toolName: "Read" },
          }),
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
          }),
        ],
        ({ orchestrator, worker, dispatchRequest }) =>
          Effect.gen(function* () {
            const settle = (target: ThreadId) =>
              waitForIdle(target).pipe(
                Effect.andThen(worker.drain()),
                Effect.andThen(orchestrator.getThreadProjection(target)),
              );
            const rollbackToFirst = Effect.fn("rollbackToFirst")(function* (target: ThreadId) {
              const { checkpoints } = yield* orchestrator.getThreadProjection(target);
              const kept = checkpoints.find(
                ({ appRunOrdinal, status }) => appRunOrdinal === 1 && status === "ready",
              )!;
              yield* orchestrator.dispatch({
                type: "checkpoint.rollback",
                commandId: CommandId.make(`moved-inherited:rollback:${target}`),
                threadId: target,
                scopeId: kept.scopeId,
                checkpointId: kept.id,
                restoreFiles: false,
              });
              yield* orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.threadId === target &&
                    event.payload.status === "rolled_back",
                ),
                Stream.runHead,
              );
              yield* worker.drain();
            });
            const send = (ordinal: number, modelSelection: ModelSelection, targetRunId?: RunId) =>
              orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`moved-inherited:${ordinal}`),
                threadId: forkId,
                messageId: MessageId.make(`moved-inherited:${ordinal}`),
                createdBy: "user",
                creationSource: "web",
                text: `Own ${ordinal}`,
                attachments: [],
                modelSelection,
                ...(cleared && ordinal === 2 ? { freshContext: true } : {}),
                dispatchMode:
                  targetRunId === undefined
                    ? { type: "start_immediately" }
                    : { type: "restart_active", targetRunId },
              });

            yield* dispatchRequest(1, CODEX_MODEL_SELECTION);
            yield* settle(threadId);
            yield* dispatchRequest(2, CODEX_MODEL_SELECTION);
            const source = yield* settle(threadId);
            yield* orchestrator.dispatch({
              type: "thread.fork",
              commandId: CommandId.make("moved-inherited:fork"),
              sourceThreadId: threadId,
              targetThreadId: forkId,
              sourcePoint: { type: "run", runId: source.runs[1]!.id },
              ...(sideChat ? { sideChat: true } : {}),
              createdBy: "user",
              creationSource: "web",
            });
            // The fork keeps a run its source rolls back later, and drops its own.
            yield* rollbackToFirst(threadId);
            if (turn === 3) {
              yield* send(1, CODEX_MODEL_SELECTION);
              yield* settle(forkId);
              yield* send(2, CODEX_MODEL_SELECTION);
              yield* settle(forkId);
              if (!sideChat && !cleared) yield* rollbackToFirst(forkId);
            }
            yield* send(turn, CODEX_MODEL_SELECTION);
            // The turn can only be moved once its provider turn is stored.
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "turn-item.updated" && event.payload.type === "dynamic_tool",
              ),
              Stream.runHead,
            );
            const { runs } = yield* orchestrator.getThreadProjection(forkId);
            yield* send(4, CLAUDE_MODEL_SELECTION, runs[turn - 1]!.id);
            yield* Deferred.succeed(release, undefined);
            yield* settle(forkId);

            const moved = (yield* Ref.get(capturedTurns)).at(-1)!;
            assert.equal(moved.driver, CLAUDE_DRIVER);
            const own = cleared
              ? [2, 3, 4]
              : turn === 1
                ? [1, 4]
                : sideChat
                  ? [1, 2, 3, 4]
                  : [1, 3, 4];
            assert.deepEqual(moved.text.match(/^(?:Request|Own) \d$/gm), [
              ...(cleared ? [] : ["Request 1", "Request 2"]),
              ...own.map((ordinal) => `Own ${ordinal}`),
            ]);
          }),
      );
    }),
  );

  // The user restarts a turn that a queued message started, and the server stops before it sends
  // the new prompt. The run waits again, but its first message was delivered.
  // Older servers stored a failed turn without a checkpoint. The next turn's baseline is then the
  // only place to rewind to, and it holds no files.
  it.live.each([
    "is edited",
    "is edited and the edit is refused",
    "is replaced by a slash command",
    "is edited and its delivery is not recorded",
  ] as const)("resends the history when the first prompt after an old failed turn %s", (edit) =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const refuseStartOnce = yield* Ref.make(false);
      const failResumeOnce = yield* Ref.make(false);
      const nativeThreadGeneration = yield* Ref.make(0);
      yield* unverifiedReplacementHarness(
        "failed-turn-without-checkpoint",
        [
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            failedRunOrdinals: new Set([1]),
          }),
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilities,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            rollback: "truncates",
            refuseStartOnce,
            failResumeOnce,
            nativeThreadGeneration,
          }),
        ],
        ({ orchestrator, worker, dispatchRequest, awaitSettled }) =>
          Effect.gen(function* () {
            const sink = yield* EventSink.EventSinkV2;
            const write = sink.writeIfRunCurrent;
            const withoutCapture = rs.spyOn(sink, "writeIfRunCurrent").mockImplementation((input) =>
              write({
                ...input,
                effects: (input.effects ?? []).filter(
                  ({ request }) => request.type !== "checkpoint.capture",
                ),
              }),
            );
            yield* dispatchRequest(1, CLAUDE_MODEL_SELECTION).pipe(
              Effect.andThen(awaitSettled(1)),
              Effect.ensuring(Effect.sync(() => withoutCapture.mockRestore())),
            );
            for (const ordinal of [2, 3]) {
              yield* dispatchRequest(ordinal, CODEX_MODEL_SELECTION);
              yield* awaitSettled(ordinal);
            }
            const before = yield* orchestrator.getThreadProjection(threadId);
            assert.deepEqual(
              before.runs.map(({ status, checkpointId }) => [status, checkpointId !== null]),
              [
                ["failed", false],
                ["completed", true],
                ["completed", true],
              ],
            );

            const baseline = projectThreadProjectionForWire(before).checkpoints.find(
              ({ appRunOrdinal, ordinalWithinScope }) =>
                appRunOrdinal === null && ordinalWithinScope === 1,
            )!;
            assert.isTrue(baseline.conversationOnly);
            const rewind = (restoreFiles: boolean) =>
              orchestrator.dispatch({
                type: "checkpoint.rollback",
                commandId: CommandId.make(`failed-turn-without-checkpoint:rewind:${restoreFiles}`),
                threadId,
                scopeId: baseline.scopeId,
                checkpointId: baseline.id,
                restoreFiles,
              });
            const refused = yield* Effect.flip(rewind(true));
            assert.include(String(refused.cause), "no file checkpoint");
            yield* rewind(false);
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  (event.type === "run.updated" &&
                    event.payload.ordinal === 3 &&
                    event.payload.status === "rolled_back") ||
                  (event.type === "thread.metadata-updated" &&
                    event.payload.rollbackFailure != null),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
            assert.deepEqual(
              (yield* orchestrator.getThreadProjection(threadId)).runs.map(({ status }) => status),
              ["failed", "rolled_back", "rolled_back"],
            );

            const request = (ordinal: number) =>
              dispatchRequest(ordinal, CODEX_MODEL_SELECTION).pipe(
                Effect.andThen(awaitSettled(ordinal)),
              );
            const last = Ref.get(capturedTurns).pipe(Effect.map((turns) => turns.at(-1)!));
            const expectHistory = (text: string, ordinals: ReadonlyArray<number>) =>
              assert.deepEqual(
                [...text.matchAll(/^Request \d$/gm)].map(([line]) => line),
                ordinals.map((ordinal) => `Request ${ordinal}`),
              );
            if (edit === "is edited") {
              yield* request(4);
              expectHistory((yield* last).text, [1, 4]);
            } else if (edit === "is edited and the edit is refused") {
              yield* Ref.set(refuseStartOnce, true);
              yield* request(4);
              const { runs, providerThreads, thread } =
                yield* orchestrator.getThreadProjection(threadId);
              assert.equal(runs.at(-1)!.status, "failed");
              yield* orchestrator.dispatch({
                type: "provider-session.detach",
                commandId: CommandId.make("failed-turn-without-checkpoint:detach"),
                threadId,
                providerSessionId: providerThreads.find(
                  ({ id }) => id === thread.activeProviderThreadId,
                )!.providerSessionId!,
              });
              yield* worker.drain();
              yield* Ref.set(failResumeOnce, true);
              // A fresh session still needs the edit that no provider accepted.
              yield* request(5);
              expectHistory((yield* last).text, [1, 4, 5]);
            } else if (edit === "is replaced by a slash command") {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("failed-turn-without-checkpoint:slash"),
                threadId,
                messageId: MessageId.make("failed-turn-without-checkpoint:slash"),
                createdBy: "user",
                creationSource: "web",
                text: "/goal ship it",
                attachments: [],
                modelSelection: CODEX_MODEL_SELECTION,
                dispatchMode: { type: "start_immediately" },
              });
              yield* awaitSettled(4);
              const slash = yield* last;
              assert.equal(slash.text, "/goal ship it");
              yield* request(5);
              const prompt = yield* last;
              assert.equal(prompt.nativeThreadId, slash.nativeThreadId);
              expectHistory(prompt.text, [1, 5]);
            } else {
              const record = sink.write;
              const unrecorded = rs
                .spyOn(sink, "write")
                .mockImplementation((input) =>
                  input.events.some(
                    (event) =>
                      event.type === "context-handoff.updated" &&
                      event.payload.delivery?.status === "inline",
                  )
                    ? Effect.fail(
                        new EventSink.EventSinkWriteError({ eventCount: input.events.length }),
                      )
                    : record(input),
                );
              yield* request(4).pipe(Effect.ensuring(Effect.sync(() => unrecorded.mockRestore())));
              const accepted = yield* last;
              assert.equal(
                (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!.status,
                "completed",
              );
              yield* request(5);
              const recovered = yield* last;
              assert.notEqual(recovered.nativeThreadId, accepted.nativeThreadId);
              expectHistory(recovered.text, [1, 4, 5]);
            }
          }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.for([
    ["kept", "another provider"],
    ["kept", "a replacement session"],
    ["kept", "the provider its replacement was moved to"],
    ["kept", "the session it left for another provider"],
    ["rolled back", "another provider"],
    ["rolled back", "a replacement session"],
  ] as const)(
    "after an unsent replacement is deleted, tells a message that is %s to %s",
    ([fate, destination], ctx) => {
      const test = Effect.scoped(
        Effect.gen(function* () {
          const switched = destination === "another provider";
          // The unsent message also moved the turn to another provider.
          const moved = destination.startsWith("the ");
          const returns = destination === "the session it left for another provider";
          const name = `replaced-${fate === "kept" ? "kept" : "rewound"}-${destination.replaceAll(" ", "-")}`;
          const cwd = yield* checkpointWorkspace(name);
          const layerDatabase = SqlitePersistence.layerMemory.pipe(
            Layer.provide(NodeServices.layer),
          );
          const titleRequests: Array<string> = [];
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
          const failResumeOnce = yield* Ref.make(false);
          const started = yield* Deferred.make<void>();
          const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
            makeTestAdapter({
              instanceId: CODEX_MODEL_SELECTION.instanceId,
              driver: CODEX_DRIVER,
              capabilities: CodexProviderCapabilities,
              modelSelection: CODEX_MODEL_SELECTION,
              responseByRunOrdinal: {},
              capturedTurns,
              failResumeOnce,
              nativeThreadGeneration: yield* Ref.make(0),
              rollback: "truncates",
              holdFirstTurn: started,
              holdRunOrdinal: 2,
              heldRunningToolCall: { id: TurnItemId.make(`${name}:tool`), toolName: "Read" },
            }),
            makeTestAdapter({
              instanceId: CLAUDE_MODEL_SELECTION.instanceId,
              driver: CLAUDE_DRIVER,
              capabilities: ClaudeProviderCapabilities,
              modelSelection: CLAUDE_MODEL_SELECTION,
              responseByRunOrdinal: {},
              capturedTurns,
            }),
          ]);
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const read = orchestrator.getThreadProjection(threadId);
            const asks = (text: string) => [
              ...new Set([...text.matchAll(/\bASK_[A-Z]+/g)].map(([ask]) => ask)),
            ];
            const send = (
              text: string,
              modelSelection: ModelSelection,
              dispatchMode: Extract<
                Parameters<typeof orchestrator.dispatch>[0],
                { readonly type: "message.dispatch" }
              >["dispatchMode"],
              target = threadId,
            ) =>
              orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`${name}:${text}`),
                threadId: target,
                messageId: MessageId.make(`${name}:${text}`),
                createdBy: "user",
                creationSource: "web",
                text,
                attachments: [],
                modelSelection,
                dispatchMode,
              });
            const promptFor = (target: ThreadId) =>
              waitForIdle(target).pipe(
                Effect.andThen(worker.drain()),
                Effect.andThen(Ref.get(capturedTurns)),
                Effect.map((turns) =>
                  asks(turns.findLast((turn) => turn.threadId === target)!.text),
                ),
              );
            const timeline = read.pipe(
              Effect.map(({ visibleTurnItems }) =>
                visibleTurnItems.flatMap(({ item }) =>
                  item.type === "user_message" ? [item.text] : [],
                ),
              ),
            );
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`${name}:create`),
              threadId,
              projectId,
              createdBy: "user",
              creationSource: "web",
              title: name,
              modelSelection: CODEX_MODEL_SELECTION,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            });
            const now = { type: "start_immediately" } as const;
            yield* send("ASK_FIRST", CODEX_MODEL_SELECTION, now);
            yield* send("ASK_QUEUED", CODEX_MODEL_SELECTION, { type: "queue_after_active" });
            const daemon = yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
            yield* Deferred.await(started);
            // The turn can only be restarted once its provider turn is stored.
            const running = yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "turn-item.updated" && event.payload.type === "dynamic_tool",
              ),
              Stream.runHead,
              Effect.andThen(read),
            );
            yield* Fiber.interrupt(daemon);
            yield* send("ASK_REPLACEMENT", moved ? CLAUDE_MODEL_SELECTION : CODEX_MODEL_SELECTION, {
              type: "restart_active",
              targetRunId: running.runs[1]!.id,
            });
            // Only a message that was handed over can be replaced. This one was not.
            const refused = yield* send("ASK_TOO_EARLY", CODEX_MODEL_SELECTION, {
              type: "restart_active",
              targetRunId: running.runs[1]!.id,
            }).pipe(Effect.flip);
            assert.include(String(refused.cause), "is starting and cannot be steered");
            yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService.use(
              (recovery) => recovery.recover,
            );
            const held = yield* read;
            assert.equal(held.runs[1]!.status, "queued");
            assert.deepEqual(yield* timeline, ["ASK_FIRST", "ASK_QUEUED"]);
            yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
            yield* orchestrator.dispatch({
              type: "queued-run.cancel",
              commandId: CommandId.make(`${name}:delete`),
              threadId,
              runId: held.runs[1]!.id,
            });
            if (fate === "rolled back") {
              const checkpoint = held.checkpoints.find(
                ({ appRunOrdinal, status }) => appRunOrdinal === 1 && status === "ready",
              )!;
              yield* orchestrator.dispatch({
                type: "checkpoint.rollback",
                commandId: CommandId.make(`${name}:rollback`),
                threadId,
                scopeId: checkpoint.scopeId,
                checkpointId: checkpoint.id,
                restoreFiles: false,
              });
            }
            yield* worker.drain();
            const kept = fate === "kept" ? ["ASK_FIRST", "ASK_QUEUED"] : ["ASK_FIRST"];
            assert.deepEqual(yield* timeline, kept);

            yield* orchestrator.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make(`${name}:title`),
              threadId,
              regenerateTitle: true,
            });
            yield* worker.drain();
            assert.deepEqual(titleRequests.map(asks), [kept]);

            if (!switched && !moved) {
              const session = (yield* read).providerThreads[0]!.providerSessionId;
              if (session !== null) {
                yield* orchestrator.dispatch({
                  type: "provider-session.detach",
                  commandId: CommandId.make(`${name}:detach`),
                  threadId,
                  providerSessionId: session,
                });
              }
              yield* worker.drain();
              yield* Ref.set(failResumeOnce, true);
            }
            yield* send(
              "ASK_NEXT",
              switched || (moved && !returns) ? CLAUDE_MODEL_SELECTION : CODEX_MODEL_SELECTION,
              now,
            );
            // The session it left already has the whole conversation.
            assert.deepEqual(
              yield* promptFor(threadId),
              returns ? ["ASK_NEXT"] : [...kept, "ASK_NEXT"],
            );

            const runId = (yield* read).runs.at(-1)!.id;
            for (const sideChat of [false, true]) {
              const target = ThreadId.make(`thread:${name}:${sideChat ? "side" : "fork"}`);
              yield* orchestrator.dispatch({
                type: "thread.fork",
                createdBy: "user",
                creationSource: "web",
                commandId: CommandId.make(`${target}:create`),
                sourceThreadId: threadId,
                targetThreadId: target,
                sourcePoint: { type: "run", runId },
                ...(sideChat ? { sideChat } : {}),
              });
              const text = sideChat ? "ASK_SIDE" : "ASK_FORK";
              yield* send(text, CLAUDE_MODEL_SELECTION, now, target);
              assert.deepEqual(yield* promptFor(target), [...kept, "ASK_NEXT", text]);
            }
          }).pipe(
            Effect.scoped,
            Effect.provide(
              ProviderRuntimeRecoveryService.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(IdAllocator.layer, ServerSettings.layerTest(), layerRegistry),
                ),
                Layer.provide(layerDatabase),
                Layer.provide(SecureRandom.layerWebCrypto),
                Layer.provideMerge(
                  ProviderReplayHarness.layerWithRegistry(
                    {
                      name,
                      runtimePolicyOverride: {
                        cwd,
                        approvalPolicy: "never",
                        sandboxPolicy: { type: "readOnly" },
                      },
                    },
                    layerRegistry,
                    {
                      runEffectWorker: false,
                      databaseLayer: layerDatabase,
                      textGeneration: {
                        generateThreadTitle: (input) =>
                          Effect.sync(() => {
                            titleRequests.push(input.message);
                            return { title: "A title" };
                          }),
                      },
                    },
                  ),
                ),
                Layer.provideMerge(layerTitleProject(layerDatabase, cwd)),
              ),
            ),
          );
        }),
      );
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- effect-rstest gives finalizer waits no deadline.
      const running = Effect.runPromise(test, { signal: ctx.signal });
      ctx.onTestFinished(() =>
        running.then(
          () => undefined,
          () => undefined,
        ),
      );
      return running;
    },
  );
});
