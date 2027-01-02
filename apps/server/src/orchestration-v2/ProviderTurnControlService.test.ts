import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { ServerSettingsError } from "@t3tools/contracts/settings";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { claudeProvider, disabledLayer, makeFixture } from "../skillPacks/SkillPacks.testkit.ts";
import * as ServerSettings from "../serverSettings.ts";
import { assert, it } from "effect-rstest";
import {
  CommandId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { PolicyOwnedInterruptTarget } from "./EffectOutbox.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ThreadPolicyRegistry from "../plugins/ThreadPolicyRegistry.ts";
import * as ContextCoordinator from "../plugins/ContextCoordinator.ts";
import * as ContextDeliveryStore from "../plugins/ContextDeliveryStore.ts";

const driver = ProviderDriverKind.make("codex");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.4",
} satisfies ModelSelection;

const layerTurnControlWithTestConfig = ProviderTurnControlService.layer.pipe(
  Layer.provide(
    ServerConfig.layerTest("/workspace", { prefix: "t3-provider-turn-control-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
  ),
);
const layerTurnControl = layerTurnControlWithTestConfig.pipe(
  Layer.provide(
    FileSystem.layerNoop({
      readFileString: () => Effect.die("unused captain instructions"),
    }),
  ),
);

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

function steerSnapshot(providerTurnId: ProviderTurnId, stopped = false) {
  return Effect.succeed({
    type: "user_message",
    status: stopped ? "cancelled" : "pending",
    inputIntent: "steer",
    providerTurnId,
  } as OrchestrationV2TurnItem);
}

function layerProjectionStore(
  providerTurnId: ProviderTurnId,
  getProviderControlContext: ProjectionStore.ProjectionStoreV2["Service"]["getProviderControlContext"],
  thread?: OrchestrationV2ThreadProjection["thread"],
  resolveBinding?: ProjectionStore.ProjectionStoreV2["Service"]["getThreadPolicyBinding"],
  runs?: ReadonlyArray<OrchestrationV2Run>,
) {
  return Layer.mock(ProjectionStore.ProjectionStoreV2)({
    getProviderControlContext,
    getTurnItem: () => steerSnapshot(providerTurnId),
    ...(resolveBinding && { getThreadPolicyBinding: resolveBinding }),
    ...(runs && { getThreadRecords: () => Effect.succeed({ runs } as never) }),
    getThread: () =>
      thread === undefined ? Effect.die("unused getThread") : Effect.succeed(thread),
    getThreadProjection: () => Effect.die("control effects must not load transcript"),
  });
}

function layerSessions(
  liveSessionId: ProviderSessionId,
  runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
  exact?: { readonly generation: string },
) {
  return Layer.succeed(
    ProviderSessionManager.ProviderSessionManagerV2,
    ProviderSessionManager.ProviderSessionManagerV2.of({
      getExactInterruptRuntime: () =>
        exact === undefined ? Effect.succeedNone : Effect.succeedSome({ runtime, ...exact }),
      holdForTurnStart: (_input, effect) => effect,
      shutdown: Effect.void,
      checkCompatible: () => Effect.void,
      open: () => Effect.die("unused open"),
      get: (providerSessionId) =>
        Effect.succeed(providerSessionId === liveSessionId ? Option.some(runtime) : Option.none()),
      getOrReopen: () => Effect.die("unused getOrReopen"),
      isLive: (providerSessionId) => Effect.succeed(providerSessionId === liveSessionId),
      close: () => Effect.void,
      closeInstance: () => Effect.void,
      release: () => Effect.void,
      detach: () => Effect.void,
      otherWorkingThreads: () => Effect.succeed([]),
      releaseUnlessBusy: () => Effect.succeed(true),
      forgetLoadedProviderThread: () => Effect.void,
      mcpCredentialFor: () => Effect.undefined,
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
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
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
      const layerProjection = layerProjectionStore(providerTurnId, (_threadId, target) =>
        Ref.get(projection).pipe(
          Effect.map((current) => ({
            isCaptain: false,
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
      const layerControl = layerTurnControl.pipe(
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
  "captain-no-mention",
  "plain-name",
  "record-only",
  "project-disabled",
  "pack-failure",
  "settings-failure",
] as const)("steer consumes pstack before native projection, enabled=%s", (mode) =>
  Effect.gen(function* () {
    const enabled = mode !== false;
    const isCaptain = mode === "captain-no-mention";
    const noMention = mode === "no-mention" || isCaptain;
    const authoredByUser = !["agent-authored", "local-peer", "linked-peer"].includes(String(mode));
    const shouldExpand =
      enabled &&
      authoredByUser &&
      mode !== "notification" &&
      mode !== "delegated-completion" &&
      !noMention &&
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
        : ServerSettings.layerTest({
            pluginModelRoles: {
              "t3/pstack/architect-runners": [
                {
                  kind: "model" as const,
                  selection: { instanceId: claudeProvider.instanceId, model: "claude-opus-5-5" },
                },
              ],
            },
          }),
    );
    if (mode === "pack-failure") fixture.plugin.failing = true;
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
    const receivedMessages: ProviderAdapter.ProviderAdapterTurnMessage[] = [];
    let threadReads = 0;
    const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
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
        capabilities: CodexProviderCapabilities,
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
    const controlLayer = isCaptain
      ? layerTurnControlWithTestConfig.pipe(Layer.provide(FileSystem.layerNoop({})))
      : layerTurnControl;
    const layers = controlLayer.pipe(
      Layer.provide(McpAppModelContext.layerEmpty),
      Layer.provide(
        Layer.mergeAll(
          fixture.layer,
          fixture.settingsLayer,
          Layer.mock(EventSink.EventSinkV2)({ updateSteer: () => Effect.succeed(true) }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getTurnItem: () => steerSnapshot(providerTurnId),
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
            getProviderControlContext: (_threadId, target) =>
              Effect.succeed({
                isCaptain: target.readCaptain === true && isCaptain,
                providerThread,
                providerTurn: projection.providerTurns[0],
                attempt: undefined,
                run: {
                  id: runId,
                  activeAttemptId: attemptId,
                } as OrchestrationV2ThreadProjection["runs"][number],
                message: {
                  id: messageId,
                  text:
                    mode === "plain-name"
                      ? `Discuss pstack:architect ${formatComposerContextReference(native)}`
                      : noMention
                        ? `Refine ${formatComposerContextReference(native)}`
                        : `${mode === "record-only" ? "" : "Result mentions $pstack:architect then "}${formatComposerContextReference(record)} refine ${formatComposerContextReference(native)}`,
                  context: {
                    version: 1,
                    records: noMention || mode === "plain-name" ? [native] : [record, native],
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
    if (!enabled) fixture.plugin.disable();
    yield* Effect.gen(function* () {
      if (mode === "project-disabled") {
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          projectSettingsOverrides: {
            [projection.thread.projectId]: {
              providerInstances: { [claudeProvider.instanceId]: { enabled: false } },
            },
          },
        });
      }
      yield* (yield* ProviderTurnControlService.ProviderTurnControlServiceV2).steer({
        threadId,
        providerSessionId,
        providerThreadId,
        providerTurnId,
        messageId,
      });
    }).pipe(Effect.provide(Layer.merge(layers, fixture.settingsLayer)));
    const locates = mode === "plain-name";
    // A message that names no plugin's pack must not cost a thread read.
    const asksPack = shouldExpand || locates || !enabled;
    assert.equal(threadReads, asksPack || mode === "local-peer" ? 1 : 0);
    assert.lengthOf(received, 1);
    assert.include(received[0]!, "native:review");
    if (isCaptain) assert.include(received[0]!, "you are the captain; never do work yourself");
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
      if (mode === "project-disabled") assert.include(received[0]!, "is unavailable:");
      else assert.notInclude(received[0]!, "is unavailable:");
      assert.include(received[0]!, "<t3_pstack>");
      assert.notInclude(received[0]!, "$pstack:architect");
    } else if (locates) {
      assert.include(received[0]!, "T3 Code's pstack plugin supplies pstack.");
      assert.notInclude(received[0]!, "target.role");
    } else {
      assert.notInclude(received[0]!, "<t3_pstack>");
      if (!noMention) assert.include(received[0]!, "pstack:architect");
    }
  }).pipe(Effect.provide(NodeServices.layer)),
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
    const steered: Array<ProviderAdapter.ProviderAdapterSteerInput> = [];
    const runtime = {
      instanceId: providerInstanceId,
      driver,
      providerSessionId: sessionId,
      steerTurn: (input: ProviderAdapter.ProviderAdapterSteerInput) =>
        Effect.sync(() => void steered.push(input)),
    } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime;
    const layerControl = layerTurnControl.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerProjectionStore(
            providerTurnId,
            () =>
              Effect.succeed({
                isCaptain: false,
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
            {
              ...projection.thread,
              lineage: {
                ...projection.thread.lineage,
                relationshipToParent: "subagent",
                parentThreadId: ThreadId.make("thread:steer-sender"),
              },
            },
          ),
          layerSessions(sessionId, runtime),
          Layer.mock(EventSink.EventSinkV2)({ updateSteer: () => Effect.succeed(true) }),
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
  { sent: "a user's message", wake: {}, reported: true },
  { sent: "an obsolete attempt", wake: {}, reported: false, moved: true },
  {
    sent: "a notification",
    wake: {
      notification: { source: { kind: "monitor" }, outcome: "updated", summary: "Build finished" },
    },
    reported: false,
  },
  {
    sent: "a child result",
    wake: {
      delegatedCompletion: { parentRunId: "run:parent", generation: 1, taskIds: ["task:child"] },
    },
    reported: false,
  },
])("a steer with unknown delivery is retried only for a wake: $sent", ({ wake, reported, moved }) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:steer-unknown");
    const sessionId = ProviderSessionId.make("provider-session:steer-unknown");
    const providerTurnId = ProviderTurnId.make("provider-turn:steer-unknown");
    const attemptId = RunAttemptId.make("run-attempt:steer-unknown");
    const messageId = MessageId.make("message:steer-unknown");
    const providerThread = {
      id: ProviderThreadId.make("provider-thread:steer-unknown"),
      driver,
      providerInstanceId,
      providerSessionId: sessionId,
    } as OrchestrationV2ProviderThread;
    const projection = makeProjection({ now, threadId, providerThread, providerTurnId, attemptId });
    const notices: Array<string | null> = [];
    let writes = 0;
    let sends = 0;
    const runtime = {
      instanceId: providerInstanceId,
      driver,
      providerSessionId: sessionId,
      steerTurn: () => {
        sends++;
        return Effect.fail(
          new ProviderAdapter.ProviderAdapterSteerRunError({
            driver,
            providerThreadId: providerThread.id,
            providerTurnId,
            deliveryUnknown: true,
          }),
        );
      },
    } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime;
    const layerControl = layerTurnControl.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerProjectionStore(
            providerTurnId,
            () =>
              Effect.succeed({
                isCaptain: false,
                providerThread,
                providerTurn: projection.providerTurns[0],
                attempt: projection.attempts[0],
                message: {
                  id: messageId,
                  text: "Also check the tests.",
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                  ...wake,
                } as unknown as NonNullable<
                  ProjectionStore.ProjectionProviderControlContext["message"]
                >,
                run: {
                  id: RunId.make("run:steer-unknown"),
                  status: "running",
                  activeAttemptId: moved ? RunAttemptId.make("replacement") : attemptId,
                  rootNodeId: null,
                  providerInstanceId,
                } as OrchestrationV2Run,
              }),
            projection.thread,
            undefined,
            // A child result is steered only while its parent run still has this delivery open.
            [
              {
                id: RunId.make("run:parent"),
                delegatedCompletion: {
                  disposition: "open",
                  delivery: { messageId, generation: 1, taskIds: ["task:child"] },
                },
              } as unknown as OrchestrationV2Run,
            ],
          ),
          layerSessions(sessionId, runtime),
          Layer.mock(EventSink.EventSinkV2)({
            updateSteer: ({ signal }) =>
              Effect.suspend(() => {
                if (signal === "unknown") {
                  if (++writes === 1)
                    return Effect.fail(
                      new EventSink.EventSinkWriteError({ eventCount: 2, cause: "busy" }),
                    );
                  notices.push("Steer delivery not confirmed");
                }
                return Effect.succeed(signal === "offer");
              }),
          }),
          ServerSettings.layerTest(),
          disabledLayer,
          Layer.mock(McpAppModelContext.McpAppModelContext)({
            forThread: () => Effect.succeed([]),
          }),
        ),
      ),
    );
    const steered = yield* ProviderTurnControlService.ProviderTurnControlServiceV2.use((control) =>
      control.steer({
        threadId,
        providerSessionId: sessionId,
        providerThreadId: providerThread.id,
        providerTurnId,
        messageId,
      }),
    ).pipe(Effect.result, Effect.provide(layerControl));
    // The outbox retries a steer that fails, so a reported one must succeed.
    assert.equal(steered._tag, reported ? "Success" : "Failure");
    assert.deepEqual(notices, reported ? ["Steer delivery not confirmed"] : []);
    assert.equal(writes, reported ? 2 : 0);
    assert.equal(sends, moved ? 0 : 1);
    if (moved && steered._tag === "Failure") assert.isTrue(steered.failure.steerDeclined);
  }),
);

// A steer carries plugin context only through the coordinator's final source check.
const pluginSteerCases = [
  "deliver",
  "reference",
  "edited-reference",
  "child-reference",
  "policy-retired",
  "policy-rebound",
  "policy-already-unavailable",
  "policy-retired-during-preparation",
  "stale",
  "already-delivered",
  "uncertain",
  "target-moved",
  "sender",
  "text",
  "payload",
  "full-turn",
  "budget-exhausted",
] as const;
it.effect.each(pluginSteerCases)(
  "checks the active provider turn and plugin budget before steering (%s)",
  (mode) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:steer-plugin-context");
      const sessionId = ProviderSessionId.make("provider-session:steer-plugin-context");
      const providerTurnId = ProviderTurnId.make("provider-turn:steer-plugin-context");
      const attemptId = RunAttemptId.make("run-attempt:steer-plugin-context");
      const runId = RunId.make("run:steer-plugin-context");
      const messageId = MessageId.make("message:steer-plugin-context");
      const providerThread = {
        id: ProviderThreadId.make("provider-thread:steer-plugin-context"),
        driver,
        providerInstanceId,
        providerSessionId: sessionId,
        nativeThreadRef: null,
      } as unknown as OrchestrationV2ProviderThread;
      const projection = makeProjection({
        now,
        threadId,
        providerThread,
        providerTurnId,
        attemptId,
      });
      const steered: Array<ProviderAdapter.ProviderAdapterSteerInput> = [];
      const child =
        mode === "child-reference"
          ? { parentRunId: runId, generation: 1, taskIds: [NodeId.make("task:child")] }
          : undefined;
      const reference = mode === "reference" || mode === "edited-reference" || child !== undefined;
      const longText = "Review the outstanding changes. ".repeat(50);
      const runtime = {
        prefersMessageReferences: reference,
        instanceId: providerInstanceId,
        driver,
        providerSessionId: sessionId,
        steerTurn: (input: ProviderAdapter.ProviderAdapterSteerInput) =>
          Effect.sync(() => void steered.push(input)),
      } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime;
      let runAttemptId: RunAttemptId = attemptId;
      const fullTurn = {
        ...projection.providerTurns[0]!,
        tokenUsage: { usedTokens: 31_500, maxTokens: 32_000, updatedAt: DateTime.formatIso(now) },
      };
      let providerTurn = mode === "full-turn" ? fullTurn : projection.providerTurns[0];
      const binding = {
        kind: { pluginId: "example/steer", localId: "review", contractVersion: "1" },
        revision: 1,
        configVersion: 1,
        config: {},
      };
      let active =
        mode !== "policy-already-unavailable" &&
        mode !== "already-delivered" &&
        mode !== "uncertain";
      const thread = { ...projection.thread, policy: { ...binding } };
      let outcome: "unsent" | "uncertain" | undefined;
      let preparing = false;
      const budgets: number[] = [];
      const deliveries: Array<ContextCoordinator.ContextDeliveryInput> = [];
      const coordinator: ContextCoordinator.ContextCoordinator["Service"] = {
        hasHandoffSummaries: Effect.succeed(false),
        summarizeHandoff: () => Effect.succeed([]),
        hasSessionTransitions: Effect.succeed(false),
        prepareSessionTransition: () => Effect.succeedNone,
        hasContributors: () => Effect.succeed(true),
        checkReplay: () =>
          mode === "already-delivered" || mode === "uncertain"
            ? Effect.fail(new ContextDeliveryStore.ContextDeliveryError({ reason: mode }))
            : Effect.void,
        deliver: <A, E, R>(
          input: ContextCoordinator.ContextDeliveryInput,
          send: (context: string) => Effect.Effect<A, E, R>,
          classifyFailure: (error: E) => "unsent" | "uncertain",
        ) =>
          Effect.gen(function* () {
            deliveries.push(input);
            preparing = true;
            if (mode === "policy-retired-during-preparation") active = false;
            if (mode === "stale" || mode === "policy-retired-during-preparation")
              return yield* new ContextCoordinator.ContextPreparationError({ reason: "stale" });
            if (mode === "target-moved") runAttemptId = RunAttemptId.make("run-attempt:other");
            if (!(yield* input.isCurrent))
              return yield* new ContextCoordinator.ContextPreparationError({ reason: "stale" });
            const budget =
              typeof input.budgetBytes === "number"
                ? Effect.succeed(input.budgetBytes)
                : input.budgetBytes;
            if (mode === "budget-exhausted") {
              budgets.push(yield* budget);
              providerTurn = fullTurn;
            }
            const available = yield* budget;
            budgets.push(available);
            if (available === 0)
              return yield* new ContextCoordinator.ContextPreparationError({ reason: "budget" });
            if (mode === "policy-retired") active = false;
            if (mode === "policy-rebound") thread.policy.revision++;
            return yield* send("PLUGIN_STEER_CONTEXT").pipe(
              Effect.tapError((error) =>
                Effect.sync(() => {
                  outcome = classifyFailure(error);
                }),
              ),
            );
          }),
        dropped: () => Effect.void,
      };
      const layerControl = layerTurnControl.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerProjectionStore(
              providerTurnId,
              () =>
                Effect.succeed({
                  isCaptain: false,
                  providerThread,
                  providerTurn,
                  attempt: projection.attempts[0],
                  message: {
                    id: messageId,
                    text:
                      preparing && mode === "text"
                        ? "Changed"
                        : "Also check the linked pull request.",
                    ...(preparing && mode === "sender"
                      ? { senderThreadId: ThreadId.make("different-sender") }
                      : {}),
                    context: {
                      version: 1,
                      records: [
                        {
                          version: 1,
                          contextId: ComposerContextId.make("future-record"),
                          kind: "future",
                          label: "Future",
                          payload: { nested: [preparing && mode === "payload" ? 2 : 1] },
                        },
                      ],
                    },
                    attachments: [],
                    createdBy: "user",
                    creationSource: "web",
                    ...(reference
                      ? {
                          threadId,
                          createdBy: "agent",
                          creationSource: child ? "server" : "mcp",
                          ...(child
                            ? { delegatedCompletion: child }
                            : { senderThreadId: ThreadId.make("thread:sender") }),
                          context: undefined,
                          text:
                            preparing && mode === "edited-reference" ? longText + "Edit" : longText,
                        }
                      : {}),
                  } as unknown as NonNullable<
                    ProjectionStore.ProjectionProviderControlContext["message"]
                  >,
                  run: {
                    id: runId,
                    status: "running",
                    activeAttemptId: runAttemptId,
                  } as OrchestrationV2Run,
                }),
              thread,
              () => Effect.succeed(binding),
              child && [
                {
                  id: child.parentRunId,
                  delegatedCompletion: {
                    disposition: "open",
                    delivery: { messageId, generation: child.generation, taskIds: child.taskIds },
                  },
                } as unknown as OrchestrationV2Run,
              ],
            ),
            Layer.mock(ThreadPolicyRegistry.ThreadPolicyRegistry)({
              resolve: (selected) =>
                active
                  ? Effect.succeed({
                      binding: selected,
                      releaseId: "v1",
                      generation: "one",
                      supportsRelatedWork: false,
                      supportsRelatedWorkInterrupts: false,
                      supportsInitialRelatedWork: false,
                      isCurrent: () => active,
                    })
                  : Effect.fail(
                      new ThreadPolicyRegistry.ThreadPolicyResolutionError({
                        reason: "unavailable",
                      }),
                    ),
            }),
            layerSessions(sessionId, runtime),
            Layer.mock(EventSink.EventSinkV2)({ updateSteer: () => Effect.succeed(true) }),
            ServerSettings.layerTest(),
            disabledLayer,
            Layer.mock(McpAppModelContext.McpAppModelContext)({
              forThread: () => Effect.succeed([]),
            }),
            Layer.succeed(ContextCoordinator.ContextCoordinator, coordinator),
          ),
        ),
      );

      const exit = yield* Effect.gen(function* () {
        const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
        yield* control.steer({
          threadId,
          providerSessionId: sessionId,
          providerThreadId: providerThread.id,
          providerTurnId,
          messageId,
        });
      }).pipe(Effect.provide(layerControl), Effect.exit);

      if (reference) {
        assert.lengthOf(deliveries, 1);
        const prompt = deliveries[0]!.turn.text;
        assert.include(prompt, child ? "task_status" : "Read the message with t3_thread_read");
        if (child) {
          assert.include(prompt, child.taskIds[0]!);
          assert.deepEqual(steered[0]?.message.delegatedCompletion, child);
        }
        if (mode === "edited-reference") {
          assert.isTrue(Exit.isFailure(exit));
          assert.isEmpty(steered);
        } else {
          assert.isTrue(Exit.isSuccess(exit));
          assert.lengthOf(steered, 1);
          assert.include(steered[0]!.message.text, "PLUGIN_STEER_CONTEXT");
          assert.include(steered[0]!.message.text, prompt);
          assert.notInclude(steered[0]!.message.text, longText);
        }
        return;
      }
      if (mode === "deliver") {
        assert.isTrue(Exit.isSuccess(exit));
        assert.equal(steered.length, 1);
        assert.include(steered[0]!.message.text, "PLUGIN_STEER_CONTEXT");
        assert.isTrue(steered[0]!.message.text.endsWith("Also check the linked pull request."));
        assert.deepInclude(deliveries[0]!.turn, {
          threadId,
          projectId: projection.thread.projectId,
          runId,
          attemptId,
          messageId,
          phase: "steer",
        });
        return;
      }
      if (mode === "policy-retired" || mode === "policy-rebound") assert.equal(outcome, "unsent");
      if (mode === "policy-already-unavailable") assert.isEmpty(deliveries);
      if (
        (mode === "policy-retired-during-preparation" || mode === "stale") &&
        Exit.isFailure(exit)
      ) {
        assert.deepInclude(Cause.squash(exit.cause), {
          cause:
            mode === "stale"
              ? new ContextCoordinator.ContextPreparationError({ reason: "stale" })
              : new ThreadPolicyRegistry.ThreadPolicyResolutionError({ reason: "stale" }),
        });
      }
      if (mode === "budget-exhausted") {
        assert.isAbove(budgets[0]!, 0);
        assert.equal(budgets[1], 0);
      }
      if (mode === "full-turn") assert.deepEqual(budgets, [0]);
      assert.equal(steered.length, 0);
      assert.equal(Exit.isSuccess(exit), mode === "already-delivered");
      if (mode === "already-delivered" || mode === "uncertain") assert.equal(deliveries.length, 0);
      if (mode === "uncertain" && Exit.isFailure(exit)) {
        assert.deepInclude(Cause.squash(exit.cause), {
          cause: new ContextDeliveryStore.ContextDeliveryError({ reason: "uncertain" }),
        });
      }
    }),
);

function makeExactInterruptFixture(now: DateTime.Utc) {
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
  return { threadId, providerSessionId, providerThread, target, context };
}

function makeRuntimeWithoutExactInterrupt(now: DateTime.Utc, providerSessionId: ProviderSessionId) {
  return {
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
      capabilities: CodexProviderCapabilities,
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
  } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
}

it.effect.each([
  "current",
  "missing-marker",
  "new-runtime",
  "changed-before-native",
  "revoked-during-eligibility",
  "replaced-during-eligibility",
  "timeout",
] as const)("delivers an accepted exact interrupt only to its captured runtime: %s", (change) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const { threadId, providerSessionId, target, context } = makeExactInterruptFixture(now);
    let current = change !== "missing-marker";
    const exact = { generation: change === "new-runtime" ? "generation-2" : "generation-1" };
    let adapterEntries = 0;
    const nativeCalls: Array<{
      runId: RunId;
      attemptId: RunAttemptId;
      providerTurnId: ProviderTurnId;
      nativeThreadId: string;
      nativeTurnId: string;
    }> = [];
    const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
      ...makeRuntimeWithoutExactInterrupt(now, providerSessionId),
      exactInterrupt: {
        // Eligibility is the last adapter call before the service rechecks the live target.
        canInterrupt: () =>
          Effect.sync(() => {
            if (change === "revoked-during-eligibility") current = false;
            if (change === "replaced-during-eligibility") exact.generation = "generation-2";
            return true;
          }),
        interrupt: (input) =>
          Effect.gen(function* () {
            adapterEntries++;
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
    const settled = {
      ...context,
      isCaptain: false,
      message: undefined,
      providerTurn: { ...context.providerTurn, status: "interrupted" as const },
      attempt: { ...context.attempt, status: "interrupted" as const },
    };
    const layerControl = layerTurnControl.pipe(
      Layer.provide(disabledLayer),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getPolicyOwnedInterruptContext: () => Effect.succeed(current ? context : undefined),
            getProviderControlContext: () => Effect.succeed(settled),
          }),
          layerSessions(providerSessionId, runtime, exact),
          Layer.mock(EventSink.EventSinkV2)({ latestSequence: () => Effect.succeed(0) }),
          McpAppModelContext.layerEmpty,
        ),
      ),
    );
    const result = yield* Effect.gen(function* () {
      const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
      return yield* control.interruptExact({ threadId, target });
    }).pipe(Effect.provide(layerControl), Effect.result);
    const reachesAdapter =
      change === "current" || change === "timeout" || change === "changed-before-native";
    assert.equal(adapterEntries, reachesAdapter ? 1 : 0);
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
        assert.isTrue(
          result.failure._tag === "ProviderTurnControlError" && result.failure.unresponsive,
        );
    } else {
      assert.equal(result._tag, "Success");
      if (result._tag === "Success")
        assert.equal(result.success, change === "current" ? "interrupted" : "stale");
    }
  }),
);

it.effect.each([
  { name: "no live runtime", expected: "unavailable" },
  { name: "no exact capability", expected: "unavailable" },
  { name: "another provider instance", expected: "stale-decision" },
  // A user's Stop goes on with the ordinary interrupt; a plugin's own request waits.
  { name: "adapter declines the target", expected: "unavailable" },
  { name: "adapter declines a plugin's request", expected: "busy" },
  { name: "eligible", expected: undefined },
] as const)(
  "admits an exact interrupt only against a live capable runtime: $name",
  ({ name, expected }) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const { threadId, providerSessionId, providerThread, target, context } =
        makeExactInterruptFixture(now);
      const { policyWork, runtimeGeneration } = target;
      const base = makeRuntimeWithoutExactInterrupt(now, providerSessionId);
      const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
        ...base,
        ...(name === "another provider instance"
          ? { instanceId: ProviderInstanceId.make("other-instance") }
          : {}),
        ...(name === "no exact capability"
          ? {}
          : {
              exactInterrupt: {
                canInterrupt: () => Effect.succeed(!name.startsWith("adapter declines")),
                interrupt: () => Effect.die("Admission must not interrupt."),
              },
            }),
      };
      const layerControl = layerTurnControl.pipe(
        Layer.provide(disabledLayer),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadRecords: () =>
                Effect.succeed({
                  runs: [context.run],
                  attempts: [context.attempt],
                  providerThreads: [providerThread],
                  providerTurns: [context.providerTurn],
                } as never),
              assertThreadPolicyWork: () => Effect.undefined,
            }),
            layerSessions(
              providerSessionId,
              runtime,
              name === "no live runtime" ? undefined : { generation: runtimeGeneration },
            ),
            Layer.mock(EventSink.EventSinkV2)({ updateSteer: () => Effect.succeed(true) }),
            McpAppModelContext.layerEmpty,
          ),
        ),
      );
      const result = yield* Effect.gen(function* () {
        const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
        return yield* control.prepareExactInterrupt({
          threadId,
          requestId: target.requestId,
          sourceCommandId: target.sourceCommandId,
          runId: target.runId,
          messageId: target.messageId,
          attemptId: target.attemptId,
          providerThreadId: target.providerThreadId,
          providerTurnId: target.providerTurnId,
          ...(name === "adapter declines a plugin's request"
            ? {}
            : {
                stoppedWork: {
                  parentThreadId: policyWork.parentThreadId,
                  childThreadId: threadId,
                  runId: target.runId,
                  messageId: target.messageId,
                  policyWork,
                  attemptId: target.attemptId,
                  providerTurnId: target.providerTurnId,
                },
              }),
        });
      }).pipe(Effect.provide(layerControl), Effect.result);
      if (expected === undefined) {
        assert.equal(result._tag, "Success");
        if (result._tag === "Success") assert.deepEqual(result.success, target);
      } else {
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure") {
          assert.equal(result.failure._tag, "ThreadPolicyRefusal");
          if (result.failure._tag === "ThreadPolicyRefusal")
            assert.equal(result.failure.reason, expected);
        }
      }
    }),
);
