import { rs } from "@rstest/core";
import { assert, it } from "effect-rstest";
import { AgentScope } from "@t3tools/shared/AgentScope";
import {
  CommandId,
  ContextTransferId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as ModelEvaluations from "../modelEvaluations/ModelEvaluations.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { ThreadHandoff } from "../peer/handoff/ThreadHandoff.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { CLAUDE_PROVIDER } from "./Adapters/ClaudeAdapter.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { OrchestrationEffectRequestV2 } from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { pendingStoppedDelegatedTasks } from "./RestartBackgroundNote.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import { makeControlledProvider } from "../../testkit/ControlledProvider.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = ThreadManagementService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      ),
      EventStore.layer.pipe(Layer.provide(layerDatabase)),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "thread-stop" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
);

const encodeEffectRequest = Schema.encodeSync(Schema.fromJsonString(OrchestrationEffectRequestV2));

const pullRequest = (number: number) => ({
  host: "github.com",
  repository: "pingdotgg/t3code",
  number,
});

const createWatchingThread = (threadId: ThreadId, number: number) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:thread-stop"),
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* watch(threadId, number);
  });

const watch = (threadId: ThreadId, number: number) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make(`watch:${threadId}:${number}`),
      threadId,
      ...pullRequest(number),
      watching: true,
      link: { url: `https://github.com/pingdotgg/t3code/pull/${number}`, source: "agent" },
    });
  });

const send = (threadId: ThreadId, text: string, type: "start_immediately" | "queue_after_active") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${threadId}:${text}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:${text}`),
      text,
      attachments: [],
      dispatchMode: { type },
      createdBy: "user",
      creationSource: "web",
    });
  });

const delegateFrom = (run: OrchestrationV2Run, task: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(`delegate:${task}`),
      parentThreadId: run.threadId,
      parentRunId: run.id,
      parentNodeId: run.rootNodeId!,
      task,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
      createdBy: "agent",
      creationSource: "mcp",
    });
  });

/** Records a provider turn Stop has to interrupt, so the run outlives Stop's commit. */
const startTurn = (run: OrchestrationV2Run) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make(`event:start-turn:run:${run.id}`),
      type: "run.updated",
      threadId: run.threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "running", startedAt: now },
    });
    yield* projections.apply({
      id: EventId.make(`event:start-turn:turn:${run.id}`),
      type: "provider-turn.updated",
      threadId: run.threadId,
      occurredAt: now,
      payload: {
        id: ProviderTurnId.make(`provider-turn:${run.id}`),
        providerThreadId: run.providerThreadId!,
        nodeId: run.rootNodeId!,
        runAttemptId: run.activeAttemptId!,
        nativeTurnRef: null,
        ordinal: run.ordinal,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });
  });

const delegate = (parentThreadId: ThreadId, task: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;
    yield* delegateFrom(parentRun, task);
    const projection = yield* orchestrator.getThreadProjection(parentThreadId);
    return projection.subagents.find((candidate) => candidate.prompt === task)!.childThreadId!;
  });

const threadState = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* orchestrator.getThreadProjection(threadId);
    return {
      runs: projection.runs.map((run) => `${run.status}${run.queueHeld === true ? ":held" : ""}`),
      watched: (projection.thread.pullRequests ?? [])
        .filter((link) => link.watch !== undefined)
        .map((link) => link.number),
    };
  });

it.effect.each([
  ["idle", "thread.stop"],
  ["idle", "run.interrupt"],
  ["idle", "subagent.stop"],
  ["running", "subagent.stop"],
  ["bound", "subagent.stop"],
  ["correlated", "subagent.stop"],
  ["archived", "thread.stop"],
  ["missing", "thread.stop"],
  ["running", "thread.stop"],
  ["queued", "thread.stop"],
  ["waiting", "thread.stop"],
  ["correlated", "thread.stop"],
  ["provider-active", "thread.stop"],
  ["roster", "thread.stop"],
  ["background", "thread.stop"],
  ["question", "thread.stop"],
  ["restart", "thread.stop"],
] as const)(
  "Stop clears an orphaned follow-up when its child is finished; its own Stop does unless a run is bound (%s via %s)",
  ([childState, type]) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parentThreadId = ThreadId.make(`thread:orphan-parent:${childState}`);
      yield* createWatchingThread(parentThreadId, 1);
      yield* send(parentThreadId, "parent", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "original task");
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const child = yield* orchestrator.getThreadProjection(childThreadId);
      const original = parent.subagents[0]!;
      const originalItem = parent.turnItems.find((item) => item.type === "subagent")!;
      const originalNode = parent.nodes.find((node) => node.id === original.id)!;
      const taskId = NodeId.make(`node:orphan-followup:${childState}`);
      const itemId = TurnItemId.make(`item:orphan-followup:${childState}`);
      const followupChildThreadId =
        childState === "missing" ? ThreadId.make("thread:missing-child") : childThreadId;
      const now = yield* DateTime.now;
      let sequence = 0;
      const apply = (event: Omit<OrchestrationV2DomainEvent, "id">) =>
        projections.apply({
          ...event,
          id: EventId.make(`event:orphan:${childState}:${sequence++}`),
        } as OrchestrationV2DomainEvent);
      yield* apply({
        type: "subagent.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...original,
          status: "completed",
          result: "Original result",
          completedAt: now,
          completionDelivery: { state: "acknowledged", observedByRunId: null },
        },
      });
      yield* apply({
        type: "context-transfer.created",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...child.contextTransfers[0]!,
          id: ContextTransferId.make(`transfer:original-result:${childState}`),
          type: "subagent_result",
          sourceThreadId: childThreadId,
          targetThreadId: parentThreadId,
          sourcePoint: { threadId: childThreadId, runId: child.runs[0]!.id },
          targetRunId: parent.runs[0]!.id,
        },
      });
      yield* apply({
        type: "node.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...originalNode, status: "completed", completedAt: now },
      });
      yield* apply({
        type: "turn-item.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...originalItem, status: "completed", completedAt: now },
      });
      yield* apply({
        type: "subagent.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...original,
          id: taskId,
          childThreadId: followupChildThreadId,
          status: "running",
          result: null,
          completedAt: null,
        },
      });
      yield* apply({
        type: "node.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...originalNode, id: taskId, status: "running" },
      });
      assert.equal(originalItem.type, "subagent");
      if (originalItem.type !== "subagent") return;
      yield* apply({
        type: "turn-item.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: {
          ...originalItem,
          id: itemId,
          nodeId: taskId,
          subagentId: taskId,
          childThreadId: followupChildThreadId,
          status: "running",
        },
      });
      const runAtStart = child.runs[0]!;
      const childRunStatus =
        childState === "running" || childState === "queued" || childState === "waiting"
          ? childState
          : childState === "bound"
            ? "running"
            : "completed";
      yield* apply({
        type: "run.updated",
        threadId: childThreadId,
        occurredAt: now,
        payload: { ...runAtStart, status: "running", delegatedTaskId: taskId },
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]?.delegatedTaskId,
        taskId,
      );
      // A terminal write based on the attempt's start snapshot loses a later steer binding.
      yield* apply({
        type: "run.updated",
        threadId: childThreadId,
        occurredAt: now,
        payload: {
          ...runAtStart,
          status: childRunStatus,
          completedAt: childRunStatus === "completed" ? now : null,
          ...(childState === "correlated" || childState === "bound"
            ? { delegatedTaskId: taskId }
            : {}),
        },
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]?.delegatedTaskId,
        childState === "correlated" || childState === "bound" ? taskId : undefined,
      );
      if (childState === "provider-active" || childState === "roster") {
        yield* apply({
          type: "provider-thread.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            ...child.providerThreads[0]!,
            status: childState === "provider-active" ? "active" : "idle",
            pendingBackgroundTasks:
              childState === "roster" ? [{ taskId: "background-task", kind: "command" }] : [],
          },
        });
      }
      if (childState === "background") {
        yield* apply({
          type: "turn-item.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            ...originalItem,
            id: TurnItemId.make("item:child-background"),
            threadId: childThreadId,
            runId: runAtStart.id,
            nodeId: runAtStart.rootNodeId,
            type: "command_execution",
            status: "running",
            input: "test background work",
          },
        });
      }
      if (childState === "question") {
        yield* apply({
          type: "runtime-request.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make("request:child-question"),
            nodeId: runAtStart.rootNodeId!,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        });
      }
      if (childState === "restart") {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* outbox.enqueue([
          {
            id: `effect:restart-continuation:${runAtStart.id}`,
            commandId: CommandId.make("command:child-restart"),
            threadId: childThreadId,
            request: { type: "provider-runtime.continue", sourceRunId: runAtStart.id },
          },
        ]);
      }
      yield* apply({
        type: "run.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...parent.runs[0]!, status: "completed", completedAt: now },
      });
      if (type === "run.interrupt") {
        const run = parent.runs[0]!;
        yield* apply({
          type: "provider-turn.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: {
            id: ProviderTurnId.make("provider-turn:orphan-parent"),
            providerThreadId: run.providerThreadId!,
            nodeId: run.rootNodeId!,
            runAttemptId: run.activeAttemptId!,
            nativeTurnRef: null,
            ordinal: 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        });
        yield* apply({
          type: "run-attempt.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: { ...parent.attempts[0]!, status: "completed", completedAt: now },
        });
        yield* apply({
          type: "node.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: {
            ...parent.nodes.find((node) => node.id === run.rootNodeId)!,
            status: "completed",
            completedAt: now,
          },
        });
      }
      if (childState === "archived") {
        yield* apply({
          type: "thread.archived",
          threadId: childThreadId,
          occurredAt: now,
          payload: { ...child.thread, archivedAt: now },
        });
      }
      const childBeforeStop = yield* orchestrator.getThreadProjection(childThreadId);
      assert.lengthOf(
        ((yield* orchestrator.getThreadShell(parentThreadId))?.pendingBackgroundTasks ?? []).filter(
          (task) => task.kind === "subagent",
        ),
        1,
      );
      const stop = {
        commandId: CommandId.make(`stop-orphan:${childState}`),
        threadId: parentThreadId,
      };
      const parentBeforeStop = yield* orchestrator.getThreadProjection(parentThreadId);
      yield* TestClock.adjust("1 day");
      yield* orchestrator.dispatch(
        type === "run.interrupt"
          ? { ...stop, type, runId: parent.runs.at(-1)!.id, holdQueue: true }
          : type === "subagent.stop"
            ? { ...stop, type, runId: original.runId!, subagentId: taskId }
            : { ...stop, type },
      );
      const after = yield* orchestrator.getThreadProjection(parentThreadId);
      // Stopping a task nothing is running is not activity on the thread.
      if (type === "subagent.stop") {
        assert.deepEqual(after.thread.updatedAt, parentBeforeStop.thread.updatedAt);
        assert.deepEqual(
          (yield* orchestrator.getThreadShell(parentThreadId))?.updatedAt,
          parentBeforeStop.thread.updatedAt,
        );
      }
      // The Lineage stop of one subagent leaves the parent's watches alone.
      assert.lengthOf(
        (after.thread.pullRequests ?? []).filter((link) => link.watch !== undefined),
        type === "subagent.stop" ? 1 : 0,
      );
      // A task with a bound run, live or ended, keeps its settlement path.
      const expected =
        childState === "bound" || childState === "correlated"
          ? "running"
          : type === "subagent.stop" || childState === "idle" || childState === "archived"
            ? "cancelled"
            : "running";
      assert.equal(after.subagents.find((task) => task.id === taskId)?.status, expected);
      assert.equal(after.nodes.find((node) => node.id === taskId)?.status, expected);
      assert.equal(after.turnItems.find((item) => item.id === itemId)?.status, expected);
      assert.equal(
        after.subagents.find((task) => task.id === taskId)?.completionDelivery?.state,
        type === "subagent.stop" && expected === "running" ? undefined : "disposed",
      );
      assert.equal(
        after.subagents.find((task) => task.id === original.id)?.result,
        "Original result",
      );
      const childAfterStop = yield* orchestrator.getThreadProjection(childThreadId);
      if (type === "subagent.stop") assert.deepEqual(childAfterStop, childBeforeStop);
      else if (childState === "queued") assert.isTrue(childAfterStop.runs[0]!.queueHeld);
      else assert.isTrue(yield* projections.hasRunInterruptRequest(childThreadId, runAtStart.id));
      // Closing a finished child is not activity on it and does not show its work as stopped.
      if (childState === "idle" || childState === "archived") {
        assert.deepEqual(childAfterStop.turnItems, childBeforeStop.turnItems);
        assert.deepEqual(childAfterStop.thread, childBeforeStop.thread);
      }
      if (expected === "cancelled") {
        assert.lengthOf(
          (
            (yield* orchestrator.getThreadShell(parentThreadId))?.pendingBackgroundTasks ?? []
          ).filter((task) => task.kind === "subagent"),
          0,
        );
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`stop-orphan-again:${childState}`),
          threadId: parentThreadId,
        });
        const repeated = yield* orchestrator.getThreadProjection(parentThreadId);
        assert.equal(repeated.subagents.find((task) => task.id === taskId)?.status, "cancelled");
        assert.deepEqual(repeated.messages, after.messages);
        assert.deepEqual(repeated.contextTransfers, after.contextTransfers);
        if (type === "subagent.stop") {
          // A client that missed the cancel, such as one resumed from an older cache, still
          // shows the task as running. Its Stop gets the ended task back.
          const eventStore = yield* EventStore.EventStoreV2;
          const afterSequence = yield* eventStore.latestSequence({ threadId: parentThreadId });
          yield* orchestrator.dispatch({
            ...stop,
            commandId: CommandId.make(`stop-orphan-stale-client:${childState}`),
            type,
            runId: original.runId!,
            subagentId: taskId,
          });
          const resent = yield* eventStore
            .read({ threadId: parentThreadId, afterSequence })
            .pipe(Stream.runCollect);
          assert.deepEqual(
            resent.flatMap(({ event }) =>
              event.type === "subagent.updated" ? [event.payload.status] : [],
            ),
            ["cancelled"],
          );
        }
      }
      // The client follows the task's Stop with one on its child. A child that already
      // finished keeps its place in recency order; the parent's Stop above already closed it.
      if (type === "subagent.stop" && childState === "idle") {
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("settle-orphan-child"),
          threadId: childThreadId,
        });
        const settledChild = yield* orchestrator.getThreadProjection(childThreadId);
        assert.isNotNull(settledChild.thread.settledAt);
        const eventStore = yield* EventStore.EventStoreV2;
        const afterSequence = yield* eventStore.latestSequence({ threadId: childThreadId });
        yield* TestClock.adjust("1 day");
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-orphan-child"),
          threadId: childThreadId,
        });
        const written = yield* eventStore
          .read({ threadId: childThreadId, afterSequence })
          .pipe(Stream.runCollect);
        assert.isEmpty(written);
        const stoppedChild = yield* orchestrator.getThreadProjection(childThreadId);
        assert.deepEqual(stoppedChild.thread.settledAt, settledChild.thread.settledAt);
        assert.deepEqual(stoppedChild.thread.updatedAt, settledChild.thread.updatedAt);
        assert.deepEqual(
          (yield* orchestrator.getThreadShell(childThreadId))?.updatedAt,
          settledChild.thread.updatedAt,
        );
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["run.interrupt", "thread.stop"] as const)(
  "%s still stops the thread and its readable delegated work when a delegated child cannot be read",
  (type) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const sql = yield* SqlClient.SqlClient;
      const parentThreadId = ThreadId.make("thread:unreadable-child-parent");
      yield* createWatchingThread(parentThreadId, 1);
      yield* send(parentThreadId, "parent", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "unreadable child");
      const liveSiblingThreadId = yield* delegate(parentThreadId, "live sibling");
      const idleSiblingThreadId = yield* delegate(parentThreadId, "idle sibling");

      // A follow-up whose finished child no run is bound to is an idle orphan Stop cancels.
      const now = yield* DateTime.now;
      const idleRun = (yield* orchestrator.getThreadProjection(idleSiblingThreadId)).runs[0]!;
      yield* projections.apply({
        id: EventId.make("event:unreadable-child:idle-sibling-completed"),
        type: "run.updated",
        threadId: idleSiblingThreadId,
        runId: idleRun.id,
        occurredAt: now,
        payload: { ...idleRun, status: "completed", completedAt: now },
      });
      const parentBefore = yield* orchestrator.getThreadProjection(parentThreadId);
      const idleTask = parentBefore.subagents.find(
        (task) => task.childThreadId === idleSiblingThreadId,
      )!;
      const orphanId = NodeId.make("node:unreadable-child:idle-orphan");
      yield* projections.apply({
        id: EventId.make("event:unreadable-child:idle-orphan"),
        type: "subagent.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...idleTask, id: orphanId, status: "running", completedAt: null },
      });
      const unreadableTask = parentBefore.subagents.find(
        (task) => task.childThreadId === childThreadId,
      )!;

      yield* sql`
        UPDATE orchestration_v2_projection_runs
        SET payload_json = '{"obsolete":true}'
        WHERE thread_id = ${childThreadId}
      `;
      const commandId = CommandId.make("stop:unreadable-child");
      yield* orchestrator.dispatch(
        type === "thread.stop"
          ? { type, commandId, threadId: parentThreadId }
          : {
              type,
              commandId,
              threadId: parentThreadId,
              runId: parentBefore.runs.at(-1)!.id,
              holdQueue: true,
            },
      );
      assert.deepEqual(yield* threadState(parentThreadId), { runs: ["interrupted"], watched: [] });
      const parentAfter = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.equal(parentAfter.subagents.find((task) => task.id === orphanId)?.status, "cancelled");
      // Stop never reached the unreadable child, so its task is not reported as ended.
      assert.equal(
        parentAfter.subagents.find((task) => task.id === unreadableTask.id)?.status,
        unreadableTask.status,
      );

      // The walk still stops the readable child and reports the one it could not read.
      const walk = yield* Effect.flip(
        threads.stopDelegatedTasks({ threadId: parentThreadId, commandId }),
      );
      assert.deepInclude(walk, { _tag: "OrchestratorProjectionError", threadId: childThreadId });
      assert.deepEqual((yield* threadState(liveSiblingThreadId)).runs, ["interrupted"]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["run.interrupt", "thread.stop"] as const)(
  "%s Stop ends watches, holds queues, and stops the delegated tasks under the thread",
  (type) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const sql = yield* SqlClient.SqlClient;
      const parentThreadId = ThreadId.make("thread:stop-parent");
      yield* createWatchingThread(parentThreadId, 1);
      yield* send(parentThreadId, "first", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "child task");
      assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(childThreadId, 2))));
      const grandchildThreadId = yield* delegate(childThreadId, "grandchild task");
      yield* send(childThreadId, "child follow-up", "queue_after_active");

      const now = yield* DateTime.now;
      const firstRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
      yield* projections.apply({
        id: EventId.make("event:stop-parent:first-run-completed"),
        type: "run.updated",
        threadId: parentThreadId,
        runId: firstRun.id,
        occurredAt: now,
        payload: { ...firstRun, status: "completed", completedAt: now },
      });
      yield* send(parentThreadId, "second", "start_immediately");
      const secondRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;

      const stopCommandId = CommandId.make("stop-parent");
      yield* orchestrator.dispatch(
        type === "thread.stop"
          ? { type, commandId: stopCommandId, threadId: parentThreadId }
          : {
              type,
              commandId: stopCommandId,
              threadId: parentThreadId,
              runId: secondRun.id,
              holdQueue: true,
            },
      );

      assert.deepEqual(yield* threadState(parentThreadId), {
        runs: ["completed", "interrupted"],
        watched: [],
      });
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.equal(parent.subagents[0]?.completionDelivery?.state, "disposed");
      const effects = yield* sql<{ readonly effect_type: string }>`
      SELECT effect_type FROM orchestration_v2_effect_outbox WHERE command_id = ${stopCommandId}
    `;
      assert.include(
        effects.map((row) => row.effect_type),
        "delegated-tasks.stop",
      );

      const childStates = Effect.all([threadState(childThreadId), threadState(grandchildThreadId)]);
      const settled = yield* childStates;
      assert.deepEqual(settled, [
        { runs: ["interrupted", "queued:held"], watched: [] },
        { runs: ["interrupted"], watched: [] },
      ]);
      yield* Effect.flip(delegate(grandchildThreadId, "late grandchild task"));
      assert.isEmpty((yield* orchestrator.getThreadProjection(grandchildThreadId)).subagents);
      yield* threads.stopDelegatedTasks({ threadId: parentThreadId, commandId: stopCommandId });
      assert.deepEqual(yield* childStates, settled);
      // The walk stops each level itself, so the child stops it sends queue no walk of their own.
      const walks = yield* sql<{ readonly command_id: string }>`
      SELECT command_id FROM orchestration_v2_effect_outbox
      WHERE effect_type = 'delegated-tasks.stop'
    `;
      assert.deepEqual(
        walks.map((row) => row.command_id),
        [stopCommandId],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["captured", "legacy"] as const)(
  "delayed %s Stop leaves later work in an ordinary child running",
  (scope) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const parentThreadId = ThreadId.make("thread:delayed-delegated-stop");
      yield* createWatchingThread(parentThreadId, 1);
      yield* send(parentThreadId, "parent", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "original child");
      const commandId = CommandId.make("stop:delayed-delegated-stop");
      yield* orchestrator.dispatch({ type: "thread.stop", threadId: parentThreadId, commandId });
      const effectId = `effect:${commandId}:delegated-tasks.stop`;
      const captured = Option.getOrThrow(yield* outbox.get(effectId));
      assert.isTrue(
        captured.request.type === "delegated-tasks.stop" &&
          captured.request.scope?.threads.some(({ threadId }) => threadId === childThreadId),
      );

      yield* send(childThreadId, "later user work", "queue_after_active");
      const source = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      const before = yield* threadState(childThreadId);
      // A pre-scope database could still have this effect pending after its Stop committed.
      if (scope === "legacy")
        yield* sql`
          UPDATE orchestration_v2_effect_outbox
          SET payload_json = json_remove(payload_json, '$.scope')
          WHERE effect_id = ${effectId}
        `;
      yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE effect_id != ${effectId}`;
      yield* worker.drain();

      assert.equal(Option.getOrThrow(yield* outbox.get(effectId)).status, "succeeded");
      assert.deepEqual(
        yield* threadState(childThreadId),
        scope === "legacy" ? before : { ...before, runs: ["interrupted", "starting"] },
      );
      if (scope === "captured") {
        const refusal = yield* delegateFrom(source, "Late local task").pipe(Effect.flip);
        assert.equal(refusal._tag, "OrchestratorDispatchError");
        assert.isEmpty((yield* orchestrator.getThreadProjection(childThreadId)).subagents);
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a parent Stop interrupts its child's run and then starts the user's later message", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("thread-stop-child-later-message");
    const provider = yield* makeControlledProvider(instanceId);
    const layerLive = ThreadManagementService.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          layerDatabase,
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provide(layerDatabase),
          ),
          EventStore.layer.pipe(Layer.provide(layerDatabase)),
          EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
          ProviderReplayHarness.layerWithRegistry(
            { name: "thread-stop-child-later-message" },
            provider.layer,
            { databaseLayer: layerDatabase, runEffectWorker: false },
          ),
        ),
      ),
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    );

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const awaitEvent = (matches: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(matches),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped({ startImmediately: true }),
        );
      const awaitRunning = (threadId: ThreadId) =>
        awaitEvent(
          (event) =>
            event.type === "provider-turn.updated" &&
            event.payload.status === "running" &&
            event.threadId === threadId,
        );
      const parentThreadId = ThreadId.make("thread:stop-child-later-message");
      const parentRunning = yield* awaitRunning(parentThreadId);
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:stop-child-later-message"),
        threadId: parentThreadId,
        projectId: ProjectId.make("project:thread-stop"),
        title: "Stop child with a later message",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      yield* send(parentThreadId, "parent", "start_immediately");
      yield* worker.drain();
      yield* Fiber.join(parentRunning);
      const childThreadId = yield* delegate(parentThreadId, "child work");
      const childRunning = yield* awaitRunning(childThreadId);
      yield* worker.drain();
      yield* Fiber.join(childRunning);
      const source = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      assert.equal(source.status, "running");

      yield* orchestrator.dispatch({
        type: "thread.stop",
        threadId: parentThreadId,
        commandId: CommandId.make("stop:child-later-message"),
      });
      yield* send(childThreadId, "later user work", "queue_after_active");
      const laterRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[1]!;
      assert.equal(laterRun.status, "queued");
      const sourceEnded = yield* awaitEvent(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === source.id &&
          event.payload.status === "interrupted",
      );
      const laterStarted = yield* awaitEvent(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === laterRun.id &&
          event.payload.status === "starting",
      );
      const laterRunning = yield* awaitRunning(childThreadId);
      yield* worker.drain();

      const childTurns = (yield* orchestrator.getThreadProjection(childThreadId)).providerTurns;
      assert.deepEqual(
        (yield* Ref.get(provider.genericCalls))
          .map((call) => call.providerTurnId)
          .filter((turnId) => childTurns.some((turn) => turn.id === turnId)),
        [childTurns.find((turn) => turn.runAttemptId === source.activeAttemptId)!.id],
        "Stop marked the child's run without interrupting its provider turn",
      );
      yield* Fiber.join(sourceEnded);
      yield* Fiber.join(laterStarted);
      yield* worker.drain();
      yield* Fiber.join(laterRunning);

      const laterEnded = yield* awaitEvent(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === laterRun.id &&
          event.payload.status === "completed",
      );
      yield* provider.finish(laterRun.id, "completed");
      yield* Fiber.join(laterEnded);
      const child = yield* orchestrator.getThreadProjection(childThreadId);
      assert.deepEqual(
        child.runs.map((run) => run.status),
        ["interrupted", "completed"],
      );
      assert.deepEqual(
        child.turnItems.flatMap((item) =>
          item.type === "run_interrupt_request" ? [item.runId] : [],
        ),
        [source.id],
      );
    }).pipe(Effect.provide(layerLive));
  }),
);

it.effect("a completed descendant stays closed to remote follow-ups after cleanup", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const parentThreadId = ThreadId.make("thread:stop-completed-source");
    yield* createWatchingThread(parentThreadId, 1);
    yield* send(parentThreadId, "parent", "start_immediately");
    const childThreadId = yield* delegate(parentThreadId, "ordinary child");
    const child = yield* orchestrator.getThreadProjection(childThreadId);
    const source = child.runs[0]!;
    const remote = {
      type: "delegated_task.remote.request",
      parentThreadId: childThreadId,
      parentRunId: source.id,
      parentNodeId: source.rootNodeId!,
      modelSelection,
      driver: ProviderDriverKind.make("remote"),
      remoteChild: {
        environmentId: EnvironmentId.make("environment:stop-completed-source"),
        threadId: ThreadId.make("thread:remote-source"),
        label: "Linked environment",
      },
    } as const;
    yield* orchestrator.dispatch({
      ...remote,
      commandId: CommandId.make("delegate:stop-completed-source"),
      task: "Original remote task",
    });
    const original = (yield* orchestrator.getThreadProjection(childThreadId)).subagents[0]!;
    const now = yield* DateTime.now;
    for (const [threadId, task] of [
      [childThreadId, original],
      [parentThreadId, (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!],
    ] as const) {
      yield* projections.apply({
        id: EventId.make(`event:stop-completed-source:${task.id}`),
        type: "subagent.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...task,
          status: "completed",
          result: "Saved result",
          completedAt: now,
          completionDelivery: { state: "acknowledged", observedByRunId: null },
        },
      });
    }

    yield* startTurn(source);
    const commandId = CommandId.make("stop:completed-source");
    yield* orchestrator.dispatch({ type: "thread.stop", threadId: parentThreadId, commandId });
    yield* send(childThreadId, "later user work", "queue_after_active");
    yield* projections.apply({
      id: EventId.make("event:stop-completed-source:run"),
      type: "run.updated",
      threadId: childThreadId,
      runId: source.id,
      occurredAt: now,
      payload: { ...source, status: "completed", startedAt: now, completedAt: now },
    });
    const effectId = `effect:${commandId}:delegated-tasks.stop`;
    yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE effect_id != ${effectId}`;
    yield* worker.drain();
    assert.equal(Option.getOrThrow(yield* outbox.get(effectId)).status, "succeeded");

    const error = yield* Effect.flip(
      orchestrator.dispatch({
        ...remote,
        commandId: CommandId.make("delegate:after-stop-completed-source"),
        task: "Late remote follow-up",
      }),
    );
    assert.equal(error._tag, "OrchestratorDispatchError");
    const after = yield* orchestrator.getThreadProjection(childThreadId);
    assert.deepEqual(
      after.subagents.map((task) => task.id),
      [original.id],
    );
    assert.deepEqual(
      after.runs.map((run) => run.status),
      ["completed", "queued"],
    );
    assert.isUndefined(after.runs[1]?.queueHeld);

    const queuedRunId = after.runs[1]!.id;
    yield* orchestrator.dispatch({
      type: "queued-run.start",
      commandId: CommandId.make("resume:stop-completed-source"),
      threadId: childThreadId,
      runId: queuedRunId,
    });
    const resumed = yield* projections.getRun(childThreadId, queuedRunId);
    if (resumed?.rootNodeId == null) return yield* Effect.die("Missing resumed execution");
    assert.equal(resumed.status, "starting");
    yield* orchestrator.dispatch({
      ...remote,
      parentRunId: resumed.id,
      parentNodeId: resumed.rootNodeId,
      commandId: CommandId.make("delegate:after-user-resume"),
      task: "Follow-up from the user's new run",
    });
    const resumedTasks = (yield* orchestrator.getThreadProjection(childThreadId)).subagents;
    assert.equal(resumedTasks.find((task) => task.prompt.includes("new run"))?.runId, resumed.id);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a parent's Stop also stops what its child was delegating when it arrived", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const planned = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const parentThreadId = ThreadId.make("thread:stop-planned-delegation");
    yield* createWatchingThread(parentThreadId, 1);
    yield* send(parentThreadId, "parent", "start_immediately");
    const childThreadId = yield* delegate(parentThreadId, "ordinary child");
    const source = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;

    const commit = sink.commitCommand;
    using _pauseDelegation = rs
      .spyOn(sink, "commitCommand")
      .mockImplementation((input) =>
        input.commandType === "delegated_task.request"
          ? Deferred.succeed(planned, undefined).pipe(
              Effect.andThen(Deferred.await(resume)),
              Effect.andThen(commit(input)),
            )
          : commit(input),
      );
    const delegating = yield* delegateFrom(source, "planned before Stop").pipe(Effect.forkChild);
    yield* Deferred.await(planned);
    const stopping = yield* orchestrator
      .dispatch({
        type: "thread.stop",
        threadId: parentThreadId,
        commandId: CommandId.make("stop:planned-delegation"),
      })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.succeed(resume, undefined);
    yield* Fiber.join(delegating);
    yield* Fiber.join(stopping);

    const [task] = (yield* orchestrator.getThreadProjection(childThreadId)).subagents;
    assert.deepEqual((yield* threadState(task!.childThreadId!)).runs, ["interrupted"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["before", "after"] as const)(
  "a completed child with background work cannot delegate when its queue is held %s cleanup",
  (held) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const parentThreadId = ThreadId.make("thread:stop-background-source");
      yield* createWatchingThread(parentThreadId, 1);
      yield* send(parentThreadId, "parent", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "ordinary child");
      const child = yield* orchestrator.getThreadProjection(childThreadId);
      const source = child.runs[0]!;
      const providerThread = child.providerThreads.find(
        (thread) => thread.id === source.providerThreadId,
      )!;
      yield* startTurn(source);
      const commandId = CommandId.make("stop:background-source");
      yield* orchestrator.dispatch({ type: "thread.stop", threadId: parentThreadId, commandId });
      yield* send(childThreadId, "later user work", "queue_after_active");
      const laterRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[1]!;

      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:stop-background-source:run"),
        type: "run.updated",
        threadId: childThreadId,
        runId: source.id,
        occurredAt: now,
        payload: { ...source, status: "completed", startedAt: now, completedAt: now },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-background-source:turn"),
        type: "provider-turn.updated",
        threadId: childThreadId,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make(`provider-turn:${source.id}`),
          providerThreadId: providerThread.id,
          nodeId: source.rootNodeId!,
          runAttemptId: source.activeAttemptId!,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      const holdBehindBackgroundWork = Effect.gen(function* () {
        yield* projections.apply({
          id: EventId.make("event:stop-background-source:background"),
          type: "provider-thread.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            ...providerThread,
            pendingBackgroundTasks: [{ taskId: "native", kind: "subagent" }],
          },
        });
        yield* projections.apply({
          id: EventId.make("event:stop-background-source:held"),
          type: "run.updated",
          threadId: childThreadId,
          runId: laterRun.id,
          occurredAt: now,
          payload: { ...laterRun, queueHeld: true },
        });
      });
      const effectId = `effect:${commandId}:delegated-tasks.stop`;
      const cleanUp = Effect.gen(function* () {
        yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE effect_id != ${effectId}`;
        yield* worker.drain();
        const effects = yield* EffectOutbox.EffectOutboxV2;
        assert.equal(Option.getOrThrow(yield* effects.get(effectId)).status, "succeeded");
      });
      const backgroundTasks = projections
        .getThreadShell(childThreadId)
        .pipe(
          Effect.map((shell) => (shell?.pendingBackgroundTasks ?? []).map((task) => task.taskId)),
        );

      if (held === "before") yield* holdBehindBackgroundWork;
      yield* cleanUp;
      if (held === "after") yield* holdBehindBackgroundWork;

      assert.isTrue(Exit.isFailure(yield* Effect.exit(delegateFrom(source, "late local task"))));
      assert.deepEqual(yield* backgroundTasks, held === "before" ? [] : ["native"]);
      yield* sql`
        UPDATE orchestration_v2_effect_outbox
        SET status = 'pending', completed_at = NULL
        WHERE effect_id = ${effectId}
      `;
      yield* cleanUp;
      const after = yield* orchestrator.getThreadProjection(childThreadId);
      assert.isEmpty(after.subagents);
      assert.deepEqual(
        after.turnItems.flatMap((item) =>
          item.type === "run_interrupt_request" ? [item.runId] : [],
        ),
        [source.id],
      );
      assert.deepEqual((yield* threadState(childThreadId)).runs, ["completed", "queued:held"]);

      yield* orchestrator.dispatch({
        type: "queued-run.start",
        commandId: CommandId.make("resume:stop-background-source"),
        threadId: childThreadId,
        runId: laterRun.id,
      });
      const resumed = yield* projections.getRun(childThreadId, laterRun.id);
      assert.equal(resumed?.status, "starting");
      yield* delegateFrom(resumed!, "task from the user's resumed run");
      assert.lengthOf((yield* orchestrator.getThreadProjection(childThreadId)).subagents, 1);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a parent's Stop closes a child's finished run that queued work already followed", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const parentThreadId = ThreadId.make("thread:stop-finished-source");
    yield* createWatchingThread(parentThreadId, 1);
    yield* send(parentThreadId, "parent", "start_immediately");
    const childThreadId = yield* delegate(parentThreadId, "ordinary child");
    yield* send(childThreadId, "queued before Stop", "queue_after_active");
    const child = yield* orchestrator.getThreadProjection(childThreadId);
    const source = child.runs[0]!;
    const now = yield* DateTime.now;
    const updateRun = (id: string, run: OrchestrationV2Run) =>
      projections.apply({
        id: EventId.make(`event:stop-finished-source:${id}`),
        type: "run.updated",
        threadId: childThreadId,
        runId: run.id,
        occurredAt: now,
        payload: run,
      });
    yield* updateRun("finished", {
      ...source,
      status: "completed",
      startedAt: now,
      completedAt: now,
    });
    yield* updateRun("held", { ...child.runs[1]!, queueHeld: true });
    // Background work lets a finished run keep delegating.
    yield* projections.apply({
      id: EventId.make("event:stop-finished-source:background"),
      type: "provider-thread.updated",
      threadId: childThreadId,
      occurredAt: now,
      payload: {
        ...child.providerThreads.find((thread) => thread.id === source.providerThreadId)!,
        pendingBackgroundTasks: [{ taskId: "native", kind: "subagent" }],
      },
    });

    const commandId = CommandId.make("stop:finished-source");
    yield* orchestrator.dispatch({ type: "thread.stop", threadId: parentThreadId, commandId });
    yield* send(childThreadId, "sent after Stop", "queue_after_active");
    const effectId = `effect:${commandId}:delegated-tasks.stop`;
    yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE effect_id != ${effectId}`;
    yield* worker.drain();

    // With the later work held, the finished run is the child's latest again.
    const { runs } = yield* orchestrator.getThreadProjection(childThreadId);
    for (const run of runs.slice(1))
      yield* updateRun(`held-again:${run.ordinal}`, { ...run, status: "queued", queueHeld: true });
    assert.isTrue(Exit.isFailure(yield* Effect.exit(delegateFrom(source, "late local task"))));
    assert.isEmpty((yield* orchestrator.getThreadProjection(childThreadId)).subagents);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { failed: "before Stop", retried: "before cleanup", background: false },
  { failed: "after Stop", retried: "before cleanup", background: false },
  { failed: "after Stop", retried: "after cleanup", background: false },
  { failed: "after Stop", retried: "after cleanup", background: true },
] as const)(
  "a workspace retry survives its parent's Stop (failed $failed, retried $retried, background $background)",
  ({ failed, retried, background }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const parentThreadId = ThreadId.make("thread:stop-workspace-retry");
      yield* createWatchingThread(parentThreadId, 1);
      yield* send(parentThreadId, "parent", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "ordinary child");
      const first = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:stop-workspace-retry:first"),
        type: "run.updated",
        threadId: childThreadId,
        runId: first.id,
        occurredAt: now,
        payload: { ...first, status: "completed", startedAt: now, completedAt: now },
      });
      const messageId = MessageId.make("message:stop-workspace-retry");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("prepare:stop-workspace-retry"),
        threadId: childThreadId,
        messageId,
        text: "work in a worktree",
        attachments: [],
        dispatchMode: {
          type: "defer_start",
          workspaceStrategy: { type: "worktree", baseRef: "main" },
        },
        createdBy: "user",
        creationSource: "web",
      });
      const prepared = (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
        (run) => run.userMessageId === messageId,
      )!;
      const target = { threadId: childThreadId, runId: prepared.id };
      const fail = orchestrator.dispatch({
        ...target,
        type: "prepared-run.fail",
        commandId: CommandId.make("fail:stop-workspace-retry"),
        failure: {
          class: "validation_error",
          message: "no worktree",
          code: null,
          retryable: false,
        },
      });
      const retry = orchestrator.dispatch({
        ...target,
        type: "prepared-run.retry",
        commandId: CommandId.make("retry:stop-workspace-retry"),
      });
      const commandId = CommandId.make("stop:workspace-retry");
      const stop = orchestrator.dispatch({
        type: "thread.stop",
        threadId: parentThreadId,
        commandId,
      });
      const effectId = `effect:${commandId}:delegated-tasks.stop`;
      const cleanUp = Effect.gen(function* () {
        yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE effect_id != ${effectId}`;
        yield* sql`
          UPDATE orchestration_v2_effect_outbox
          SET status = 'pending', completed_at = NULL
          WHERE effect_id = ${effectId}
        `;
        yield* worker.drain();
        assert.equal(Option.getOrThrow(yield* outbox.get(effectId)).status, "succeeded");
      });

      if (background) {
        const { providerThreads } = yield* orchestrator.getThreadProjection(childThreadId);
        const providerThread = providerThreads.find(({ id }) => id === first.providerThreadId)!;
        yield* projections.apply({
          id: EventId.make("event:stop-workspace-retry:turn"),
          type: "provider-turn.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            id: ProviderTurnId.make("provider-turn:stop-workspace-retry"),
            providerThreadId: providerThread.id,
            nodeId: first.rootNodeId!,
            runAttemptId: first.activeAttemptId!,
            nativeTurnRef: null,
            ordinal: 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        });
        yield* projections.apply({
          id: EventId.make("event:stop-workspace-retry:background"),
          type: "provider-thread.updated",
          threadId: childThreadId,
          occurredAt: now,
          payload: {
            ...providerThread,
            pendingBackgroundTasks: [{ taskId: "native", kind: "subagent" }],
          },
        });
      } else yield* send(childThreadId, "queued behind it", "queue_after_active");
      if (failed === "before Stop") yield* fail;
      yield* stop;
      // Stop already ended the preparation, so its late failure report changes nothing.
      if (failed === "after Stop") yield* Effect.flip(fail);
      if (retried === "after cleanup") yield* cleanUp;
      yield* retry;
      yield* cleanUp;
      assert.equal((yield* projections.getRun(childThreadId, prepared.id))?.status, "preparing");

      yield* orchestrator.dispatch({
        ...target,
        type: "prepared-run.release",
        commandId: CommandId.make("release:stop-workspace-retry"),
      });
      const released = (yield* projections.getRun(childThreadId, prepared.id))!;
      assert.equal(released.status, "starting");
      if (background) {
        yield* projections.apply({
          id: EventId.make("event:stop-workspace-retry:completed"),
          type: "run.updated",
          threadId: childThreadId,
          runId: released.id,
          occurredAt: now,
          payload: { ...released, status: "completed", startedAt: now, completedAt: now },
        });
        yield* orchestrator.recoverDelegatedTasks;
        const [task] = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
        assert.equal(task?.status, "completed");
        return;
      }
      yield* delegateFrom(released, "task from the retried run");
      assert.lengthOf((yield* orchestrator.getThreadProjection(childThreadId)).subagents, 1);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { completed: false, stopDelegatedTasks: true },
  { completed: true, stopDelegatedTasks: true },
  { completed: false, stopDelegatedTasks: false },
])(
  "thread Stop reaches remote-only tasks (completed: $completed, walk: $stopDelegatedTasks)",
  ({ completed, stopDelegatedTasks }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const parentThreadId = ThreadId.make("thread:remote-only-stop");
      yield* createWatchingThread(parentThreadId, 1);
      yield* send(parentThreadId, "parent", "start_immediately");
      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
      yield* orchestrator.dispatch({
        type: "delegated_task.remote.request",
        commandId: CommandId.make("delegate:remote-only-stop"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Work in the linked environment",
        modelSelection,
        driver: ProviderDriverKind.make("remote"),
        remoteChild: {
          environmentId: EnvironmentId.make("environment:remote-only-stop"),
          threadId: ThreadId.make("thread:remote-child"),
          label: "Linked environment",
        },
      });
      const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
      if (completed) {
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make("complete:remote-only-stop"),
          parentThreadId,
          taskId: task.id,
          status: "completed",
          result: "Saved result",
          stoppedThere: "ran-out",
        });
        const now = yield* DateTime.now;
        yield* projections.apply({
          id: EventId.make("event:remote-only-stop:parent-completed"),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRun.id,
          occurredAt: now,
          payload: { ...parentRun, status: "completed", completedAt: now },
        });
      }
      const commandId = CommandId.make("stop:remote-only-stop");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId,
        threadId: parentThreadId,
        ...(stopDelegatedTasks ? {} : { stopDelegatedTasks: false }),
      });
      const queued = yield* sql`
        SELECT 1 FROM orchestration_v2_effect_outbox
        WHERE command_id = ${commandId} AND effect_type = 'delegated-tasks.stop'
      `;
      assert.lengthOf(queued, stopDelegatedTasks ? 1 : 0);
      if (queued.length > 0) {
        yield* threads.stopDelegatedTasks({ threadId: parentThreadId, commandId });
      }
      const after = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
      assert.equal(after.childThreadId, null);
      assert.equal(
        after.status,
        completed ? "completed" : stopDelegatedTasks ? "interrupted" : "running",
      );
      if (completed) {
        assert.equal(after.result, "Saved result");
        assert.equal(after.remoteChild?.stoppedThere, false);
        assert.equal(after.remoteChild?.stopCount, 1);
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "stopDelegatedTasks skips idle completed children while still stopping active follow-ups and grandchildren",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const parentThreadId = ThreadId.make("thread:stop-skip-idle-parent");
      yield* createWatchingThread(parentThreadId, 30);
      yield* send(parentThreadId, "parent", "start_immediately");
      const idleChildId = yield* delegate(parentThreadId, "idle completed child");
      const intermediateChildId = yield* delegate(
        parentThreadId,
        "completed child with active grandchild",
      );
      const activeGrandchildId = yield* delegate(intermediateChildId, "running grandchild");
      const followupChildId = yield* delegate(parentThreadId, "completed child with follow-up");

      const now = yield* DateTime.now;
      const completeThreadRun = (threadId: ThreadId, eventPrefix: string) =>
        Effect.gen(function* () {
          const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
          yield* projections.apply({
            id: EventId.make(`event:${eventPrefix}:run-completed`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          });
        });

      yield* completeThreadRun(idleChildId, "stop-skip-idle:leaf");
      yield* completeThreadRun(intermediateChildId, "stop-skip-idle:intermediate");
      yield* completeThreadRun(followupChildId, "stop-skip-idle:followup");

      const parentSubagents = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
      for (const task of parentSubagents) {
        yield* projections.apply({
          id: EventId.make(`event:stop-skip-idle:task:${task.id}`),
          type: "subagent.updated",
          threadId: parentThreadId,
          runId: task.runId!,
          nodeId: task.id,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            ...task,
            status: "completed",
            result: "done",
            completedAt: now,
            completionDelivery: { state: "acknowledged", observedByRunId: null },
          },
        });
      }

      // Mark the intermediate child's task for its grandchild completed too, while leaving the
      // grandchild's own run active, so recursion must still inspect descendants.
      const intermediateBefore = yield* orchestrator.getThreadProjection(intermediateChildId);
      const intermediateTask = intermediateBefore.subagents[0]!;
      const intermediateTaskItem = intermediateBefore.turnItems.find(
        (item) => item.type === "subagent" && item.subagentId === intermediateTask.id,
      )!;
      yield* projections.apply({
        id: EventId.make("event:stop-skip-idle:grandchild-task"),
        type: "subagent.updated",
        threadId: intermediateChildId,
        runId: intermediateTask.runId!,
        nodeId: intermediateTask.id,
        providerInstanceId: instanceId,
        occurredAt: now,
        payload: {
          ...intermediateTask,
          status: "completed",
          result: "done",
          completedAt: now,
          completionDelivery: { state: "acknowledged", observedByRunId: null },
        },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-skip-idle:grandchild-task-item"),
        type: "turn-item.updated",
        threadId: intermediateChildId,
        runId: intermediateTask.runId!,
        nodeId: intermediateTask.id,
        providerInstanceId: instanceId,
        occurredAt: now,
        payload: { ...intermediateTaskItem, status: "completed", completedAt: now, updatedAt: now },
      });

      // Start a new follow-up turn directly on the third child after its original task completed.
      yield* send(followupChildId, "follow-up work", "start_immediately");

      yield* threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("stop-skip-idle"),
      });

      const idleProjection = yield* orchestrator.getThreadProjection(idleChildId);
      assert.isEmpty(
        idleProjection.turnItems.filter((item) => item.type === "run_interrupt_request"),
      );
      assert.isFalse((yield* projections.getThreadShell(idleChildId))?.latestRunStopRequested);

      const intermediateProjection = yield* orchestrator.getThreadProjection(intermediateChildId);
      assert.isEmpty(
        intermediateProjection.turnItems.filter((item) => item.type === "run_interrupt_request"),
      );
      assert.deepEqual((yield* threadState(activeGrandchildId)).runs, ["interrupted"]);
      assert.deepEqual((yield* threadState(followupChildId)).runs, ["completed", "interrupted"]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["thread.stop", "run.interrupt"] as const)(
  "%s cancels buffered wakes and preserves durable queued messages",
  (type) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make(`thread:stop-buffered:${type}`);
      yield* createWatchingThread(threadId, 5);
      yield* send(threadId, "active", "start_immediately");
      yield* send(threadId, "user follow-up", "queue_after_active");
      for (const creationSource of ["provider", "server"] as const) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`notification:${type}:${creationSource}`),
          threadId,
          messageId: MessageId.make(`notification:${type}:${creationSource}`),
          text: "Background activity updated",
          attachments: [],
          createdBy: "agent",
          creationSource,
          notification: {
            source: { kind: "background_task" },
            outcome: "updated",
            summary: "Background activity updated",
          },
          dispatchMode: { type: "queue_after_active" },
        });
      }
      const before = yield* orchestrator.getThreadProjection(threadId);
      const buffered = before.runs.find((run) =>
        before.messages.some(
          (message) => message.id === run.userMessageId && message.creationSource === "provider",
        ),
      )!;
      const stop = { commandId: CommandId.make(`stop:${type}`), threadId };
      yield* orchestrator.dispatch(
        type === "run.interrupt"
          ? { ...stop, type, runId: before.runs[0]!.id, holdQueue: true }
          : { ...stop, type },
      );
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(stopped.runs.find((run) => run.id === buffered.id)?.status, "cancelled");
      assert.equal(
        stopped.attempts.find((attempt) => attempt.runId === buffered.id)?.status,
        "cancelled",
      );
      assert.equal(
        stopped.nodes.find((node) => node.id === buffered.rootNodeId)?.status,
        "cancelled",
      );
      assert.deepEqual(
        stopped.runs.filter((run) => run.status === "queued").map((run) => run.queueHeld),
        [true, true],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a message the user sends after Stop releases the held queue; an agent's does not", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:stop-release");
    const agentSend = (text: string) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`agent-send:${text}`),
        threadId,
        messageId: MessageId.make(`message:${threadId}:${text}`),
        text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
      });
    yield* createWatchingThread(threadId, 6);
    yield* send(threadId, "active", "start_immediately");
    yield* send(threadId, "queued before the stop", "queue_after_active");
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-release"),
      threadId,
    });
    assert.deepEqual((yield* threadState(threadId)).runs, ["interrupted", "queued:held"]);

    // An agent's message starts on the idle thread, but the hold is the user's.
    yield* agentSend("agent nudge");
    assert.deepEqual((yield* threadState(threadId)).runs, [
      "interrupted",
      "queued:held",
      "starting",
    ]);
    const nudge = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:stop-release:nudge-completed"),
      type: "run.updated",
      threadId,
      runId: nudge.id,
      occurredAt: now,
      payload: { ...nudge, status: "completed", completedAt: now },
    });

    // A scheduled task the user created is not the user coming back.
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("scheduled-send"),
      threadId,
      messageId: MessageId.make(`message:${threadId}:scheduled`),
      text: "Nightly check",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
      scheduledTaskId: ScheduledTaskId.make("scheduled:nightly"),
    });
    const scheduled = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    assert.deepEqual((yield* threadState(threadId)).runs, [
      "interrupted",
      "queued:held",
      "completed",
      "starting",
    ]);
    yield* projections.apply({
      id: EventId.make("event:stop-release:scheduled-completed"),
      type: "run.updated",
      threadId,
      runId: scheduled.id,
      occurredAt: now,
      payload: { ...scheduled, status: "completed", completedAt: now },
    });

    // The user is back: the held message follows their run, and a wake that
    // queues behind it is not held by the old Stop.
    yield* send(threadId, "back", "start_immediately");
    yield* agentSend("task finished");
    assert.deepEqual((yield* threadState(threadId)).runs, [
      "interrupted",
      "queued",
      "completed",
      "completed",
      "starting",
      "queued",
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "an agent's auto send queues behind a run that is still stopping instead of steering it",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const threadId = ThreadId.make("thread:stop-mcp-send");
      yield* createWatchingThread(threadId, 6);
      yield* send(threadId, "active", "start_immediately");
      const initial = yield* orchestrator.getThreadProjection(threadId);
      const run = initial.runs[0]!;
      const providerSessionId = ProviderSessionId.make("session:stop-mcp-send");
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:stop-mcp-send:session"),
        type: "provider-session.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerSessionId,
          driver: adapter.driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-mcp-send:provider-thread"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: { ...initial.providerThreads[0]!, providerSessionId },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-mcp-send:running"),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "running", startedAt: now },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-mcp-send:turn"),
        type: "provider-turn.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make("provider-turn:stop-mcp-send"),
          providerThreadId: run.providerThreadId!,
          nodeId: run.rootNodeId!,
          runAttemptId: run.activeAttemptId!,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
      yield* send(threadId, "queued before the stop", "queue_after_active");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-mcp-send"),
        threadId,
      });
      assert.deepEqual((yield* threadState(threadId)).runs, ["running", "queued:held"]);

      const result = yield* threads.sendToThread({
        projectId: ProjectId.make("project:thread-stop"),
        commandId: CommandId.make("command:stop-mcp-send"),
        threadId,
        messageId: MessageId.make("message:stop-mcp-send"),
        text: "Follow up after Stop",
        attachments: [],
        mode: "auto",
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(result.delivery, "queued");
      assert.deepEqual((yield* threadState(threadId)).runs, [
        "running",
        "queued:held",
        "queued:held",
      ]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([false, true])(
  "a completed watch records whether it ended through Stop (%s)",
  (stopped) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make(`thread:watch-completion:${stopped}`);
      yield* createWatchingThread(threadId, 7);
      yield* send(threadId, "watch", "start_immediately");
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      const completedRun = {
        ...run,
        providerThreadId: run.providerThreadId ?? ProviderThreadId.make("provider-thread:watch"),
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
      };
      yield* projections.apply({
        id: EventId.make("event:watch-completed"),
        type: "run.updated",
        threadId,
        occurredAt: now,
        payload: completedRun,
      });
      assert.isFalse((yield* projections.getThreadShell(threadId))?.latestRunStopRequested);

      yield* orchestrator.dispatch(
        stopped
          ? { type: "thread.stop", commandId: CommandId.make("stop-watch"), threadId }
          : {
              type: "thread.pull-request.watch",
              commandId: CommandId.make("finish-watch"),
              threadId,
              ...pullRequest(7),
              watching: false,
            },
      );
      const shell = yield* projections.getThreadShell(threadId);
      const snapshot = (yield* projections.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      const memoryShell = ProjectionStore.threadShellFromProjection(
        yield* orchestrator.getThreadProjection(threadId),
      );
      for (const result of [shell, snapshot, memoryShell]) {
        assert.equal(result?.status, "completed");
        assert.isEmpty(result?.pendingBackgroundTasks ?? []);
        assert.equal(result?.latestRunStopRequested, stopped);
      }

      yield* send(threadId, "next", "start_immediately");
      assert.isFalse((yield* projections.getThreadShell(threadId))?.latestRunStopRequested);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a run Stop reached cannot delegate or start a watch, even after it ends", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:stop-barrier");
    yield* createWatchingThread(threadId, 4);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const run = { ...(yield* orchestrator.getThreadProjection(threadId)).runs[0]!, startedAt: now };
    yield* projections.apply({
      id: EventId.make("event:stop-barrier:running"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "running" },
    });
    yield* send(threadId, "queued", "queue_after_active");
    const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    yield* orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make("cancel-queued"),
      threadId,
      runId: queued.id,
    });
    yield* projections.apply({
      id: EventId.make("event:stop-barrier:interrupt-request"),
      type: "turn-item.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("turn-item:stop-barrier:interrupt-request"),
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId!,
        providerThreadId: run.providerThreadId!,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1_000,
        status: "completed",
        title: "Interrupt requested",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "run_interrupt_request",
        message: "Stop",
      },
    });

    assert.isTrue(Exit.isFailure(yield* Effect.exit(delegate(threadId, "late task"))));
    assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(threadId, 5))));

    yield* projections.apply({
      id: EventId.make("event:stop-barrier:interrupted"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "interrupted", completedAt: now },
    });
    assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(threadId, 5))));
    assert.deepEqual(yield* threadState(threadId), {
      runs: ["interrupted", "cancelled"],
      watched: [4],
    });

    for (const watching of [false, true]) {
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`manual-watch:${watching}`),
        threadId,
        ...pullRequest(4),
        watching,
      });
    }
    assert.deepEqual((yield* threadState(threadId)).watched, [4]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("thread.stop keeps a restart continuation of the stopped run from starting", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:stop-restart");
    yield* createWatchingThread(threadId, 8);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* projections.apply({
      id: EventId.make("event:stop-restart:cancelled"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "cancelled", startedAt: null, completedAt: now },
    });
    const at = DateTime.formatIso(now);
    yield* sql`
      INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status,
        attempt_count, available_at, created_at, updated_at
      ) VALUES (
        ${`effect:restart-continuation:${run.id}`}, 'command:restart', ${threadId},
        'provider-runtime.continue',
        ${encodeEffectRequest({ type: "provider-runtime.continue", sourceRunId: run.id })},
        'pending', 0, ${at}, ${at}, ${at}
      )
    `;

    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-restart"),
      threadId,
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("restart-continuation"),
      threadId,
      messageId: MessageId.make("message:restart-continuation"),
      text: "Continue.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
      restartContinuationOfRunId: run.id,
    });
    assert.deepEqual(yield* threadState(threadId), { runs: ["cancelled"], watched: [] });
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { ending: "interrupted", question: "resolved" },
  { ending: "completed", question: "pending" },
] as const)(
  "a $ending delegated task leaves its async question $question",
  ({ ending, question }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parentThreadId = ThreadId.make(`thread:stop-question-parent:${ending}`);
      yield* createWatchingThread(parentThreadId, 20);
      yield* send(parentThreadId, "first", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, `question task ${ending}`);
      const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      assert.equal(
        (yield* orchestrator.getThreadProjection(childThreadId)).nodes.find(
          (node) => node.id === childRun.rootNodeId,
        )?.runId,
        childRun.id,
      );
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:stop-question:request"),
        type: "runtime-request.updated",
        threadId: childThreadId,
        runId: childRun.id,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make("request:stop-question"),
          nodeId: childRun.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
      });
      const request = Effect.map(
        orchestrator.getThreadProjection(childThreadId),
        (projection) => projection.runtimeRequests[0],
      );

      yield* orchestrator.recoverDelegatedTask(childThreadId, { sourceRunId: childRun.id });
      assert.equal((yield* request)?.status, "pending");
      if (ending === "interrupted") {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-question-child"),
          threadId: childThreadId,
        });
      } else {
        yield* projections.apply({
          id: EventId.make(`event:stop-question:${ending}`),
          type: "run.updated",
          threadId: childThreadId,
          runId: childRun.id,
          occurredAt: now,
          payload: { ...childRun, status: ending, startedAt: now, completedAt: now },
        });
      }
      yield* orchestrator.recoverDelegatedTask(childThreadId, { sourceRunId: childRun.id });
      assert.equal((yield* request)?.status, question);
      assert.equal((yield* request)?.decision, question === "resolved" ? "cancel" : undefined);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("thread.stop marks a turn it cannot interrupt so a late agent watch is refused", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:stop-lost-session");
    yield* createWatchingThread(threadId, 11);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* projections.apply({
      id: EventId.make("event:stop-lost-session:running"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "running", startedAt: now },
    });
    yield* projections.apply({
      id: EventId.make("event:stop-lost-session:turn"),
      type: "provider-turn.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: ProviderTurnId.make("provider-turn:stop-lost-session"),
        providerThreadId: run.providerThreadId!,
        nodeId: run.rootNodeId!,
        runAttemptId: run.activeAttemptId!,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });

    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-lost-session"),
      threadId,
    });
    assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(threadId, 12))));
    assert.deepEqual(yield* threadState(threadId), { runs: ["running"], watched: [] });
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["missing session", "completed", "failed", "cancelled"] as const)(
  "a native child Stop only settles a confirmed %s outcome and preserves its owner and sibling",
  (providerState) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:native-child-stop");
      yield* createWatchingThread(threadId, 20);
      yield* send(threadId, "owner", "start_immediately");
      yield* delegate(threadId, "native-child-fixture");
      const before = yield* orchestrator.getThreadProjection(threadId);
      const run = before.runs[0]!;
      const now = yield* DateTime.now;
      const subagent = {
        ...before.subagents[0]!,
        origin: "provider_native" as const,
        driver: CLAUDE_PROVIDER,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        nativeTaskRef: {
          driver: CLAUDE_PROVIDER,
          nativeId: "claude-task",
          strength: "strong" as const,
        },
        status: "running" as const,
        startedAt: now,
      };
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:agent"),
        type: "subagent.updated",
        threadId,
        runId: run.id,
        nodeId: subagent.id,
        occurredAt: now,
        payload: subagent,
      });
      const sibling = {
        ...subagent,
        id: NodeId.make("node:native-stop-sibling"),
        childThreadId: null,
      };
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:sibling"),
        type: "subagent.updated",
        threadId,
        runId: run.id,
        nodeId: sibling.id,
        occurredAt: now,
        payload: sibling,
      });
      const item = before.turnItems.find(
        (item) => item.type === "subagent" && item.subagentId === subagent.id,
      )!;
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:item"),
        type: "turn-item.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...item, status: "running", completedAt: null },
      });
      const childRoot = {
        ...before.nodes.find((node) => node.id === run.rootNodeId)!,
        id: NodeId.make("node:native-stop-child-root"),
        threadId: subagent.childThreadId!,
        runId: null,
        parentNodeId: null,
        status: "running" as const,
        countsForRun: false,
        completedAt: null,
      };
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:child-root"),
        type: "node.updated",
        threadId: childRoot.threadId,
        nodeId: childRoot.id,
        occurredAt: now,
        payload: childRoot,
      });
      const childTurnId = ProviderTurnId.make("turn:native-stop-child");
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:child-turn"),
        type: "provider-turn.updated",
        threadId: childRoot.threadId,
        nodeId: childRoot.id,
        occurredAt: now,
        payload: {
          id: childTurnId,
          providerThreadId: ProviderThreadId.make("provider-thread:native-stop-child"),
          nodeId: childRoot.id,
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
      const providerThread = before.providerThreads.find(
        (thread) => thread.id === run.providerThreadId,
      )!;
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:provider-thread"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...providerThread,
          driver: CLAUDE_PROVIDER,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          providerSessionId: ProviderSessionId.make("session:native-child-stop"),
        },
      });
      const providerTurnId = ProviderTurnId.make("turn:native-child-stop");
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:provider-turn"),
        type: "provider-turn.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId: providerThread.id,
          nodeId: run.rootNodeId!,
          runAttemptId: run.activeAttemptId!,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:owner-completed"),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "completed", startedAt: now, completedAt: now },
      });
      yield* send(threadId, "queued", "queue_after_active");
      const stateBefore = yield* threadState(threadId);
      const eventStore = yield* EventStore.EventStoreV2;
      const afterSequence = yield* eventStore.latestSequence({ threadId });
      const confirmedStatus =
        providerState === "completed" || providerState === "failed" || providerState === "cancelled"
          ? providerState
          : null;
      const confirmedOutcome =
        confirmedStatus === null
          ? undefined
          : { status: confirmedStatus, completedAt: now, result: "Actual provider outcome" };
      const commandId = CommandId.make("stop-native-child");
      yield* orchestrator.dispatch({
        type: "subagent.stop",
        commandId,
        threadId,
        runId: run.id,
        subagentId: subagent.id,
      });
      assert.deepEqual(yield* threadState(threadId), stateBefore);
      const effects = yield* sql<{ payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_effect_outbox WHERE command_id = ${commandId}
    `;
      assert.equal(effects.length, 1);
      assert.deepEqual(JSON.parse(effects[0]!.payload_json), {
        type: "provider-turn.interrupt",
        providerSessionId: "session:native-child-stop",
        providerThreadId: providerThread.id,
        providerTurnId,
        subagent: { id: subagent.id, nativeTaskId: "claude-task" },
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).subagents[0]?.status,
        "running",
      );
      const unrelated = yield* Effect.exit(
        orchestrator.dispatch({
          type: "subagent.stop",
          commandId: CommandId.make("stop-unknown-child"),
          threadId,
          runId: run.id,
          subagentId: NodeId.make("unknown-child"),
        }),
      );
      assert.isTrue(Exit.isFailure(unrelated));
      yield* TestClock.adjust("1 second");
      yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE command_id != ${commandId}`;
      if (providerState === "missing session") {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* worker.drain();
      } else {
        yield* orchestrator.dispatch({
          type: "thread.background-work.settle",
          commandId: CommandId.make("repair-native-child"),
          threadId,
          providerThreadId: providerThread.id,
          providerTurnId,
          subagent: { id: subagent.id, stoppedAt: now, outcome: confirmedOutcome! },
        });
      }
      const settled = yield* orchestrator.getThreadProjection(threadId);
      const cancelled = settled.subagents.find((task) => task.id === subagent.id)!;
      if (confirmedOutcome === undefined) {
        const events = yield* eventStore.read({ threadId, afterSequence }).pipe(Stream.runCollect);
        assert.isFalse(
          events.some(
            ({ event }) =>
              (event.type === "subagent.updated" ||
                event.type === "node.updated" ||
                event.type === "turn-item.updated") &&
              ["completed", "failed", "cancelled", "interrupted"].includes(event.payload.status),
          ),
        );
        assert.equal(cancelled.status, "running");
        assert.equal(
          (yield* orchestrator.getThreadProjection(childRoot.threadId)).nodes.find(
            (node) => node.id === childRoot.id,
          )?.status,
          "running",
        );
        assert.deepEqual(yield* threadState(threadId), stateBefore);
        return;
      }

      const repaired = yield* eventStore.read({ threadId, afterSequence }).pipe(Stream.runCollect);
      const terminal = repaired.flatMap(({ event }) =>
        (event.type === "subagent.updated" ||
          event.type === "node.updated" ||
          event.type === "turn-item.updated") &&
        event.payload.status === confirmedStatus
          ? [event]
          : [],
      );
      assert.deepEqual(terminal.map((event) => event.type).sort(), [
        "node.updated",
        "subagent.updated",
        "turn-item.updated",
      ]);
      for (const event of terminal) {
        assert.equal(event.nodeId, subagent.id);
        assert.equal(
          DateTime.toEpochMillis(event.payload.completedAt!),
          DateTime.toEpochMillis(confirmedOutcome!.completedAt),
        );
        if (event.type === "subagent.updated" || event.type === "turn-item.updated") {
          assert.isDefined(event.payload.updatedAt);
        }
      }

      assert.equal(cancelled.status, confirmedStatus);
      assert.isNotNull(cancelled.completedAt);
      assert.equal(
        DateTime.toEpochMillis(cancelled.completedAt!),
        DateTime.toEpochMillis(confirmedOutcome!.completedAt),
      );
      assert.equal(cancelled.result, confirmedOutcome!.result);
      assert.equal(
        settled.turnItems.find((candidate) => candidate.id === item.id)?.status,
        confirmedStatus,
      );
      const child = yield* orchestrator.getThreadProjection(childRoot.threadId);
      assert.equal(child.nodes.find((node) => node.id === childRoot.id)?.status, confirmedStatus);
      assert.equal(
        child.providerTurns.find((turn) => turn.id === childTurnId)?.status,
        confirmedStatus,
      );
      assert.isNotNull(child.nodes.find((node) => node.id === childRoot.id)?.completedAt);
      assert.equal(settled.subagents.find((task) => task.id === sibling.id)?.status, "running");
      assert.deepEqual(yield* threadState(threadId), stateBefore);
      yield* TestClock.adjust("1 second");
      const resumedAt = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:resume"),
        type: "subagent.updated",
        threadId,
        runId: run.id,
        nodeId: subagent.id,
        occurredAt: resumedAt,
        payload: { ...cancelled, status: "running", startedAt: resumedAt, completedAt: null },
      });
      yield* orchestrator.dispatch({
        type: "thread.background-work.settle",
        commandId: CommandId.make("old-stop-after-resume"),
        threadId,
        providerThreadId: providerThread.id,
        providerTurnId,
        subagent: { id: subagent.id, stoppedAt: now, outcome: confirmedOutcome },
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
          (task) => task.id === subagent.id,
        )?.status,
        "running",
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("Force stop succeeds when its target finishes before the interrupt", () =>
  Effect.gen(function* () {
    const preflightFinished = yield* Deferred.make<void>();
    const resumeForceStop = yield* Deferred.make<void>();
    const layerRace = layerTest.pipe(
      Layer.provide(
        Layer.succeed(AgentScope, {
          ...AgentScope.defaultValue(),
          kill: () =>
            Deferred.succeed(preflightFinished, undefined).pipe(
              Effect.andThen(Deferred.await(resumeForceStop)),
              Effect.as(false),
            ),
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const threadId = ThreadId.make("thread:force-stop-finished-target");
      yield* createWatchingThread(threadId, 1);
      yield* send(threadId, "finishes during Force stop", "start_immediately");
      const {
        runs: [run],
      } = yield* projections.getThreadRecords(threadId, ["runs"]);
      assert.isDefined(run);

      const stopping = yield* threads
        .forceStopThread({ threadId, runId: run.id })
        .pipe(Effect.forkChild);
      yield* Deferred.await(preflightFinished);
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:force-stop-finished-target:completed"),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "completed", startedAt: now, completedAt: now },
      });
      yield* Deferred.succeed(resumeForceStop, undefined);

      assert.equal((yield* Fiber.join(stopping)).outcome, "released");
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.status,
        "completed",
      );
    }).pipe(Effect.provide(layerRace));
  }),
);

it.effect("an unanswered Stop is flagged until Force stop ends the run with its own reason", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:force-stop");
    yield* createWatchingThread(threadId, 6);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const started = yield* orchestrator.getThreadProjection(threadId);
    const run = started.runs[0]!;
    const providerThreadId = run.providerThreadId!;
    const providerTurnId = ProviderTurnId.make("provider-turn:force-stop");
    const apply = (event: Omit<OrchestrationV2DomainEvent, "id" | "threadId">) =>
      projections.apply({
        ...event,
        id: EventId.make(`event:force-stop:${event.type}`),
        threadId,
      } as OrchestrationV2DomainEvent);
    const attempt = started.attempts[0]!;
    const attemptId = attempt.id;
    yield* apply({
      type: "run.updated",
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "running", startedAt: now, activeAttemptId: attemptId },
    });
    yield* apply({
      type: "run-attempt.updated",
      occurredAt: now,
      payload: { ...attempt, status: "running", startedAt: now },
    });
    yield* apply({
      type: "provider-turn.updated",
      occurredAt: now,
      payload: {
        id: providerTurnId,
        providerThreadId,
        nodeId: run.rootNodeId!,
        runAttemptId: attemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });
    yield* apply({
      type: "turn-item.updated",
      runId: run.id,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("turn-item:force-stop:interrupt-request"),
        threadId,
        runId: run.id,
        nodeId: run.rootNodeId!,
        providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1_000,
        status: "completed",
        title: "Interrupt requested",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "run_interrupt_request",
        message: "Stopped by user",
      },
    });
    const target = { threadId, providerThreadId, providerTurnId };
    const request = Effect.map(orchestrator.getThreadProjection(threadId), (projection) =>
      projection.turnItems.find((item) => item.type === "run_interrupt_request"),
    );

    yield* orchestrator.dispatch({
      ...target,
      type: "thread.interrupt.unresponsive",
      commandId: CommandId.make("force-stop:unresponsive"),
    });
    const flagged = yield* request;
    assert.isTrue(
      flagged?.type === "run_interrupt_request" && flagged.unresponsiveAt !== undefined,
    );
    assert.deepEqual((yield* threadState(threadId)).runs, ["running"]);

    yield* orchestrator.dispatch({
      ...target,
      type: "thread.background-work.settle",
      commandId: CommandId.make("force-stop:settle"),
      reason: "Force stopped by user",
    });
    const settled = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(
      settled.runs.map((candidate) => candidate.status),
      ["interrupted"],
    );
    const result = settled.turnItems.find((item) => item.type === "run_interrupt_result");
    assert.equal(
      result?.type === "run_interrupt_result" ? result.message : undefined,
      "Force stopped by user",
    );

    // A provider confirming late changes nothing once the run has ended.
    const late = yield* orchestrator.dispatch({
      ...target,
      type: "thread.interrupt.unresponsive",
      commandId: CommandId.make("force-stop:late-unresponsive"),
    });
    assert.lengthOf(late.storedEvents, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["Stop", "Force stop"] as const)(
  "%s ends a running run whose provider turn already completed",
  (action) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:stop-completed-turn");
      yield* createWatchingThread(threadId, 7);
      yield* send(threadId, "go", "start_immediately");
      const now = yield* DateTime.now;
      const started = yield* orchestrator.getThreadProjection(threadId);
      const run = started.runs[0]!;
      const attempt = started.attempts[0]!;
      const providerThreadId = run.providerThreadId!;
      const providerTurnId = ProviderTurnId.make("provider-turn:stop-completed-turn");
      const apply = (event: Omit<OrchestrationV2DomainEvent, "id" | "threadId">) =>
        projections.apply({
          ...event,
          id: EventId.make(`event:stop-completed-turn:${event.type}`),
          threadId,
        } as OrchestrationV2DomainEvent);
      yield* apply({
        type: "run.updated",
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "running", startedAt: now, activeAttemptId: attempt.id },
      });
      yield* apply({
        type: "run-attempt.updated",
        occurredAt: now,
        payload: { ...attempt, status: "completed", startedAt: now, completedAt: now },
      });
      yield* apply({
        type: "provider-turn.updated",
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId: run.rootNodeId!,
          runAttemptId: attempt.id,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      // The provider session was already released.
      yield* apply({
        type: "provider-thread.updated",
        occurredAt: now,
        payload: {
          ...started.providerThreads.find((thread) => thread.id === providerThreadId)!,
          providerSessionId: ProviderSessionId.make("session:gone"),
        },
      });
      yield* send(threadId, "follow", "queue_after_active");

      if (action === "Stop") {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-completed-turn"),
          threadId,
        });
      } else {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        yield* threads.forceStopThread({ threadId });
      }
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      assert.notEqual(stopped.runs[0]?.status, "running", "the stopped run is still running");
      assert.deepInclude(stopped.attempts[0], { status: "completed", completedAt: now });
      assert.isTrue(
        stopped.turnItems.some((item) => item.type === "run_interrupt_result"),
        "the stopped run has no interrupt result",
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { followUp: "started its turn", startedBeforeRelease: true },
  { followUp: "was promoted", startedBeforeRelease: false },
  { followUp: "switched provider instance", startedBeforeRelease: true, switchesInstance: true },
  { followUp: "has fresh context", startedBeforeRelease: true, freshContext: true },
  { followUp: "is sent over MCP after Force stop", startedBeforeRelease: false, viaMcp: true },
])(
  "Force stop keeps only the session of a follow-up that $followUp",
  ({ startedBeforeRelease, switchesInstance = false, freshContext = false, viaMcp = false }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("thread-stop-force-stop-follow-up");
      const driver = adapter.driver;
      const otherInstanceId = ProviderInstanceId.make("codex-other");
      const eventQueues = new Map<
        ProviderSessionId,
        Queue.Queue<ProviderAdapter.ProviderAdapterEvent>
      >();
      const started: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
      const interrupted: Array<ProviderAdapter.ProviderAdapterInterruptInput> = [];
      const interruptStarted = yield* Deferred.make<void>();
      let opened = 0;
      // Fresh context on a one-thread-per-session provider puts the follow-up on its own session.
      // The session itself reports shared threads so fresh-context cleanup leaves the stopped
      // run's session to Force stop, as pending background work would.
      const adapterCapabilities = freshContext
        ? {
            ...CodexProviderCapabilities,
            sessions: {
              ...CodexProviderCapabilities.sessions,
              supportsMultipleProviderThreadsPerSession: false,
            },
          }
        : CodexProviderCapabilities;
      const liveAdapter = (
        instanceId: ProviderInstanceId,
      ): ProviderAdapter.ProviderAdapter["Service"] => ({
        ...adapter,
        instanceId,
        getCapabilities: () => Effect.succeed(adapterCapabilities),
        openSession: (input) =>
          Effect.gen(function* () {
            opened += 1;
            const now = yield* DateTime.now;
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
            eventQueues.set(input.providerSessionId, events);
            return {
              instanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd,
                model: modelSelection.model,
                capabilities: CodexProviderCapabilities,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: ({ threadId }) =>
                Effect.succeed({
                  id: ProviderThreadId.make(
                    `provider-thread:${input.providerSessionId}:${threadId}`,
                  ),
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: input.providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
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
                  started.push(turn);
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver,
                    providerTurn: {
                      id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                      providerThreadId: turn.providerThread.id,
                      nodeId: turn.rootNodeId,
                      runAttemptId: turn.attemptId,
                      nativeTurnRef: {
                        driver,
                        nativeId: `native:${turn.attemptId}`,
                        strength: "strong",
                      },
                      ordinal: turn.providerTurnOrdinal,
                      status: "running",
                      startedAt: now,
                      completedAt: null,
                    },
                  });
                }),
              steerTurn: () => Effect.die("unused"),
              interruptTurn: (interrupt) =>
                Effect.sync(() => interrupted.push(interrupt)).pipe(
                  Effect.andThen(
                    viaMcp
                      ? Deferred.succeed(interruptStarted, undefined).pipe(
                          Effect.andThen(Effect.never),
                        )
                      : Effect.void,
                  ),
                ),
              respondToRuntimeRequest: () => Effect.die("unused"),
              readThreadSnapshot: () => Effect.die("unused"),
              rollbackThread: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
            };
          }),
      });
      // The settlement promotes the follow-up; optionally its turn starts before Force stop releases.
      const layerSessionsStartingFollowUpFirst = Layer.effect(
        ProviderSessionManager.ProviderSessionManagerV2,
        Effect.gen(function* () {
          const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          return ProviderSessionManager.ProviderSessionManagerV2.of({
            ...sessions,
            releaseUnlessBusy: (input) =>
              (startedBeforeRelease ? worker.drain().pipe(Effect.orDie) : Effect.void).pipe(
                Effect.andThen(sessions.releaseUnlessBusy(input)),
              ),
          });
        }),
      );
      const layerLive = ThreadManagementService.layer.pipe(
        Layer.provide(layerSessionsStartingFollowUpFirst),
        Layer.provideMerge(
          Layer.mergeAll(
            layerDatabase,
            ProjectionStore.layer.pipe(
              Layer.provide(NodeCrypto.layerDigest),
              Layer.provide(layerDatabase),
            ),
            EventStore.layer.pipe(Layer.provide(layerDatabase)),
            EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
            ProviderReplayHarness.layerWithRegistry(
              { name: "thread-stop-force-stop-follow-up" },
              ProviderAdapterRegistry.layerFromAdapters([
                liveAdapter(instanceId),
                liveAdapter(otherInstanceId),
              ]),
              { databaseLayer: layerDatabase, runEffectWorker: false },
            ),
          ),
        ),
        Layer.provideMerge(ServerSettings.layerTest()),
        Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      );
      const layerMcp = McpHttpServer.layerOrchestratorToolkit.pipe(
        Layer.provide(Layer.mock(ModelEvaluations.ModelEvaluations)({})),
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
        Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
        Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
        Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
        Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
        Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
        Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
        Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
        Layer.provide(Layer.mock(ThreadHandoff)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-thread-stop-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
        Layer.provideMerge(layerLive),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const threadId = ThreadId.make("thread:force-stop-follow-up");
        const runningTurn = orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:force-stop-follow-up"),
          threadId,
          projectId: ProjectId.make("project:thread-stop"),
          title: "Force stop follow-up",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const firstRunning = yield* runningTurn;
        yield* send(threadId, "first", "start_immediately");
        yield* worker.drain();
        yield* Fiber.join(firstRunning);
        const queueFollowUp = orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:force-stop-follow-up"),
          threadId,
          messageId: MessageId.make("message:force-stop-follow-up"),
          text: "follow-up",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          ...(switchesInstance
            ? { modelSelection: { ...modelSelection, instanceId: otherInstanceId } }
            : {}),
          ...(freshContext ? { freshContext } : {}),
          createdBy: "user",
          creationSource: "web",
        });

        const result = yield* viaMcp
          ? Effect.gen(function* () {
              const server = yield* McpServer.McpServer;
              const clientInfo = { name: "force-stop-test", version: "1" };
              const call = (name: string, args: Record<string, unknown>) =>
                server.callTool({ name, arguments: { threadId, ...args } }).pipe(
                  Effect.provideService(McpInvocationContext.McpInvocationContext, {
                    environmentId: EnvironmentId.make("environment:mcp-force-stop"),
                    requestNamespace: "client:force-stop-test",
                    thread: undefined,
                    client: { sessionId: "force-stop-test", label: "Test", access: "full-access" },
                    capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
                    issuedAt: 0,
                  }),
                  Effect.provideService(McpSchema.McpServerClient, {
                    clientId: 1,
                    protocolVersion: "2025-06-18",
                    clientCapabilities: {},
                    clientInfo,
                    initializePayload: {
                      protocolVersion: "2025-06-18",
                      capabilities: {},
                      clientInfo,
                    },
                    getClient: Effect.die("unused"),
                  }),
                );
              const runId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;
              const stop = yield* call("t3_thread_interrupt", { stop: true });
              assert.deepInclude(stop.structuredContent, { runId, status: "interrupt_requested" });
              const stopWorker = yield* worker.drain().pipe(Effect.forkScoped);
              yield* Deferred.await(interruptStarted);
              yield* TestClock.adjust(ProviderSessionManager.PROVIDER_INTERRUPT_TIMEOUT_MS);
              yield* Fiber.join(stopWorker);
              assert.lengthOf(interrupted, 1);
              assert.equal(
                (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.status,
                "running",
              );

              const result = yield* call("t3_thread_force_stop", { runId });
              assert.deepEqual(result.structuredContent, {
                outcome: "released",
                sharedWithThreadIds: [],
              });
              assert.equal(
                (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.status,
                "interrupted",
              );
              assert.isFalse(yield* sessions.isLive(started[0]!.providerThread.providerSessionId!));

              const followUp = yield* call("t3_thread_send", { message: "follow-up" });
              assert.isNotTrue(followUp.isError);
              yield* worker.drain();
              const retry = yield* call("t3_thread_force_stop", { runId });
              assert.isTrue(retry.isError);
              const error = retry.content[0];
              assert.equal(
                error?.type === "text" && JSON.parse(error.text).code,
                "thread_not_interruptible",
              );
              return result.structuredContent;
            })
          : queueFollowUp.pipe(Effect.andThen(threads.forceStopThread({ threadId })));
        yield* worker.drain();

        assert.deepEqual(
          started.map((turn) => turn.runOrdinal),
          [1, 2],
          "the follow-up did not start its turn",
        );
        assert.equal(
          opened,
          switchesInstance || freshContext || viaMcp ? 2 : 1,
          "unexpected number of provider sessions",
        );
        const [stopped, followUp] = [started[0]!, started[1]!];
        const providerSessionId = followUp.providerThread.providerSessionId!;
        if (!viaMcp) {
          assert.equal(
            yield* sessions.isLive(stopped.providerThread.providerSessionId!),
            !switchesInstance && !freshContext,
            "Force stop kept the stopped run's session for a follow-up on another session",
          );
        }
        assert.isFalse(
          interrupted.some((interrupt) =>
            String(interrupt.providerTurnId).includes(followUp.attemptId),
          ),
          "Force stop of the first run interrupted the follow-up's turn",
        );
        assert.isTrue(
          yield* sessions.isLive(providerSessionId),
          "Force stop of the first run released the session the follow-up's turn is running on",
        );
        assert.deepEqual(
          result,
          { outcome: "released", sharedWithThreadIds: [] },
          "Force stop detached the thread the follow-up runs on as if its session were shared",
        );

        // The first run's provider never confirms the stop; the follow-up's turn ends normally.
        const completed = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.status === "completed" &&
              event.payload.id === followUp.runId,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* Queue.offer(eventQueues.get(providerSessionId)!, {
          type: "turn.terminal",
          driver,
          providerThreadId: followUp.providerThread.id,
          providerTurnId: ProviderTurnId.make(`provider-turn:${followUp.attemptId}`),
          runOrdinal: followUp.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* worker.drain();
        yield* Fiber.join(completed);
        yield* TestClock.adjust("31 minutes");
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).runs[1]?.status,
          "completed",
        );
        assert.isFalse(
          yield* sessions.isLive(providerSessionId),
          "the stopped run's unconfirmed turn kept the session from going idle",
        );
      }).pipe(Effect.provide(layerMcp));
    }),
);

it.effect(
  "a child the user resumes after the parent's Stop wakes the parent when it finishes",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const parentThreadId = ThreadId.make("thread:stop-resume-parent");
      yield* createWatchingThread(parentThreadId, 3);
      yield* send(parentThreadId, "first", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "resumed child task");
      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
      const stopCommandId = CommandId.make("stop-resume-parent");
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: stopCommandId,
        threadId: parentThreadId,
        runId: parentRun.id,
        holdQueue: true,
      });
      yield* threads.stopDelegatedTasks({ threadId: parentThreadId, commandId: stopCommandId });
      yield* orchestrator.recoverDelegatedTasks;
      const interrupted = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      assert.equal(interrupted.status, "interrupted");
      const childTask = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
      assert.equal(childTask.status, "interrupted");

      // The user presses Resume on the stopped child.
      const resumeMessageId = MessageId.make("message:stop-resume-child:resume");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("resume:stop-resume-child"),
        threadId: childThreadId,
        messageId: resumeMessageId,
        text: "",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        manualContinuationOfRunId: interrupted.id,
        createdBy: "user",
        creationSource: "web",
      });
      const resumed = (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
        (run) => run.userMessageId === resumeMessageId,
      )!;
      assert.isDefined(resumed.delegatedTaskId);

      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:stop-resume-child:answer"),
        type: "message.updated",
        threadId: childThreadId,
        runId: resumed.id,
        occurredAt: now,
        payload: {
          id: MessageId.make("message:stop-resume-child:answer"),
          threadId: childThreadId,
          runId: resumed.id,
          nodeId: null,
          role: "assistant",
          text: "CHILD_DONE",
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "server",
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:stop-resume-child:completed"),
        type: "run.updated",
        threadId: childThreadId,
        runId: resumed.id,
        occurredAt: now,
        payload: { ...resumed, status: "completed", startedAt: now, completedAt: now },
      });
      yield* orchestrator.recoverDelegatedTasks;

      const followup = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.id === resumed.delegatedTaskId,
      );
      assert.equal(followup?.status, "completed");
      // The resume came after the Stop, so its result is owed to the parent like any follow-up's.
      assert.notEqual(followup?.completionDelivery?.state, "disposed");
      // Reopening the cohort for the follow-up must not drop the Stop note for the interrupted task.
      const parentProjection = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.deepEqual(
        pendingStoppedDelegatedTasks({
          providerThreadId: parentRun.providerThreadId,
          runs: parentProjection.runs,
          providerTurns: parentProjection.providerTurns,
          attempts: parentProjection.attempts,
          subagents: parentProjection.subagents,
          compactionMessageIds: new Set(),
        }).map((task) => task.id),
        [childTask.id],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("Stop reaches the provider while a steer on the same turn is still running", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("thread-stop-behind-steer");
    const driver = adapter.driver;
    const steerStarted = yield* Deferred.make<void>();
    const blockingSteerAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
      ...adapter,
      openSession: (input) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          return {
            instanceId,
            driver,
            providerSessionId: input.providerSessionId,
            providerSession: {
              id: input.providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd,
              model: modelSelection.model,
              capabilities: CodexProviderCapabilities,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            ensureThread: ({ threadId }) =>
              Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:${input.providerSessionId}:${threadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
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
              Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: {
                    driver,
                    nativeId: `native:${turn.attemptId}`,
                    strength: "strong",
                  },
                  ordinal: turn.providerTurnOrdinal,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              }).pipe(Effect.asVoid),
            // Cursor holds run.steer for minutes while the agent waits on its subagents.
            steerTurn: () =>
              Deferred.succeed(steerStarted, undefined).pipe(Effect.andThen(Effect.never)),
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.die("unused"),
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
        }),
    };
    const layerLive = ThreadManagementService.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          layerDatabase,
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provide(layerDatabase),
          ),
          EventStore.layer.pipe(Layer.provide(layerDatabase)),
          EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
          ProviderReplayHarness.layerWithRegistry(
            { name: "thread-stop-behind-steer" },
            ProviderAdapterRegistry.layerFromAdapters([blockingSteerAdapter]),
            { databaseLayer: layerDatabase, runEffectWorker: false },
          ),
        ),
      ),
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    );

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:stop-behind-steer");
      const runningTurn = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:stop-behind-steer"),
        threadId,
        projectId: ProjectId.make("project:thread-stop"),
        title: "Stop behind steer",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      yield* send(threadId, "work", "start_immediately");
      yield* worker.drain();
      yield* Fiber.join(runningTurn);
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer:stop-behind-steer"),
        threadId,
        messageId: MessageId.make("message:stop-behind-steer:steer"),
        text: "Also do this.",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: run.id },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain().pipe(Effect.forkScoped);
      yield* Deferred.await(steerStarted);

      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-behind-steer"),
        threadId,
      });
      const stopEffects = yield* outbox.listByCommandId(CommandId.make("stop-behind-steer"));
      assert.deepEqual(
        stopEffects.map((effect) => `${effect.request.type}:${effect.status}`),
        ["provider-turn.interrupt:pending"],
      );
      const next = yield* outbox.claimNext({ workerId: "stop-behind-steer-worker" });
      assert.equal(
        Option.getOrUndefined(next)?.request.type,
        "provider-turn.interrupt",
        "Stop waited behind a steer the provider had not answered",
      );
    }).pipe(Effect.provide(layerLive));
  }),
);

const stopParent = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const commandId = CommandId.make(`stop:${threadId}`);
    yield* orchestrator.dispatch({ type: "thread.stop", threadId, commandId });
    return `effect:${commandId}:delegated-tasks.stop`;
  });

/** Runs only the parent's delayed cleanup; nothing here reaches a provider. */
const cleanUpAfterStop = (effectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE effect_id != ${effectId}`;
    yield* worker.drain();
    assert.equal(Option.getOrThrow(yield* outbox.get(effectId)).status, "succeeded");
  });

const endRun = (run: OrchestrationV2Run, status: "completed" | "cancelled") =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make(`event:end-run:${run.id}`),
      type: "run.updated",
      threadId: run.threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status, startedAt: now, completedAt: now },
    });
  });

it.effect("a stopped child is not woken by a grandchild that finishes before cleanup", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentThreadId = ThreadId.make("thread:trace-1");
    yield* createWatchingThread(parentThreadId, 1);
    yield* send(parentThreadId, "parent", "start_immediately");
    const childThreadId = yield* delegate(parentThreadId, "child");
    const grandchildThreadId = yield* delegate(childThreadId, "grandchild");
    const source = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
    yield* endRun(source, "completed");

    const effectId = yield* stopParent(parentThreadId);
    const grandchild = (yield* orchestrator.getThreadProjection(grandchildThreadId)).runs[0]!;
    yield* endRun(grandchild, "completed");
    yield* orchestrator.recoverDelegatedTasks;

    const woken = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
    assert.isNull(woken.delegatedCompletion?.delivery ?? null);
    assert.equal(woken.delegatedCompletion?.disposition, "stopped");
    yield* cleanUpAfterStop(effectId);
    assert.deepEqual((yield* threadState(childThreadId)).runs, ["completed"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "busy grandchildren hold up Stop for two seconds in all, and cleanup still stops them",
  () =>
    Effect.gen(function* () {
      const threadDispatch = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const parentThreadId = ThreadId.make("thread:busy-grandchild");
      yield* createWatchingThread(parentThreadId, 1);
      yield* send(parentThreadId, "parent", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "child");
      const busy = [
        yield* delegate(childThreadId, "busy-1"),
        yield* delegate(childThreadId, "busy-2"),
        yield* delegate(childThreadId, "busy-3"),
      ];
      const idle = yield* delegate(childThreadId, "idle");
      const runsOf = (threadId: ThreadId) => Effect.map(threadState(threadId), ({ runs }) => runs);
      const holders = yield* Effect.forEach(busy, (threadId) =>
        threadDispatch
          .withLock(threadId, Effect.never)
          .pipe(Effect.forkChild({ startImmediately: true })),
      );

      const startedAt = yield* Clock.currentTimeMillis;
      const effectId = yield* Effect.raceFirst(
        stopParent(parentThreadId),
        Effect.forever(TestClock.adjust("1 second")),
      );
      assert.isAtMost((yield* Clock.currentTimeMillis) - startedAt, 3_000);
      for (const threadId of [childThreadId, idle])
        assert.deepEqual(yield* runsOf(threadId), ["interrupted"]);
      for (const threadId of busy) assert.notDeepEqual(yield* runsOf(threadId), ["interrupted"]);

      yield* Fiber.interruptAll(holders);
      yield* cleanUpAfterStop(effectId);
      for (const threadId of busy) assert.deepEqual(yield* runsOf(threadId), ["interrupted"]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a parent's Stop ends its child's feature previews", () => {
  const stopped: Array<ThreadId> = [];
  const layerHooks = Layer.succeed(EventSink.FeatureCommitHooks, {
    stopThread: (threadId) => Effect.sync(() => void stopped.push(threadId)),
  });
  return Effect.gen(function* () {
    const parentThreadId = ThreadId.make("thread:child-previews");
    yield* createWatchingThread(parentThreadId, 1);
    yield* send(parentThreadId, "parent", "start_immediately");
    const childThreadId = yield* delegate(parentThreadId, "child");
    yield* stopParent(parentThreadId);
    assert.deepEqual(stopped, [parentThreadId, childThreadId]);
  }).pipe(Effect.provide(layerTest.pipe(Layer.provide(layerHooks))));
});

it.effect("a stopped child does not continue after a restart that beats cleanup", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:trace-2");
    yield* createWatchingThread(parentThreadId, 1);
    yield* send(parentThreadId, "first", "start_immediately");
    const childThreadId = yield* delegate(parentThreadId, "child");
    yield* endRun((yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!, "completed");
    yield* send(parentThreadId, "second", "start_immediately");
    const source = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
    // The restart cancelled the child's run and still owes it a continuation.
    yield* endRun(source, "cancelled");
    const at = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status,
        attempt_count, available_at, created_at, updated_at
      ) VALUES (
        ${`effect:restart-continuation:${source.id}`}, 'command:restart', ${childThreadId},
        'provider-runtime.continue',
        ${encodeEffectRequest({ type: "provider-runtime.continue", sourceRunId: source.id })},
        'pending', 0, ${at}, ${at}, ${at}
      )
    `;
    const effectId = yield* stopParent(parentThreadId);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("trace-2:continue"),
      threadId: childThreadId,
      messageId: MessageId.make("message:trace-2:continue"),
      text: "Continue.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
      restartContinuationOfRunId: source.id,
    });
    assert.deepEqual((yield* threadState(childThreadId)).runs, ["cancelled"]);
    yield* cleanUpAfterStop(effectId);
    assert.deepEqual((yield* threadState(childThreadId)).runs, ["cancelled"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["agent", "user"] as const)(
  "work queued in a stopped child waits for the user (%s message before cleanup)",
  (sender) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parentThreadId = ThreadId.make("thread:trace-3");
      yield* createWatchingThread(parentThreadId, 1);
      yield* send(parentThreadId, "parent", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "child");
      yield* send(childThreadId, "queued before Stop", "queue_after_active");
      const source = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      yield* endRun(source, "completed");

      const effectId = yield* stopParent(parentThreadId);
      if (sender === "user") yield* send(childThreadId, "after Stop", "start_immediately");
      else
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("trace-3:agent"),
          threadId: childThreadId,
          messageId: MessageId.make("message:trace-3:agent"),
          text: "after Stop",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "mcp",
        });
      const after = ["completed", sender === "user" ? "queued" : "queued:held", "starting"];
      assert.deepEqual((yield* threadState(childThreadId)).runs, after);
      yield* cleanUpAfterStop(effectId);
      assert.deepEqual((yield* threadState(childThreadId)).runs, after);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a workspace retry after Stop can delegate before cleanup finishes", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentThreadId = ThreadId.make("thread:trace-6");
    yield* createWatchingThread(parentThreadId, 1);
    yield* send(parentThreadId, "parent", "start_immediately");
    const childThreadId = yield* delegate(parentThreadId, "child");
    yield* endRun((yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!, "completed");
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("trace-6:prepare"),
      threadId: childThreadId,
      messageId: MessageId.make("message:trace-6"),
      text: "work in a worktree",
      attachments: [],
      dispatchMode: {
        type: "defer_start",
        workspaceStrategy: { type: "worktree", baseRef: "main" },
      },
      createdBy: "user",
      creationSource: "web",
    });
    const prepared = (yield* orchestrator.getThreadProjection(childThreadId)).runs.at(-1)!;
    const target = { threadId: childThreadId, runId: prepared.id };
    const effectId = yield* stopParent(parentThreadId);
    yield* orchestrator
      .dispatch({
        ...target,
        type: "prepared-run.fail",
        commandId: CommandId.make("trace-6:fail"),
        failure: {
          class: "validation_error",
          message: "no worktree",
          code: null,
          retryable: false,
        },
      })
      .pipe(Effect.ignore);
    yield* orchestrator.dispatch({
      ...target,
      type: "prepared-run.retry",
      commandId: CommandId.make("trace-6:retry"),
    });
    yield* orchestrator.dispatch({
      ...target,
      type: "prepared-run.release",
      commandId: CommandId.make("trace-6:release"),
    });
    const released = (yield* orchestrator.getThreadProjection(childThreadId)).runs.at(-1)!;
    yield* delegateFrom(released, "task from the retried run");
    yield* cleanUpAfterStop(effectId);
    assert.deepEqual((yield* threadState(childThreadId)).runs, ["completed", "starting"]);
    const child = yield* orchestrator.getThreadProjection(childThreadId);
    assert.deepEqual((yield* threadState(child.subagents[0]!.childThreadId!)).runs, ["starting"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a child run that finished before cleanup cannot delegate late", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parentThreadId = ThreadId.make("thread:late-458");
    yield* createWatchingThread(parentThreadId, 1);
    yield* send(parentThreadId, "parent", "start_immediately");
    const childThreadId = yield* delegate(parentThreadId, "child");
    const child = yield* orchestrator.getThreadProjection(childThreadId);
    const source = child.runs[0]!;
    yield* endRun(source, "completed");
    yield* orchestrator.recoverDelegatedTasks;
    const effectId = yield* stopParent(parentThreadId);
    yield* cleanUpAfterStop(effectId);
    yield* projections.apply({
      id: EventId.make("event:late-458:background"),
      type: "provider-thread.updated",
      threadId: childThreadId,
      occurredAt: yield* DateTime.now,
      payload: {
        ...child.providerThreads.find((thread) => thread.id === source.providerThreadId)!,
        pendingBackgroundTasks: [{ taskId: "native", kind: "subagent" }],
      },
    });
    assert.isTrue(Exit.isFailure(yield* Effect.exit(delegateFrom(source, "late task"))));
    const after = yield* orchestrator.getThreadProjection(childThreadId);
    assert.isEmpty(after.turnItems.filter((item) => item.type === "run_interrupt_request"));
    assert.isFalse((yield* projections.getThreadShell(childThreadId))?.latestRunStopRequested);

    yield* send(childThreadId, "later", "start_immediately");
    const later = (yield* orchestrator.getThreadProjection(childThreadId)).runs.at(-1)!;
    yield* delegateFrom(later, "task from the user's later run");
    assert.lengthOf((yield* orchestrator.getThreadProjection(childThreadId)).subagents, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("interrupting an older run keeps a steer parked for a newer one", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:parked-steers");
    yield* createWatchingThread(threadId, 1);
    yield* send(threadId, "older", "start_immediately");
    yield* send(threadId, "newer", "queue_after_active");
    const [older, newer] = (yield* orchestrator.getThreadProjection(threadId)).runs;
    yield* startTurn(older!);
    yield* startTurn(newer!);
    const steerFor = (run: OrchestrationV2Run) => `effect:parked-steer:${run.id}`;
    yield* outbox.enqueue(
      [older!, newer!].map((run) => ({
        id: steerFor(run),
        commandId: CommandId.make(`command:parked-steer:${run.id}`),
        threadId,
        request: {
          type: "provider-turn.steer" as const,
          providerSessionId: ProviderSessionId.make("provider-session:parked-steer"),
          providerThreadId: run.providerThreadId!,
          providerTurnId: ProviderTurnId.make(`provider-turn:${run.id}`),
          messageId: MessageId.make(`message:parked-steer:${run.id}`),
        },
      })),
    );
    yield* sql`
      UPDATE orchestration_v2_effect_outbox SET available_at = '2999-01-01T00:00:00.000Z', attempt_count = 1
      WHERE effect_type = 'provider-turn.steer'
    `;
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("interrupt:older"),
      threadId,
      runId: older!.id,
    });
    assert.equal(Option.getOrThrow(yield* outbox.get(steerFor(older!))).status, "cancelled");
    assert.equal(Option.getOrThrow(yield* outbox.get(steerFor(newer!))).status, "pending");
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["steer", "auto", "restart"] as const)(
  "a message sent into a stopped child as %s is refused or answered, never lost",
  (mode) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("thread-stop-late-steer");
      const steers = yield* Ref.make(0);
      const provider = yield* makeControlledProvider(instanceId, {
        onSteer: () => Ref.update(steers, (count) => count + 1),
      });
      const layerLive = ThreadManagementService.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            layerDatabase,
            ProjectionStore.layer.pipe(
              Layer.provide(NodeCrypto.layerDigest),
              Layer.provide(layerDatabase),
            ),
            EventStore.layer.pipe(Layer.provide(layerDatabase)),
            EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
            ProviderReplayHarness.layerWithRegistry(
              { name: "thread-stop-late-steer" },
              provider.layer,
              { databaseLayer: layerDatabase, runEffectWorker: false },
            ),
          ),
        ),
        Layer.provideMerge(ServerSettings.layerTest()),
        Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const awaitEvent = (matches: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(matches),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
        const awaitRunning = (threadId: ThreadId) =>
          awaitEvent(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.payload.status === "running" &&
              event.threadId === threadId,
          );
        const parentThreadId = ThreadId.make("thread:late-steer");
        const parentRunning = yield* awaitRunning(parentThreadId);
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:late-steer"),
          threadId: parentThreadId,
          projectId: ProjectId.make("project:thread-stop"),
          title: "Late steer",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        yield* send(parentThreadId, "parent", "start_immediately");
        yield* worker.drain();
        yield* Fiber.join(parentRunning);
        const childThreadId = yield* delegate(parentThreadId, "child work");
        const childRunning = yield* awaitRunning(childThreadId);
        yield* worker.drain();
        yield* Fiber.join(childRunning);
        const source = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;

        yield* stopParent(parentThreadId);
        const messageId = MessageId.make("message:late-steer");
        const sent = yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("send:late-steer"),
            threadId: childThreadId,
            messageId,
            text: "after Stop",
            attachments: [],
            dispatchMode:
              mode === "restart"
                ? { type: "restart_active", targetRunId: source.id }
                : { type: "steer_active", targetRunId: source.id },
            ...(mode === "auto" ? { deliveryIntent: "auto" as const } : {}),
            createdBy: mode === "restart" ? "agent" : "user",
            creationSource: mode === "restart" ? "mcp" : "web",
          })
          .pipe(Effect.exit);
        const child = yield* orchestrator.getThreadProjection(childThreadId);
        assert.deepEqual(
          child.turnItems.flatMap((item) =>
            item.type === "run_interrupt_request" ? [item.runId] : [],
          ),
          [source.id],
        );
        assert.equal(child.runs[0]!.activeAttemptId, source.activeAttemptId);
        const sourceEnded = yield* awaitEvent(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === source.id &&
            event.payload.status === "interrupted",
        );
        if (mode === "steer") {
          assert.isTrue(Exit.isFailure(sent));
          assert.isUndefined(child.messages.find((message) => message.id === messageId));
          yield* worker.drain();
          yield* Fiber.join(sourceEnded);
          assert.equal(yield* Ref.get(steers), 0);
          return;
        }
        assert.isTrue(Exit.isSuccess(sent));
        const later = child.runs.find((run) => run.userMessageId === messageId)!;
        const laterStarted = yield* awaitEvent(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === later.id &&
            event.payload.status === "starting",
        );
        const laterRunning = yield* awaitRunning(childThreadId);
        yield* worker.drain();
        yield* Fiber.join(sourceEnded);
        yield* Fiber.join(laterStarted);
        yield* worker.drain();
        yield* Fiber.join(laterRunning);
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(childThreadId)).runs.map((run) => run.status),
          ["interrupted", "running"],
        );
        assert.equal(yield* Ref.get(steers), 0);
      }).pipe(Effect.provide(layerLive));
    }),
);

it.effect.each(["root", "delegated child", "finished turn", "removed message"] as const)(
  "a background wake that arrives while Stop is ending the run is dropped (%s)",
  (who) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("thread-stop-wake");
      const provider = yield* makeControlledProvider(instanceId);
      const layerLive = ThreadManagementService.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            layerDatabase,
            ProjectionStore.layer.pipe(
              Layer.provide(NodeCrypto.layerDigest),
              Layer.provide(layerDatabase),
            ),
            EventStore.layer.pipe(Layer.provide(layerDatabase)),
            EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
            ProviderReplayHarness.layerWithRegistry({ name: "thread-stop-wake" }, provider.layer, {
              databaseLayer: layerDatabase,
              runEffectWorker: false,
            }),
          ),
        ),
        Layer.provideMerge(ServerSettings.layerTest()),
        Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const awaitEvent = (matches: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(matches),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          );
        const awaitRunning = (threadId: ThreadId) =>
          awaitEvent(
            (e) =>
              e.type === "provider-turn.updated" &&
              e.payload.status === "running" &&
              e.threadId === threadId,
          );
        const parent = ThreadId.make("thread:stop-wake");
        const parentRunning = yield* awaitRunning(parent);
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:stop-wake"),
          threadId: parent,
          projectId: ProjectId.make("project:thread-stop"),
          title: "Stop wake",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        yield* send(parent, "parent", "start_immediately");
        yield* worker.drain();
        yield* Fiber.join(parentRunning);
        let target = parent;
        if (who === "delegated child") {
          target = yield* delegate(parent, "child work");
          const childRunning = yield* awaitRunning(target);
          yield* worker.drain();
          yield* Fiber.join(childRunning);
        }
        const source = (yield* orchestrator.getThreadProjection(target)).runs[0]!;
        if (who === "removed message") {
          yield* send(target, "removed", "queue_after_active");
          const removed = (yield* orchestrator.getThreadProjection(target)).runs.at(-1)!;
          yield* orchestrator.dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make("remove:stop-wake"),
            threadId: target,
            runId: removed.id,
          });
        }
        if (who === "finished turn" || who === "removed message") {
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const { providerThreads } = yield* orchestrator.getThreadProjection(target);
          yield* projections.apply({
            id: EventId.make("event:stop-wake:background"),
            type: "provider-thread.updated",
            threadId: target,
            occurredAt: yield* DateTime.now,
            payload: {
              ...providerThreads.find((thread) => thread.id === source.providerThreadId)!,
              pendingBackgroundTasks: [{ taskId: "native", kind: "command" }],
            },
          });
          yield* endRun(source, "completed");
        }
        yield* stopParent(parent);
        const retired = yield* Deferred.make<void>();
        const retire = () => Effect.asVoid(Deferred.succeed(retired, undefined));
        // The same request shape ClaudeAdapter offers for a background wake.
        yield* requests.offer({
          threadId: target,
          providerThreadId: source.providerThreadId!,
          driver: ProviderDriverKind.make("codex"),
          detail: "Background task finished.",
          clearIfCurrent: retire,
          onRunEndedWithoutStarting: retire,
          dropWake: retire,
        });
        yield* Deferred.await(retired);
        yield* Effect.raceFirst(worker.drain(), Effect.forever(TestClock.adjust("1 second")));
        assert.lengthOf(
          (yield* orchestrator.getThreadProjection(target)).runs,
          who === "removed message" ? 2 : 1,
        );
      }).pipe(Effect.provide(layerLive));
    }),
);

it.effect.each([
  { name: "Stop", interrupts: [true], held: true },
  {
    name: "Stop and then a plain interrupt",
    interrupts: [true, false],
    held: true,
  },
  { name: "a plain interrupt", interrupts: [false], held: false },
])("background news that arrives during $name", ({ interrupts, held }) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:stop-news");
    yield* createWatchingThread(threadId, 1);
    yield* send(threadId, "active", "start_immediately");
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* startTurn(run);
    for (const [index, holdQueue] of interrupts.entries())
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make(`interrupt:stop-news:${index}`),
        threadId,
        runId: run.id,
        holdQueue,
      });
    const deliver = (creationSource: "provider" | "server") =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`news:${creationSource}`),
        threadId,
        messageId: MessageId.make(`news:${creationSource}`),
        text: "Background task finished.",
        attachments: [],
        createdBy: "agent",
        creationSource,
        notification: {
          source: { kind: "background_task" },
          outcome: "completed",
          summary: "Background task finished",
        },
        dispatchMode: { type: "queue_after_active" },
      });
    assert.equal(Exit.isFailure(yield* Effect.exit(deliver("provider"))), held);
    yield* deliver("server");
    assert.deepEqual(
      (yield* threadState(threadId)).runs.slice(1),
      held ? ["queued:held"] : ["queued", "queued"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("cancelling a task removes its queued follow-ups but not one a person edited", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentThreadId = ThreadId.make("thread:edited-follow-up");
    yield* createWatchingThread(parentThreadId, 1);
    yield* send(parentThreadId, "parent", "start_immediately");
    const childThreadId = yield* delegate(parentThreadId, "child");
    yield* endRun((yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!, "completed");
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:edited-follow-up:original"),
      type: "subagent.updated",
      threadId: parentThreadId,
      occurredAt: now,
      payload: {
        ...(yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!,
        status: "completed",
        result: "Original result",
        completedAt: now,
      },
    });
    yield* send(childThreadId, "a person's turn", "start_immediately");
    const followUp = (text: string) =>
      orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`follow-up:${text}`),
          threadId: childThreadId,
          messageId: MessageId.make(`message:follow-up:${text}`),
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: parentThreadId,
        })
        .pipe(
          Effect.andThen(orchestrator.getThreadProjection(childThreadId)),
          Effect.map(({ runs }) => runs.at(-1)!),
        );
    const personEdits = (run: OrchestrationV2Run) =>
      orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make(`edit:${run.id}`),
        threadId: childThreadId,
        runId: run.id,
        text: "Check only the disk",
        createdBy: "user",
        creationSource: "web",
      });
    const edited = yield* followUp("disk");
    const newest = yield* followUp("network");
    const taskId = edited.delegatedTaskId;
    assert.isDefined(taskId);
    assert.isDefined(newest.delegatedTaskId);
    yield* personEdits(edited);

    yield* orchestrator.cancelDelegatedTask({
      parentThreadId,
      taskId,
      childRunId: edited.id,
      command: {
        type: "thread.stop",
        commandId: CommandId.make("cancel:follow-up"),
        threadId: childThreadId,
        stopDelegatedTasks: false,
      },
      stopDescendants: () => Effect.void,
    });

    // The commit already took it, so a late edit cannot leave the task open.
    assert.isTrue(Exit.isFailure(yield* Effect.exit(personEdits(newest))));
    const { runs } = yield* orchestrator.getThreadProjection(childThreadId);
    assert.equal(runs.find(({ id }) => id === newest.id)?.status, "cancelled");
    const kept = runs.find(({ id }) => id === edited.id);
    assert.equal(kept?.status, "queued");
    assert.isUndefined(kept?.delegatedTaskId);
    const { subagents } = yield* orchestrator.getThreadProjection(parentThreadId);
    const statusOf = (id: string | undefined) => subagents.find((task) => task.id === id)?.status;
    assert.equal(statusOf(taskId), "cancelled");
    assert.equal(statusOf(newest.delegatedTaskId), "cancelled");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("cancelling a task leaves another task's message a person owns with that task", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentThreadId = ThreadId.make("thread:other-task-follow-up");
    yield* createWatchingThread(parentThreadId, 1);
    yield* send(parentThreadId, "parent", "start_immediately");
    const childThreadId = yield* delegate(parentThreadId, "child");
    yield* endRun((yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!, "completed");
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:other-task-follow-up:original"),
      type: "subagent.updated",
      threadId: parentThreadId,
      occurredAt: now,
      payload: {
        ...(yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!,
        status: "completed",
        result: "Original result",
        completedAt: now,
      },
    });
    yield* send(childThreadId, "a person's turn", "start_immediately");
    const followUp = (text: string) =>
      orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`follow-up:${text}`),
          threadId: childThreadId,
          messageId: MessageId.make(`message:follow-up:${text}`),
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: parentThreadId,
        })
        .pipe(
          Effect.andThen(orchestrator.getThreadProjection(childThreadId)),
          Effect.map(({ runs }) => runs.at(-1)!),
        );
    const cancelled = yield* followUp("disk");
    const other = yield* followUp("network");
    assert.isDefined(cancelled.delegatedTaskId);
    assert.isDefined(other.delegatedTaskId);
    assert.notEqual(other.delegatedTaskId, cancelled.delegatedTaskId);
    // A person edits the other task's follow-up, then the parent agent edits it with t3_queue.
    yield* orchestrator.dispatch({
      type: "queued-run.edit",
      commandId: CommandId.make("edit:person"),
      threadId: childThreadId,
      runId: other.id,
      text: "Check only the network",
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "queued-run.edit",
      commandId: CommandId.make("edit:agent"),
      threadId: childThreadId,
      runId: other.id,
      text: "Check only the network, briefly",
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: parentThreadId,
    });

    yield* orchestrator.cancelDelegatedTask({
      parentThreadId,
      taskId: cancelled.delegatedTaskId!,
      childRunId: cancelled.id,
      command: {
        type: "thread.stop",
        commandId: CommandId.make("cancel:disk"),
        threadId: childThreadId,
        stopDelegatedTasks: false,
      },
      stopDescendants: () => Effect.void,
    });

    const { runs } = yield* orchestrator.getThreadProjection(childThreadId);
    const kept = runs.find(({ id }) => id === other.id);
    assert.equal(kept?.status, "queued");
    const { subagents } = yield* orchestrator.getThreadProjection(parentThreadId);
    const otherTask = subagents.find(({ id }) => id === other.delegatedTaskId);
    // The other task was not cancelled, so its follow-up must still report to it.
    assert.equal(kept?.delegatedTaskId, other.delegatedTaskId, `other task: ${otherTask?.status}`);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("cancelling a running task does not end it as never started", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentThreadId = ThreadId.make("thread:running-task-cancel");
    yield* createWatchingThread(parentThreadId, 1);
    yield* send(parentThreadId, "parent", "start_immediately");
    const childThreadId = yield* delegate(parentThreadId, "child");
    const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
    yield* startTurn(childRun);
    const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
    yield* send(childThreadId, "a person's message", "queue_after_active");
    const persons = (yield* orchestrator.getThreadProjection(childThreadId)).runs.at(-1)!;
    assert.equal(persons.status, "queued");
    assert.isUndefined(persons.delegatedTaskId);
    yield* orchestrator.dispatch({
      type: "queued-run.edit",
      commandId: CommandId.make("edit:agent:persons"),
      threadId: childThreadId,
      runId: persons.id,
      text: "A person's message, reworded by the parent agent",
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId: parentThreadId,
    });

    yield* orchestrator.cancelDelegatedTask({
      parentThreadId,
      taskId: task.id,
      childRunId: childRun.id,
      command: {
        type: "thread.stop",
        commandId: CommandId.make("cancel:running-task"),
        threadId: childThreadId,
        stopDelegatedTasks: false,
      },
      stopDescendants: () => Effect.void,
    });

    const cancelled = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
      ({ id }) => id === task.id,
    );
    // The task was running; the person's own queued message was never part of it.
    assert.notEqual(cancelled?.cancelledRunId, persons.id);
    assert.notMatch(cancelled?.result ?? "", /before it started/);
  }).pipe(Effect.provide(layerTest)),
);
