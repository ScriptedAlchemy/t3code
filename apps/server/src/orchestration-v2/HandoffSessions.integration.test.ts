import { assert, describe, it } from "effect-rstest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { CLAUDE_MODEL_SELECTION, CODEX_MODEL_SELECTION } from "../../testkit/fixtures/shared.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import {
  CODEX_DRIVER,
  CLAUDE_DRIVER,
  type CapturedTurn,
  makeTestAdapter,
  waitForIdle,
} from "../../testkit/ProviderSwitchHarness.ts";

describe("sessions across a provider handoff", () => {
  // regression: #15993 t3_worktree_handoff releases the Claude session that runs it. Nothing
  // was left to report how the call ended, so it stayed running and the thread stayed Waiting.
  it.live("completes the handoff tool call that releases its own session", () =>
    Effect.gen(function* () {
      const key = "handoff-cuts-off-tool-call";
      const worktreePath = yield* checkpointWorkspace(key);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const started = yield* Deferred.make<void>();
      const toolCallId = TurnItemId.make(`turn-item:${key}`);
      const scenarioThreadId = ThreadId.make(`thread:${key}`);
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          holdFirstTurn: started,
          heldRunningToolCall: {
            id: toolCallId,
            toolName: "mcp__t3-code__t3_worktree_handoff",
          },
          backgroundTasksEndWithProcess: true,
        }),
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilities,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
        }),
      ]);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const awaitEvent = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:${key}:create`),
          threadId: scenarioThreadId,
          projectId: ProjectId.make(`project:${key}`),
          title: "Tool call releases its session",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const toolCallRunning = yield* awaitEvent(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.id === toolCallId &&
            event.payload.status === "running",
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:${key}:message`),
          threadId: scenarioThreadId,
          messageId: MessageId.make(`message:${key}`),
          text: "Release this session",
          attachments: [],
          modelSelection: CLAUDE_MODEL_SELECTION,
          dispatchMode: { type: "start_immediately" },
        });
        yield* Deferred.await(started);
        yield* Fiber.join(toolCallRunning);

        // The handoff itself is not a failure: the run completes once the session closes.
        const runSettled = yield* awaitEvent(
          (event) => event.type === "run.updated" && event.payload.status === "completed",
        );
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`command:${key}:release`),
          threadId: scenarioThreadId,
          branch: `t3/${key}`,
          worktreePath,
          expectedWorktreePath: null,
        });
        yield* worker.drain();
        yield* Fiber.join(runSettled);
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(scenarioThreadId);
        assert.equal(projection.runs.at(-1)?.status, "completed");
        const toolCall = projection.turnItems.find((item) => item.id === toolCallId);
        assert.equal(toolCall?.status, "completed");
        assert.isNotNull(toolCall?.completedAt);
        assert.deepEqual(
          derivePendingBackgroundWork({
            latestRun: projection.runs.at(-1),
            providerThreads: projection.providerThreads,
            turnItems: projection.turnItems,
            activeProviderThreadId: projection.thread.activeProviderThreadId,
            runs: projection.runs,
          }),
          [],
        );
      }).pipe(
        Effect.provide(ProviderReplayHarness.layerWithRegistry({ name: key }, layerRegistry)),
      );
    }),
  );

  it.live.each([
    { driver: CODEX_DRIVER, queued: false, background: false },
    { driver: CODEX_DRIVER, queued: true, background: false },
    { driver: CLAUDE_DRIVER, queued: false, background: false },
    { driver: CLAUDE_DRIVER, queued: true, background: false },
    { driver: CLAUDE_DRIVER, queued: false, background: true },
    { driver: CLAUDE_DRIVER, queued: true, background: true },
  ])(
    "hands off canonical $driver home changes (queued=$queued, background=$background)",
    ({ driver, queued, background }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* checkpointWorkspace("canonical-home-change");
          const selection =
            driver === CODEX_DRIVER ? CODEX_MODEL_SELECTION : CLAUDE_MODEL_SELECTION;
          const capabilities =
            driver === CODEX_DRIVER ? CodexProviderCapabilities : ClaudeProviderCapabilities;
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
          const generation = yield* Ref.make(0);
          const activeHome = yield* Ref.make(0);
          const backgroundWork = yield* Ref.make(false);
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const closedSessions = yield* Ref.make<ReadonlyArray<string>>([]);
          const adapters = [0, 1].map((home) => ({
            ...makeTestAdapter({
              instanceId: selection.instanceId,
              driver,
              capabilities,
              modelSelection: selection,
              responseByRunOrdinal: { 1: "Native work complete", 2: "Proxy work complete" },
              capturedTurns,
              nativeThreadGeneration: generation,
              closedSessions,
              ...(home === 0 ? { backgroundWork } : {}),
              dropContinuationMetadata: true,
              ...(queued && home === 0
                ? { holdFirstTurn: started, releaseFirstTurn: release }
                : {}),
            }),
            continuationKey: `${driver}:home:${home}`,
          }));
          const layerRegistry = Layer.succeed(
            ProviderAdapterRegistry.ProviderAdapterRegistryV2,
            ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
              get: () => Ref.get(activeHome).pipe(Effect.map((home) => adapters[home]!)),
              list: () => Effect.succeed([selection.instanceId]),
              getMetadata: () =>
                Ref.get(activeHome).pipe(
                  Effect.map((home) => ({
                    driver,
                    continuationKey: adapters[home]!.continuationKey,
                    enabled: true,
                    capabilities,
                  })),
                ),
            }),
          );
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const id = ThreadId.make("thread:canonical-home-change");
            const send = (ordinal: number, suffix = "") =>
              orchestrator.dispatch({
                type: "message.dispatch",
                createdBy: "user",
                creationSource: "web",
                commandId: CommandId.make(`command:canonical-home-change:${ordinal}${suffix}`),
                threadId: id,
                messageId: MessageId.make(`message:canonical-home-change:${ordinal}${suffix}`),
                text: `Prompt ${ordinal}`,
                attachments: [],
                modelSelection: selection,
                dispatchMode: { type: queued ? "queue_after_active" : "start_immediately" },
              });
            yield* orchestrator.dispatch({
              type: "thread.create",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:canonical-home-change:create"),
              threadId: id,
              projectId: ProjectId.make("project:canonical-home-change"),
              title: "Canonical home change",
              modelSelection: selection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: cwd,
            });
            yield* send(1);
            if (queued) yield* Deferred.await(started);
            else {
              yield* worker.drain();
              yield* waitForIdle(id);
              yield* worker.drain();
            }
            const first = yield* orchestrator.getThreadProjection(id);
            yield* Ref.set(activeHome, 1);
            yield* Ref.set(backgroundWork, background);
            if (background && !queued) {
              const refused = yield* send(2, ":blocked").pipe(Effect.flip);
              assert.include(String(refused.cause), "still running background agents or commands");
              assert.lengthOf(yield* Ref.get(capturedTurns), 1);
              assert.deepEqual(yield* Ref.get(closedSessions), []);
              yield* Ref.set(backgroundWork, false);
            }
            yield* send(2);
            if (queued) yield* Deferred.succeed(release, undefined);
            if (background && queued) {
              yield* orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.threadId === id &&
                    event.payload.queueHeld === true,
                ),
                Stream.runHead,
              );
              yield* worker.drain();
              assert.lengthOf(yield* Ref.get(capturedTurns), 1);
              assert.deepEqual(yield* Ref.get(closedSessions), []);
              yield* Ref.set(backgroundWork, false);
              yield* orchestrator.dispatch({
                type: "queue.resume",
                threadId: id,
                commandId: CommandId.make("command:canonical-home-change:resume"),
              });
            }
            yield* worker.drain();
            const second = yield* waitForIdle(id);
            assert.lengthOf(second.contextHandoffs, 1);
            assert.notEqual(second.runs[0]!.providerThreadId, second.runs[1]!.providerThreadId);
            assert.include((yield* Ref.get(capturedTurns))[1]!.text, "Native work complete");
            assert.isNotTrue(second.runs[1]!.freshContext);
            const firstSession = first.providerThreads.find(
              (thread) => thread.nativeThreadRef !== null,
            )!.providerSessionId;
            const proxyBinding = second.providerThreads.find(
              (thread) => thread.id === second.runs[1]!.providerThreadId,
            )!;
            assert.notEqual(proxyBinding.providerSessionId, firstSession);
            assert.notInclude(
              second.providerSessions.map((session) => session.id),
              firstSession,
            );
            if (driver === CLAUDE_DRIVER)
              assert.include(yield* Ref.get(closedSessions), firstSession!);
            assert.equal(proxyBinding.nativeMetadata?.continuationKey, `${driver}:home:1`);
            yield* Ref.set(activeHome, 0);
            yield* send(3);
            yield* worker.drain();
            const third = yield* waitForIdle(id);
            assert.lengthOf(third.contextHandoffs, 2);
            const turns = yield* Ref.get(capturedTurns);
            assert.equal(new Set(turns.map((turn) => turn.nativeThreadId)).size, 3);
            assert.include(turns[2]!.text, "Native work complete");
            assert.include(turns[2]!.text, "Proxy work complete");
            if (!queued && !background) {
              yield* Ref.set(activeHome, 1);
              const forkId = ThreadId.make("thread:canonical-home-change:fork");
              yield* orchestrator.dispatch({
                type: "thread.fork",
                createdBy: "user",
                creationSource: "web",
                commandId: CommandId.make("command:canonical-home-change:fork"),
                sourceThreadId: id,
                targetThreadId: forkId,
                sourcePoint: { type: "run", runId: first.runs[0]!.id },
              });
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                createdBy: "user",
                creationSource: "web",
                commandId: CommandId.make("command:canonical-home-change:fork-message"),
                threadId: forkId,
                messageId: MessageId.make("message:canonical-home-change:fork"),
                text: "Continue from the native conversation",
                attachments: [],
                modelSelection: selection,
                dispatchMode: { type: "start_immediately" },
              });
              yield* worker.drain();
              const fork = yield* waitForIdle(forkId);
              assert.equal(fork.runs[0]?.status, "completed");
              assert.equal(fork.contextTransfers[0]?.resolution?.strategy, "portable_context");
              const forkTurn = (yield* Ref.get(capturedTurns)).at(-1)!;
              assert.equal(forkTurn.threadId, forkId);
              assert.include(forkTurn.text, "Native work complete");
              assert.notInclude(forkTurn.text, "Proxy work complete");
            }
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name: "canonical-home-change",
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: { type: "readOnly" },
                  },
                },
                layerRegistry,
              ),
            ),
          );
        }),
      ),
  );

  it.live("hands off when a thread returns to a provider whose home changed meanwhile", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("home-change-while-away");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const claudeHome = yield* Ref.make(0);
        const claude = makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: { 1: "Native work complete" },
          capturedTurns,
          nativeThreadGeneration: yield* Ref.make(0),
        });
        const codex = makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilities,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: { 2: "Codex work complete" },
          capturedTurns,
        });
        const claudeKey = Ref.get(claudeHome).pipe(
          Effect.map((home) => `${CLAUDE_DRIVER}:home:${home}`),
        );
        const layerRegistry = Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            get: (instanceId) =>
              instanceId === CODEX_MODEL_SELECTION.instanceId
                ? Effect.succeed(codex)
                : claudeKey.pipe(
                    Effect.map((continuationKey) => ({
                      ...claude,
                      continuationKey,
                    })),
                  ),
            list: () =>
              Effect.succeed([CLAUDE_MODEL_SELECTION.instanceId, CODEX_MODEL_SELECTION.instanceId]),
            getMetadata: (instanceId) =>
              instanceId === CODEX_MODEL_SELECTION.instanceId
                ? Effect.succeed({
                    driver: CODEX_DRIVER,
                    continuationKey: `${CODEX_DRIVER}:instance:${instanceId}`,
                    enabled: true,
                    capabilities: CodexProviderCapabilities,
                  })
                : claudeKey.pipe(
                    Effect.map((continuationKey) => ({
                      driver: CLAUDE_DRIVER,
                      continuationKey,
                      enabled: true,
                      capabilities: ClaudeProviderCapabilities,
                    })),
                  ),
          }),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const id = ThreadId.make("thread:home-change-while-away");
          const send = (ordinal: number, modelSelection: ModelSelection) =>
            Effect.gen(function* () {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                createdBy: "user",
                creationSource: "web",
                commandId: CommandId.make(`command:home-change-while-away:${ordinal}`),
                threadId: id,
                messageId: MessageId.make(`message:home-change-while-away:${ordinal}`),
                text: `Prompt ${ordinal}`,
                attachments: [],
                modelSelection,
                dispatchMode: { type: "start_immediately" },
              });
              yield* worker.drain();
              return yield* waitForIdle(id);
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:home-change-while-away:create"),
            threadId: id,
            projectId: ProjectId.make("project:home-change-while-away"),
            title: "Home change while away",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* send(1, CLAUDE_MODEL_SELECTION);
          yield* send(2, CODEX_MODEL_SELECTION);
          yield* Ref.set(claudeHome, 1);
          const third = yield* send(3, CLAUDE_MODEL_SELECTION);
          assert.deepEqual(
            third.runs.map((run) => run.status),
            ["completed", "completed", "completed"],
          );
          assert.notEqual(third.runs[2]!.providerThreadId, third.runs[0]!.providerThreadId);
          const turns = yield* Ref.get(capturedTurns);
          assert.notEqual(turns[2]!.nativeThreadId, turns[0]!.nativeThreadId);
          assert.include(turns[2]!.text, "Native work complete");
          assert.include(turns[2]!.text, "Codex work complete");
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "home-change-while-away",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
    ),
  );

  it.live("hands a thread to the normal provider after its route instance is retired", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("retired-route-instance");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const routeSelection = {
          ...CODEX_MODEL_SELECTION,
          instanceId: ProviderInstanceId.make("inference_codex_1ce3f6740fb26811"),
        };
        const adapters = [routeSelection, CODEX_MODEL_SELECTION].map((modelSelection) =>
          makeTestAdapter({
            instanceId: modelSelection.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilities,
            modelSelection,
            responseByRunOrdinal: { 1: "Route work complete" },
            capturedTurns,
          }),
        );
        const retired = yield* Ref.make(false);
        const registered = Ref.get(retired).pipe(
          Effect.map((isRetired) => (isRetired ? adapters.slice(1) : adapters)),
        );
        const layerRegistry = Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            get: (instanceId) =>
              registered.pipe(
                Effect.flatMap((available) => {
                  const adapter = available.find(
                    (candidate) => candidate.instanceId === instanceId,
                  );
                  return adapter === undefined
                    ? Effect.fail(
                        new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                          instanceId,
                        }),
                      )
                    : Effect.succeed(adapter);
                }),
              ),
            list: () =>
              registered.pipe(
                Effect.map((available) => available.map((adapter) => adapter.instanceId)),
              ),
          }),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const id = ThreadId.make("thread:retired-route-instance");
          const send = (ordinal: number, modelSelection: ModelSelection) =>
            Effect.gen(function* () {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                createdBy: "user",
                creationSource: "web",
                commandId: CommandId.make(`command:retired-route-instance:${ordinal}`),
                threadId: id,
                messageId: MessageId.make(`message:retired-route-instance:${ordinal}`),
                text: `Prompt ${ordinal}`,
                attachments: [],
                modelSelection,
                dispatchMode: { type: "start_immediately" },
              });
              yield* worker.drain();
              return yield* waitForIdle(id);
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:retired-route-instance:create"),
            threadId: id,
            projectId: ProjectId.make("project:retired-route-instance"),
            title: "Retired route instance",
            modelSelection: routeSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* send(1, routeSelection);
          // Migration 095 leaves the thread selecting the default instance.
          yield* Ref.set(retired, true);
          const projection = yield* send(2, CODEX_MODEL_SELECTION);
          assert.deepEqual(
            projection.runs.map((run) => [run.status, run.providerInstanceId]),
            [
              ["completed", routeSelection.instanceId],
              ["completed", CODEX_MODEL_SELECTION.instanceId],
            ],
          );
          assert.include((yield* Ref.get(capturedTurns))[1]!.text, "Route work complete");
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "retired-route-instance",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
    ),
  );

  // regression: #20343 sending to an instance with separate history must release the old session
  it.live.each([
    [
      "keeps a busy previous session running when an immediate hand-off starts",
      { queued: false, sharedHistory: false },
    ],
    [
      "refuses an immediate account switch while the replaced session still runs background work",
      { queued: false, sharedHistory: true },
    ],
    [
      "keeps a busy previous session running when a queued hand-off starts",
      { queued: true, sharedHistory: false },
    ],
    [
      "holds a queued account switch while the replaced session still runs background work",
      { queued: true, sharedHistory: true },
    ],
  ] as const)("%s", ([, { queued, sharedHistory }]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("handoff-releases-session");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const backgroundWork = yield* Ref.make(true);
        const closedSessions = yield* Ref.make<ReadonlyArray<string>>([]);
        const firstStarted = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<void>();
        const secondSelection: ModelSelection = {
          ...CLAUDE_MODEL_SELECTION,
          instanceId: ProviderInstanceId.make("claude-second-account"),
        };
        const adapters = [
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: { 1: "First account complete" },
            capturedTurns,
            backgroundWork,
            closedSessions,
            ...(queued ? { holdFirstTurn: firstStarted, releaseFirstTurn: releaseFirst } : {}),
          }),
          makeTestAdapter({
            instanceId: secondSelection.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: secondSelection,
            responseByRunOrdinal: { 2: "Second account complete" },
            capturedTurns,
          }),
        ];
        // Without a shared continuation key, each Claude instance owns its own native history.
        const layerRegistry = sharedHistory
          ? Layer.succeed(
              ProviderAdapterRegistry.ProviderAdapterRegistryV2,
              ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
                get: (instanceId) => {
                  const adapter = adapters.find((candidate) => candidate.instanceId === instanceId);
                  return adapter === undefined
                    ? Effect.fail(
                        new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                          instanceId,
                        }),
                      )
                    : Effect.succeed(adapter);
                },
                list: () => Effect.succeed(adapters.map((adapter) => adapter.instanceId)),
                getMetadata: () =>
                  Effect.succeed({
                    driver: CLAUDE_DRIVER,
                    continuationKey: "claude:shared-native-account-history",
                    enabled: true,
                    capabilities: ClaudeProviderCapabilities,
                  }),
              }),
            )
          : ProviderAdapterRegistry.layerFromAdapters(adapters);
        const handoffThreadId = ThreadId.make("thread:handoff-releases-session");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const send = (ordinal: number, modelSelection: ModelSelection, attempt = "") =>
            orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:handoff-releases-session:${ordinal}${attempt}`),
              threadId: handoffThreadId,
              messageId: MessageId.make(`message:handoff-releases-session:${ordinal}${attempt}`),
              text: `Prompt ${ordinal}`,
              attachments: [],
              modelSelection,
              dispatchMode: { type: queued ? "queue_after_active" : "start_immediately" },
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:handoff-releases-session:create"),
            threadId: handoffThreadId,
            projectId: ProjectId.make("project:handoff-releases-session"),
            title: "Handoff releases session",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* send(1, CLAUDE_MODEL_SELECTION);

          if (queued) {
            yield* Deferred.await(firstStarted);
            yield* send(2, secondSelection);
            const queuedRunId = (yield* orchestrator.getThreadProjection(handoffThreadId)).runs[1]
              ?.id;
            assert.isDefined(queuedRunId);
            yield* Deferred.succeed(releaseFirst, undefined);
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.runId === queuedRunId &&
                  (event.payload.queueHeld === true || event.payload.status === "completed"),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
            const afterQueue = yield* orchestrator.getThreadProjection(handoffThreadId);
            const firstSession = afterQueue.providerSessions.find(
              (session) => session.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            );
            // Detaching would end the background agents, so the busy session must stay up.
            assert.deepEqual(yield* Ref.get(closedSessions), []);
            assert.equal(firstSession?.status, "ready");
            if (!sharedHistory) {
              assert.deepEqual(
                afterQueue.runs.map((run) => [run.providerInstanceId, run.status]),
                [
                  [CLAUDE_MODEL_SELECTION.instanceId, "completed"],
                  [secondSelection.instanceId, "completed"],
                ],
              );
              return;
            }
            // Resuming the native thread beside the busy session would fork its history.
            assert.deepEqual(
              afterQueue.runs.map((run) => [run.status, run.queueHeld === true]),
              [
                ["completed", false],
                ["queued", true],
              ],
            );
            assert.lengthOf(yield* Ref.get(capturedTurns), 1);
            yield* Ref.set(backgroundWork, false);
            yield* orchestrator.dispatch({
              type: "queue.resume",
              commandId: CommandId.make("command:handoff-releases-session:resume"),
              threadId: handoffThreadId,
            });
            yield* worker.drain();
            const resumed = yield* waitForIdle(handoffThreadId);
            assert.deepEqual(
              resumed.runs.map((run) => [run.providerInstanceId, run.status]),
              [
                [CLAUDE_MODEL_SELECTION.instanceId, "completed"],
                [secondSelection.instanceId, "completed"],
              ],
            );
            assert.deepEqual(yield* Ref.get(closedSessions), [firstSession!.id]);
            return;
          }

          yield* worker.drain();
          yield* waitForIdle(handoffThreadId);
          yield* worker.drain();
          const afterFirst = yield* orchestrator.getThreadProjection(handoffThreadId);
          const firstSession = afterFirst.providerSessions.find(
            (session) => session.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
          );
          assert.equal(firstSession?.status, "ready");

          if (sharedHistory) {
            // Native subagents live only in the adapter's roster, so the projection's
            // pendingBackgroundTasks stays empty while the probe still reports work.
            assert.deepEqual(afterFirst.providerThreads[0]?.pendingBackgroundTasks ?? [], []);
            const refused = yield* send(2, secondSelection, ":refused").pipe(Effect.flip);
            assert.include(String(refused.cause), "still running background agents or commands");
            const unchanged = yield* orchestrator.getThreadProjection(handoffThreadId);
            assert.lengthOf(unchanged.runs, 1);
            assert.deepEqual(yield* Ref.get(closedSessions), []);
            assert.equal(unchanged.thread.providerInstanceId, CLAUDE_MODEL_SELECTION.instanceId);
            assert.deepEqual(
              unchanged.providerSessions.map((session) => [session.id, session.status]),
              [[firstSession!.id, "ready"]],
            );
            yield* Ref.set(backgroundWork, false);
          }

          yield* send(2, secondSelection);
          yield* worker.drain();
          const afterSecond = yield* waitForIdle(handoffThreadId);
          yield* worker.drain();
          const projection = yield* orchestrator.getThreadProjection(handoffThreadId);

          assert.deepEqual(
            projection.runs.map((run) => [run.providerInstanceId, run.status]),
            [
              [CLAUDE_MODEL_SELECTION.instanceId, "completed"],
              [secondSelection.instanceId, "completed"],
            ],
          );
          assert.lengthOf(afterSecond.contextHandoffs, sharedHistory ? 0 : 1);
          if (!sharedHistory) {
            assert.deepEqual(yield* Ref.get(closedSessions), []);
            assert.equal(
              projection.providerSessions.find((session) => session.id === firstSession!.id)
                ?.status,
              "ready",
            );
            assert.equal(projection.thread.providerInstanceId, secondSelection.instanceId);
            assert.notEqual(
              projection.runs[0]?.providerThreadId,
              projection.runs[1]?.providerThreadId,
            );
            assert.include((yield* Ref.get(capturedTurns))[1]!.text, "First account complete");
            return;
          }
          assert.deepEqual(
            projection.providerSessions.map((session) => session.providerInstanceId),
            [secondSelection.instanceId],
          );
          // The detached event alone hides the session; the runtime must also close.
          assert.deepEqual(yield* Ref.get(closedSessions), [firstSession!.id]);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "handoff-releases-session",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
    ),
  );
});
