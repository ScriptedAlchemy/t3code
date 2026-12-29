import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Function from "effect/Function";
import { assert, describe, it } from "effect-rstest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProviderThreadId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { FeatureEvidence } from "@t3tools/plugin-api/feature-evidence";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ContextCoordinator from "../plugins/ContextCoordinator.ts";
import * as ContextDeliveryStore from "../plugins/ContextDeliveryStore.ts";
import * as ContextRegistry from "../plugins/ContextRegistry.ts";
import { unavailableEvidence } from "../plugins/FeatureEvidenceHost.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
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
} from "../../testkit/ProviderSwitchHarness.ts";
import * as Schema from "effect/Schema";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

describe("orchestration v2 context restart", () => {
  const restartThreadId = ThreadId.make("thread:context-restart");
  const words = (label: string) => `${label} ${"w".repeat(8_000)}`;
  const plugin = "example/memory";
  const pluginSummary = "The plugin remembers how the earliest runs settled the plan.";
  /** A coordinator whose one plugin offers a summary of the older items, or is not running. */
  const coordinator = (running: boolean, gap: boolean) =>
    ContextCoordinator.ContextCoordinator.of({
      hasSessionTransitions: Effect.succeed(false),
      prepareSessionTransition: () => Effect.succeedNone,
      hasContributors: () => Effect.succeed(false),
      checkReplay: () => Effect.void,
      deliver: (_input, send) => send(""),
      dropped: () => Effect.void,
      hasHandoffSummaries: Effect.succeed(true),
      summarizeHandoff: ({ itemIds }) =>
        Effect.succeed([
          running
            ? {
                pluginId: plugin,
                text: pluginSummary,
                // The first offered item is the oldest one that does not arrive verbatim.
                coveredItemIds: [...itemIds].slice(gap ? 1 : 0).map((id) => TurnItemId.make(id)),
                isCurrent: Effect.succeed(true),
              }
            : { pluginId: plugin, unavailable: true as const },
        ]),
    });

  it.live.each([
    "restarts",
    "plugin-summaries",
    "plugin-missing",
    "claude",
    "setting-empty",
    "manual-compaction",
    "no-plugin",
    "background-work",
    "gap",
  ] as const)("a thread above the mark: %s", (scenario) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace(`context-restart-${scenario}`);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const generation = yield* Ref.make(0);
        const pendingBackgroundWork = yield* Ref.make(false);
        const claude = scenario === "claude";
        const switches =
          scenario === "plugin-summaries" ||
          scenario === "plugin-missing" ||
          scenario === "no-plugin";
        const restarts = scenario === "restarts" || scenario === "plugin-summaries";
        const selection = claude ? CLAUDE_MODEL_SELECTION : CODEX_MODEL_SELECTION;
        const usage = (usedTokens: number) => ({ usedTokens, maxTokens: 1_000_000 });
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: selection.instanceId,
            driver: claude ? CLAUDE_DRIVER : CODEX_DRIVER,
            capabilities: claude ? ClaudeProviderCapabilities : CodexProviderCapabilities,
            modelSelection: selection,
            responseByRunOrdinal: Object.fromEntries(
              [1, 2, 3, 4, 5].map((ordinal) => [ordinal, words(`Answer ${ordinal}`)]),
            ),
            capturedTurns,
            injectedHistory,
            nativeThreadGeneration: generation,
            pendingBackgroundWork,
            getModelContextWindow: () => 1_000_000,
            tokenUsageByRunOrdinal: {
              1: usage(20_000),
              2: usage(80_000),
              3: usage(140_000),
              4: usage(190_000),
              5: usage(250_000),
              // Above the mark, but the fresh conversation has not grown since it started.
              ...(scenario === "manual-compaction" ? {} : { 6: usage(210_000) }),
              7: usage(215_000),
            },
          }),
          ...(switches
            ? [
                makeTestAdapter({
                  instanceId: CLAUDE_MODEL_SELECTION.instanceId,
                  driver: CLAUDE_DRIVER,
                  capabilities: ClaudeProviderCapabilities,
                  modelSelection: CLAUDE_MODEL_SELECTION,
                  responseByRunOrdinal: { 7: "Answer from another provider" },
                  capturedTurns,
                }),
              ]
            : []),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const dispatch = (
            ordinal: number,
            text: string,
            modelSelection: typeof selection = selection,
          ) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`context-restart:${ordinal}`),
              threadId: restartThreadId,
              messageId: MessageId.make(`context-restart:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text,
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
            });
          const run = (...args: Parameters<typeof dispatch>) =>
            dispatch(...args).pipe(
              Effect.andThen(
                orchestrator.streamStoredEvents.pipe(
                  Stream.filter(
                    ({ event }) =>
                      event.type === "run.updated" &&
                      event.payload.ordinal === args[0] &&
                      (event.payload.status === "completed" || event.payload.status === "failed"),
                  ),
                  Stream.runHead,
                ),
              ),
              Effect.andThen(worker.drain()),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("context-restart:create"),
            threadId: restartThreadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Context restart",
            modelSelection: selection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          for (const ordinal of [1, 2, 3, 4, 5]) yield* run(ordinal, words(`Request ${ordinal}`));
          if (scenario === "background-work") yield* Ref.set(pendingBackgroundWork, true);
          if (scenario === "manual-compaction") {
            yield* run(6, "/compact");
            yield* run(7, "Continue work");
          } else {
            yield* run(6, "Continue work");
          }
          const projection = yield* orchestrator.getThreadProjection(restartThreadId);
          assert.equal(projection.runs.at(-1)?.status, "completed");
          const turns = yield* Ref.get(capturedTurns);
          const receipts = projection.turnItems.filter(
            (item) => item.type === "handoff" && item.contextRestart !== undefined,
          );
          if (switches) {
            // A provider that is new to the thread has no native thread to restart.
            yield* run(7, "Next step", CLAUDE_MODEL_SELECTION);
            const switched = yield* orchestrator.getThreadProjection(restartThreadId);
            assert.equal(switched.runs.at(-1)?.status, "completed");
            const prompt = (yield* Ref.get(capturedTurns)).at(-1)!.text;
            const receipt = switched.contextHandoffs.at(-1)!.summaryText;
            assert.include(prompt, "Next step");
            if (scenario === "plugin-summaries") {
              assert.include(prompt, pluginSummary);
              assert.include(receipt, `with a summary from the plugin ${plugin}`);
            } else {
              assert.notInclude(prompt, pluginSummary);
              // What fits arrives word for word, and the prompt says how to read the rest.
              assert.include(prompt, words("Request 5"));
              assert.include(prompt, words("Answer 5"));
              assert.include(prompt, "t3_thread_read");
              if (scenario === "no-plugin") assert.notInclude(receipt, "summary from the plugin");
              else assert.include(receipt, `without a summary from the plugin ${plugin}`);
            }
          }
          if (!restarts) {
            assert.equal(yield* Ref.get(generation), 1);
            assert.equal(turns.at(-1)!.nativeThreadId, turns[4]!.nativeThreadId);
            assert.lengthOf(receipts, 0);
            return;
          }
          assert.equal(yield* Ref.get(generation), 2);
          assert.notEqual(turns[5]!.nativeThreadId, turns[4]!.nativeThreadId);
          assert.equal(turns[5]!.text, "Continue work");
          const history = yield* encodeJson(yield* Ref.get(injectedHistory));
          for (const ordinal of [3, 4, 5]) {
            assert.include(history, words(`Request ${ordinal}`));
            assert.include(history, words(`Answer ${ordinal}`));
          }
          assert.notInclude(history, words(`Request 2`));
          assert.include(history, pluginSummary);
          assert.deepEqual(
            receipts.map((item) => (item.type === "handoff" ? item.contextRestart : null)),
            [{ usedTokens: 250_000, aboveTokens: 200_000 }],
          );

          if (switches) return;
          yield* run(7, "Next step");
          assert.equal(yield* Ref.get(generation), 2);
          assert.equal(
            (yield* Ref.get(capturedTurns))[6]!.nativeThreadId,
            turns[5]!.nativeThreadId,
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: `context-restart-${scenario}`,
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              layerRegistry,
              {
                settings: {
                  contextRestartAboveTokens: scenario === "setting-empty" ? null : 200_000,
                },
              },
            ),
          ),
          scenario === "no-plugin"
            ? Function.identity
            : Effect.provideService(
                ContextCoordinator.ContextCoordinator,
                coordinator(scenario !== "plugin-missing", scenario === "gap"),
              ),
        );
      }),
    ),
  );

  // The plugin's first answer approves the restart. Only its evidence and answers are faked here:
  // the coordinator checks real thread revisions, which the restart's own records advance.
  const approvedRestarts = (
    [
      ["the second answer would be worse", { restarts: true, answers: 1, sent: 1 }],
      ["a message changes before the old session is given up", { restarts: false, answers: 1 }],
      ["the plugin stops before the old session is given up", { restarts: false, answers: 1 }],
      ["a message changes during the restart", { restarts: true, answers: 2, sent: 2 }],
      ["the plugin stops during the restart", { restarts: true, answers: 1 }],
    ] as const
  ).flatMap(
    ([scenario, expected]) =>
      [
        [scenario, "2", expected],
        [scenario, "3", expected],
      ] as const,
  );
  // Only v3 evidence covers execution records, so only its plugin has to answer again.
  const foreignChange = "another thread adds a provider thread during the restart";
  it.live.each([
    ...approvedRestarts,
    [foreignChange, "2", { restarts: true, answers: 1, sent: 1 }],
    [foreignChange, "3", { restarts: true, answers: 2, sent: 2 }],
  ] as const)("a restart approved by one plugin answer: %s, v%s", (testCase) =>
    Effect.scoped(
      Effect.gen(function* () {
        const [scenario, evidenceVersion, expected] = testCase;
        const name = `approved-restart-${scenario.replaceAll(" ", "-")}`;
        const cwd = yield* checkpointWorkspace(name);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const generation = yield* Ref.make(0);
        const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
        let running = true;
        let answers = 0;
        let interfere: Effect.Effect<void> = Effect.void;
        const answer = (count: number) => `Plugin answer ${count} about the earliest runs.`;
        const declaration = {
          localId: "context",
          version: 1,
          order: 0,
          policy: "optional" as const,
          maxTokens: 4_096,
          phases: ["start"] as const,
          handoffSummary: "1" as const,
        };
        const layerRegistry = Layer.effect(
          ContextRegistry.ContextRegistry,
          Effect.gen(function* () {
            const eventStore = yield* OrchestrationEventStore.OrchestrationEventStore;
            const registration: ContextRegistry.ContextRegistration = {
              pluginId: plugin,
              releaseId: "v1",
              generation: "1",
              evidenceVersion,
              declaration,
              implementation: {
                declaration,
                collect: () => Effect.succeed([]),
                revalidate: () => Effect.succeed(true),
                summarizeHandoff: ({ items: [first, ...rest] }) =>
                  Effect.gen(function* () {
                    const evidence = yield* FeatureEvidence;
                    yield* evidence.query({ kind: "message", limit: 1 });
                    answers += 1;
                    if (
                      first === undefined ||
                      (answers > 1 && scenario === "the second answer would be worse")
                    )
                      return [];
                    return [
                      {
                        text: answer(answers),
                        itemIds: [first.itemId, ...rest.map(({ itemId }) => itemId)] as const,
                      },
                    ];
                  }),
              },
              invocation: (request) => ({
                scope: request.scope,
                readNativeSession: Effect.die("unexpected native session read"),
                readDeliveries: Effect.succeed([]),
                queryDeliveries: () => Effect.die("unexpected delivery query"),
                readDeliveryObservations: () => Effect.die("unexpected delivery observations"),
                readDomainSnapshot: () => Effect.die("unexpected domain read"),
              }),
              evidence: (scope) =>
                FeatureEvidence.of({
                  ...unavailableEvidence("undeclared"),
                  query: () =>
                    eventStore
                      .scopeRevision(
                        evidenceVersion === "3"
                          ? { ...scope, includeExecutionInvalidations: true }
                          : scope,
                      )
                      .pipe(
                        Effect.map((sequence) => ({
                          revision: OrchestrationEventStore.evidenceRevision(
                            sequence,
                            evidenceVersion === "3" ? "execution" : "thread",
                          ),
                          watermark: sequence,
                          items: [],
                          nextCursor: null,
                          completeness: "complete" as const,
                        })),
                        Effect.orDie,
                      ),
                }),
              isCurrent: () => running,
              closed: yield* Deferred.make<void>(),
            };
            return ContextRegistry.ContextRegistry.of({
              configure: () => Effect.void,
              ready: Effect.void,
              finish: Effect.void,
              declarations: () => [{ pluginId: plugin, releaseId: "v1", declaration }],
              get: () => (running ? registration : undefined),
              register: () => Effect.void,
            });
          }),
        );
        const layerCoordinator = Layer.effect(
          ContextCoordinator.ContextCoordinator,
          Effect.map(ContextCoordinator.ContextCoordinator, (real) =>
            ContextCoordinator.ContextCoordinator.of({
              ...real,
              hasContributors: () => Effect.succeed(false),
              summarizeHandoff: (input) =>
                real
                  .summarizeHandoff(input)
                  .pipe(
                    Effect.tap(() =>
                      scenario.endsWith("before the old session is given up")
                        ? interfere
                        : Effect.void,
                    ),
                  ),
            }),
          ),
        ).pipe(
          Layer.provide(ContextCoordinator.layer),
          Layer.provide([layerRegistry, ContextDeliveryStore.layer]),
          Layer.provide([
            OrchestrationEventStore.layer,
            SecureRandom.layerWebCrypto,
            Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:restart")),
            }),
          ]),
          Layer.provide(layerDatabase),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`${name}:create`),
            threadId: restartThreadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Context restart",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          const run = Effect.fn(function* (ordinal: number, text: string) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`${name}:${ordinal}`),
              threadId: restartThreadId,
              messageId: MessageId.make(`${name}:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text,
              attachments: [],
              modelSelection: CODEX_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
          });
          for (const ordinal of [1, 2, 3, 4, 5]) yield* run(ordinal, words(`Request ${ordinal}`));
          const { messages, providerThreads } =
            yield* orchestrator.getThreadProjection(restartThreadId);
          interfere = scenario.startsWith("a message changes")
            ? Effect.gen(function* () {
                const payload = { ...messages[0]!, text: "Edited request" };
                yield* eventSink.write({
                  events: [
                    {
                      id: EventId.make(`${name}:edit:${answers}`),
                      type: "message.updated",
                      threadId: restartThreadId,
                      occurredAt: yield* DateTime.now,
                      payload,
                    },
                  ],
                });
              }).pipe(Effect.orDie)
            : scenario.startsWith("the plugin stops")
              ? Effect.sync(() => {
                  running = false;
                })
              : scenario === foreignChange
                ? Effect.gen(function* () {
                    const payload = {
                      ...providerThreads[0]!,
                      id: ProviderThreadId.make(`${name}:foreign`),
                      providerSessionId: null,
                      nativeThreadRef: null,
                      status: "not_loaded" as const,
                      firstRunOrdinal: null,
                      lastRunOrdinal: null,
                    };
                    yield* eventSink.write({
                      events: [
                        {
                          id: EventId.make(`${name}:foreign:${answers}`),
                          type: "provider-thread.updated",
                          threadId,
                          driver: payload.driver,
                          providerInstanceId: payload.providerInstanceId,
                          occurredAt: yield* DateTime.now,
                          payload,
                        },
                      ],
                    });
                  }).pipe(Effect.orDie)
                : Effect.void;
          yield* run(6, "Continue work");

          const projection = yield* orchestrator.getThreadProjection(restartThreadId);
          assert.equal(projection.runs.at(-1)?.status, "completed");
          const turns = yield* Ref.get(capturedTurns);
          assert.lengthOf(turns, 6);
          assert.equal(turns[5]!.nativeThreadId !== turns[4]!.nativeThreadId, expected.restarts);
          assert.lengthOf(
            projection.turnItems.filter(
              (item) => item.type === "handoff" && item.contextRestart !== undefined,
            ),
            expected.restarts ? 1 : 0,
          );
          const history = yield* encodeJson(yield* Ref.get(injectedHistory));
          const sent = "sent" in expected ? expected.sent : undefined;
          for (const count of [1, 2])
            assert.equal(history.includes(answer(count)), count === sent, `answer ${count}`);
          assert.equal(answers, expected.answers);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name,
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: { type: "readOnly" },
                  },
                },
                ProviderAdapterRegistry.layerFromAdapters([
                  makeTestAdapter({
                    instanceId: CODEX_MODEL_SELECTION.instanceId,
                    driver: CODEX_DRIVER,
                    capabilities: CodexProviderCapabilities,
                    modelSelection: CODEX_MODEL_SELECTION,
                    responseByRunOrdinal: Object.fromEntries(
                      [1, 2, 3, 4, 5].map((ordinal) => [ordinal, words(`Answer ${ordinal}`)]),
                    ),
                    capturedTurns,
                    injectedHistory,
                    nativeThreadGeneration: generation,
                    beforeForcedNativeThread: Effect.suspend(() =>
                      scenario.endsWith("during the restart") ? interfere : Effect.void,
                    ),
                    getModelContextWindow: () => 1_000_000,
                    tokenUsageByRunOrdinal: Object.fromEntries(
                      [20_000, 80_000, 140_000, 190_000, 250_000].map((usedTokens, index) => [
                        index + 1,
                        { usedTokens, maxTokens: 1_000_000 },
                      ]),
                    ),
                  }),
                ]),
                {
                  databaseLayer: layerDatabase,
                  settings: { contextRestartAboveTokens: 200_000 },
                },
              ).pipe(Layer.provide(layerCoordinator)),
              layerTitleProject(layerDatabase, cwd),
            ),
          ),
        );
      }),
    ),
  );
});
