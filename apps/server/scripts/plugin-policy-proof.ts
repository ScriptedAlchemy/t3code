import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CheckpointId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  TurnItemId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type RunId,
  type ThreadId,
  type ThreadPolicyBinding,
} from "@t3tools/contracts";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import {
  threadContinuationDeclaration,
  threadContinuationIdentity,
} from "@t3tools/plugin-thread-context/thread-continuation-metadata";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import { CodexProviderCapabilitiesV2 } from "../src/orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import { planProjectCommand } from "../src/orchestration-v2/ProjectCommands.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../src/orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as DomainRegistry from "../src/plugins/DomainRegistry.ts";
import * as DomainStore from "../src/plugins/DomainStore.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";
import * as TaskRegistry from "../src/plugins/TaskRegistry.ts";
import * as ThreadPolicyContinuation from "../src/plugins/ThreadPolicyContinuation.ts";
import * as ThreadPolicyContinuationStore from "../src/plugins/ThreadPolicyContinuationStore.ts";
import * as ThreadPolicyRegistry from "../src/plugins/ThreadPolicyRegistry.ts";
import * as ThreadPolicyRouting from "../src/plugins/ThreadPolicyRouting.ts";

export class PluginPolicyProofError extends Schema.TaggedError<
  PluginPolicyProofError,
  { readonly brand: unique symbol }
>()("PluginPolicyProofError", { stage: Schema.String, cause: Schema.Defect() }) {}

export const assert = (stage: string, check: () => void) =>
  Effect.try({ try: check, catch: (cause) => new PluginPolicyProofError({ stage, cause }) });

export const environmentId = EnvironmentId.make("thread-continuation-proof-environment");
export const projectId = ProjectId.make("thread-continuation-proof-project");
export const approvalScopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope] as const;
const providerInstanceId = ProviderInstanceId.make("thread-continuation-proof-provider");
export const modelSelection = { instanceId: providerInstanceId, model: "fixture" };
const binding: ThreadPolicyBinding = {
  kind: {
    pluginId: threadContinuationIdentity.pluginId,
    localId: threadContinuationDeclaration.localId,
    contractVersion: threadContinuationDeclaration.contractVersion,
  },
  configVersion: 1,
  config: { followups: 1 },
  revision: 1,
};
const providerLayer = ProviderAdapterRegistry.layerFromAdaptersEffect(
  Effect.map(ProviderAdapter.ProviderAdapterV2, (adapter) => [adapter]),
).pipe(
  Layer.provide(
    Layer.mock(ProviderAdapter.ProviderAdapterV2)({
      instanceId: providerInstanceId,
      driver: ProviderDriverKind.make("codex"),
      getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    }),
  ),
);

export function runtimeLayer(
  filename: string,
  releases: ReadonlyArray<FeaturePluginRelease>,
  loader: FeatureRuntime.FeatureRemoteLoader,
  adapters = providerLayer,
  wrapContinuation?: (
    service: ThreadPolicyContinuation.ThreadPolicyContinuation["Service"],
  ) => ThreadPolicyContinuation.ThreadPolicyContinuation["Service"],
) {
  const database = SqlitePersistence.layerFromPath(filename).pipe(
    Layer.provide(NodeServices.layer),
  );
  const stores = Layer.mergeAll(
    DomainStore.layer,
    FeatureStateStore.layer,
    ProjectStore.layer,
    ProjectionStore.layer,
  ).pipe(Layer.provide(Layer.merge(database, NodeCrypto.layer)));
  const base = Layer.mergeAll(
    stores,
    DomainRegistry.layer,
    TaskRegistry.layer,
    ThreadPolicyRegistry.layer,
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  );
  const continuations = ThreadPolicyContinuationStore.layer.pipe(
    Layer.provide(Layer.merge(base, database)),
    Layer.provide(SecureRandom.layerWebCrypto),
  );
  const infrastructure = Layer.merge(base, continuations);
  const feature = FeatureRuntime.layerFromSelectionWithDomains(
    { format: 1, plugins: releases.map((release) => ({ enabled: true, release })) },
    loader,
  ).pipe(Layer.provideMerge(infrastructure), Layer.provide(SecureRandom.layerWebCrypto));
  const routing = ThreadPolicyRouting.layer.pipe(Layer.provide(infrastructure));
  const baseContinuation = ThreadPolicyContinuation.layer.pipe(Layer.provide(infrastructure));
  const continuation =
    wrapContinuation === undefined
      ? baseContinuation
      : Layer.effect(
          ThreadPolicyContinuation.ThreadPolicyContinuation,
          Effect.map(ThreadPolicyContinuation.ThreadPolicyContinuation, wrapContinuation),
        ).pipe(Layer.provide(baseContinuation));
  return ProviderReplayHarness.layerWithRegistry(
    { name: "emitted-thread-continuation" },
    adapters,
    { databaseLayer: database, runEffectWorker: false, runContinuationWorker: false },
  ).pipe(Layer.provideMerge(Layer.mergeAll(feature, routing, continuation)));
}

export const seedProject = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const commandId = CommandId.make("thread-continuation-proof:create-project");
  yield* sink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.create",
    acceptedAt: now,
    event: Result.getOrThrow(
      planProjectCommand({
        command: {
          type: "project.create",
          commandId,
          projectId,
          title: "Thread continuation proof",
          workspaceRoot: "/fixture",
        },
        state: { project: undefined, workspaceOwner: undefined },
        eventId: EventId.make("thread-continuation-proof:project-created"),
        now,
      }),
    ),
  });
});

export const seedThread = Effect.fn("ThreadContinuationProof.seedThread")(function* (
  id: ThreadId,
  requireApproval = false,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`${id}:create`),
    threadId: id,
    projectId,
    createdBy: "user",
    creationSource: "web",
    title: "Federated continuation",
    modelSelection,
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    policySelection: requireApproval
      ? { ...binding, config: { followups: 1, requireApproval: true } }
      : binding,
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`${id}:send`),
    threadId: id,
    messageId: MessageId.make(`${id}:message`),
    createdBy: "user",
    creationSource: "web",
    text: "Complete this controlled fixture step.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  } satisfies OrchestrationV2Command);
  const projection = yield* orchestrator.getThreadProjection(id);
  const run = projection.runs[0];
  if (run === undefined)
    return yield* new PluginPolicyProofError({ stage: "seed-run", cause: "Missing run." });
  return run.id;
});

export const settleRun = Effect.fn("ThreadContinuationProof.settleRun")(function* (
  id: ThreadId,
  runId: RunId,
  resultText = "The controlled fixture step is complete.",
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const projection = yield* orchestrator.getThreadProjection(id);
  const run = projection.runs.find((entry) => entry.id === runId);
  if (run === undefined)
    return yield* new PluginPolicyProofError({ stage: "settle-run", cause: "Missing run." });
  const now = yield* DateTime.now;
  const events: Array<OrchestrationV2DomainEvent> = [
    ...projection.attempts
      .filter((attempt) => attempt.runId === runId)
      .map((attempt) => ({
        id: EventId.make(`${attempt.id}:proof-completed`),
        type: "run-attempt.updated" as const,
        threadId: id,
        runId,
        occurredAt: now,
        payload: { ...attempt, status: "completed" as const, startedAt: now, completedAt: now },
      })),
    ...projection.nodes
      .filter((node) => node.runId === runId)
      .map((node) => ({
        id: EventId.make(`${node.id}:proof-completed`),
        type: "node.updated" as const,
        threadId: id,
        runId,
        occurredAt: now,
        payload: { ...node, status: "completed" as const, startedAt: now, completedAt: now },
      })),
    ...projection.turnItems
      .filter((item) => item.runId === runId && item.type === "user_message")
      .map((item) => ({
        id: EventId.make(`${item.id}:proof-completed`),
        type: "turn-item.updated" as const,
        threadId: id,
        runId,
        occurredAt: now,
        payload: { ...item, status: "completed" as const, completedAt: now, updatedAt: now },
      })),
    {
      id: EventId.make(`${runId}:proof-answer`),
      type: "turn-item.updated",
      threadId: id,
      runId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make(`${runId}:proof-answer`),
        threadId: id,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: run.ordinal,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "assistant_message",
        messageId: MessageId.make(`${runId}:proof-answer`),
        phase: "final_answer",
        text: resultText,
        streaming: false,
      },
    },
    {
      id: EventId.make(`${runId}:proof-terminal`),
      type: "run.updated",
      threadId: id,
      runId,
      occurredAt: now,
      payload: {
        ...run,
        status: "completed",
        startedAt: now,
        completedAt: now,
        checkpointId: CheckpointId.make(`${runId}:proof-checkpoint`),
      },
    },
  ];
  yield* sink.write({ events });
});
