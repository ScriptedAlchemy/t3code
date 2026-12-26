#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  TurnItemId,
  ThreadId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ThreadPolicySelection } from "@t3tools/contracts/threadPolicy";
import { FeatureDomainPlan } from "@t3tools/plugin-api/feature-domain";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { FeatureThreadContinuationInput } from "@t3tools/plugin-api/feature-thread-policy";
import {
  threadContinuationDeclaration,
  threadContinuationDomain,
  threadContinuationIdentity,
  threadContinuationRelease,
} from "@t3tools/plugin-thread-context/thread-continuation-metadata";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Path from "effect/Path";
import * as Command from "effect/cli/Command";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { acquireThreadContextArtifacts } from "../../../examples/plugin-thread-context/scripts/artifacts.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import { planProjectCommand } from "../src/orchestration-v2/ProjectCommands.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ThreadPolicyContinuationWorker from "../src/orchestration-v2/ThreadPolicyContinuationWorker.ts";
import * as DomainCommit from "../src/plugins/DomainCommit.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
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
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";

const environmentId = EnvironmentId.make("thread-continuation-proof-environment");
const projectId = ProjectId.make("thread-continuation-proof-project");
const threadId = ThreadId.make("thread-continuation-proof-thread");
const stoppedThreadId = ThreadId.make("thread-continuation-proof-stopped");
const providerInstanceId = ProviderInstanceId.make("thread-continuation-proof-provider");
const modelSelection = { instanceId: providerInstanceId, model: "fixture" };
const selection: ThreadPolicySelection = {
  kind: {
    pluginId: threadContinuationIdentity.pluginId,
    localId: threadContinuationDeclaration.localId,
    contractVersion: threadContinuationDeclaration.contractVersion,
  },
  configVersion: threadContinuationDeclaration.configVersion,
  config: { followups: 1 },
};
const domainIdentity = {
  pluginId: threadContinuationIdentity.pluginId,
  domainId: threadContinuationDomain.localId,
  scope: { environmentId, projectId, threadId },
};

function runtimeLayer(
  filename: string,
  release: FeaturePluginRelease,
  loader: FeatureRuntime.FeatureRemoteLoader,
) {
  const database = SqlitePersistence.layerFromPath(filename).pipe(
    Layer.provide(NodeServices.layer),
  );
  const stores = Layer.mergeAll(
    CommandReceiptStore.layer,
    DomainStore.layer,
    FeatureStateStore.layer,
    ProjectStore.layer,
    ProjectionStore.layer,
  ).pipe(Layer.provideMerge(Layer.merge(database, NodeCrypto.layer)));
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
    Layer.provide(base),
    Layer.provide(SecureRandom.layerWebCrypto),
  );
  const hooks = Layer.effect(
    EventSink.FeatureCommitHooks,
    Effect.map(ThreadPolicyContinuationStore.ThreadPolicyContinuationStore, (store) =>
      EventSink.FeatureCommitHooks.of({ continuations: store }),
    ),
  ).pipe(Layer.provideMerge(continuations));
  const policies = Layer.mergeAll(
    ThreadPolicyRouting.layer,
    ThreadPolicyContinuation.layer,
    hooks,
  ).pipe(Layer.provideMerge(base));
  const adapters = ProviderAdapterRegistry.layerSingle({
    instanceId: providerInstanceId,
    driver: ProviderDriverKind.make("codex"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("Unexpected provider session"),
  });
  const host = ProviderReplayHarness.layerWithRegistry(
    { name: "emitted-thread-continuation" },
    adapters,
    { databaseLayer: database, runEffectWorker: false },
  ).pipe(Layer.provideMerge(policies));
  return Layer.fresh(
    FeatureRuntime.layerFromSelection(
      { format: 1, plugins: [{ enabled: true, release }] },
      loader,
    ).pipe(
      Layer.provideMerge(DomainCommit.layer.pipe(Layer.provideMerge(host))),
      Layer.provide(SecureRandom.layerWebCrypto),
    ),
  );
}

const seedProject = Effect.gen(function* () {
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

const seedThread = Effect.fn("ThreadContinuationProof.seedThread")(function* (id: ThreadId) {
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
    policySelection: selection,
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
  NodeAssert.ok(run);
  return run.id;
});

const settleRun = Effect.fn("ThreadContinuationProof.settleRun")(function* (
  id: ThreadId,
  runId: RunId,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const run = (yield* orchestrator.getThreadProjection(id)).runs.find((item) => item.id === runId);
  NodeAssert.ok(run);
  const now = yield* DateTime.now;
  const answer = "x".repeat(65_535) + "🌎";
  yield* sink.write({
    events: [
      {
        id: EventId.make(runId + ":answer"),
        type: "turn-item.updated",
        threadId: id,
        runId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(runId + ":answer"),
          type: "assistant_message",
          threadId: id,
          runId,
          ordinal: 100,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          status: "completed",
          title: null,
          messageId: MessageId.make(runId + ":answer"),
          text: answer,
          streaming: false,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      },
      {
        id: EventId.make(runId + ":completed"),
        type: "run.updated",
        threadId: id,
        runId,
        occurredAt: now,
        payload: { ...run, status: "completed", startedAt: now, completedAt: now },
      },
    ],
  });
});

const load: FeatureRuntime.FeatureRemoteLoader = async (release) => {
  const remote = (await loadNodePluginArtifact(
    { pluginId: release.pluginId, releaseId: release.releaseId, artifact: release.artifacts.node },
    featureNodeShares,
  )) as typeof import("../../../examples/plugin-thread-context/src/threadContinuationServer.ts");
  NodeAssert.equal(
    remote.runtimeIdentity.FeatureThreadContinuationInput,
    FeatureThreadContinuationInput,
  );
  NodeAssert.equal(remote.runtimeIdentity.FeatureDomainPlan, FeatureDomainPlan);
  NodeAssert.equal(remote.runtimeIdentity.effectGen, Effect.gen);
  return remote;
};

const checkThreadContinuationRuntime = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-continuation-" });
  const filename = path.join(directory, "state.sqlite");
  const artifact = yield* acquireThreadContextArtifacts(0, "thread-continuation-node");
  const release = threadContinuationRelease(artifact.entry);
  const host = () => runtimeLayer(filename, release, load);

  const source = yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const ledger = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
    NodeAssert.equal(runtime.catalog[0]?.available, true);
    yield* seedProject;
    const runId = yield* seedThread(threadId);
    yield* settleRun(threadId, runId);
    const stoppedRunId = yield* seedThread(stoppedThreadId);
    yield* settleRun(stoppedThreadId, stoppedRunId);
    const record = yield* ledger.findByRun(threadId, runId);
    NodeAssert.ok(record);
    NodeAssert.equal(record.status, "pending");
    NodeAssert.equal(record.observation.lineage.depth, 0);
    NodeAssert.equal(record.observation.resultTruncated, true);
    NodeAssert.equal(record.observation.resultText, "x".repeat(65_535));
    return {
      runId,
      stoppedRunId,
      commandId: record.commandId,
      observationId: record.observation.observationId,
    };
  }).pipe(Effect.provide(host()), Effect.scoped);

  yield* Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const ledger = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
    NodeAssert.equal((yield* FeatureRuntime.FeatureRuntime).catalog[0]?.available, false);
    NodeAssert.equal(yield* ThreadPolicyContinuationWorker.processOnce(), 2);
    const parked = yield* ledger.get(source.observationId);
    NodeAssert.equal(parked?.status, "pending");
    NodeAssert.equal(parked.attemptCount, 0);
    NodeAssert.equal(parked.lastReason, "unavailable");
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-while-parked"),
      threadId: stoppedThreadId,
    });
    NodeAssert.equal(
      (yield* ledger.findByRun(stoppedThreadId, source.stoppedRunId))?.status,
      "cancelled",
    );
  }).pipe(
    Effect.provide(
      runtimeLayer(filename, release, async () => {
        throw new Error("Plugin deliberately unavailable");
      }),
    ),
    Effect.scoped,
  );

  const followup = yield* Effect.gen(function* () {
    const ledger = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
    const domains = yield* DomainStore.DomainStore;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    NodeAssert.equal(yield* ThreadPolicyContinuationWorker.processOnce(), 1);
    const accepted = yield* ledger.get(source.observationId);
    NodeAssert.equal(accepted?.status, "processed");
    NodeAssert.equal(accepted.receipt?.outcome, "continue");
    const runId = accepted.receipt.followupRunId;
    NodeAssert.ok(runId);
    const receipt = Option.getOrThrow(yield* receipts.getByCommandId(source.commandId));
    NodeAssert.equal(receipt.status, "accepted");
    NodeAssert.equal(receipt.commandType, "thread.policy.continue");
    NodeAssert.deepStrictEqual((yield* domains.inspect(domainIdentity))?.state, {
      routed: 1,
      continued: 1,
      completed: 0,
    });
    return runId;
  }).pipe(Effect.provide(host()), Effect.scoped);

  yield* Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const ledger = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
    const domains = yield* DomainStore.DomainStore;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    NodeAssert.equal(yield* ThreadPolicyContinuationWorker.processOnce(), 0);
    const effects = yield* outbox.listByCommandId(source.commandId);
    NodeAssert.deepStrictEqual(
      effects.map(({ request, status, threadId }) => ({ request, status, threadId })),
      [{ request: { type: "provider-turn.start", runId: followup }, status: "pending", threadId }],
    );
    yield* settleRun(threadId, followup);
    const next = yield* ledger.findByRun(threadId, followup);
    NodeAssert.equal(next?.observation.lineage.originRunId, source.runId);
    NodeAssert.equal(next.observation.lineage.depth, 1);
    NodeAssert.equal(yield* ThreadPolicyContinuationWorker.processOnce(), 1);
    NodeAssert.equal((yield* ledger.findByRun(threadId, followup))?.receipt?.outcome, "complete");
    NodeAssert.deepStrictEqual(yield* outbox.listByCommandId(next.commandId), []);
    NodeAssert.equal(yield* ThreadPolicyContinuationWorker.processOnce(), 0);
    const projection = yield* orchestrator.getThreadProjection(threadId);
    NodeAssert.equal(projection.runs.length, 2);
    NodeAssert.equal(projection.messages.length, 2);
    NodeAssert.equal(projection.thread.runtimeMode, "approval-required");
    NodeAssert.deepStrictEqual((yield* domains.inspect(domainIdentity))?.state, {
      routed: 1,
      continued: 1,
      completed: 1,
    });
    NodeAssert.equal(
      (yield* ledger.findByRun(stoppedThreadId, source.stoppedRunId))?.status,
      "cancelled",
    );
    NodeAssert.equal((yield* orchestrator.getThreadProjection(stoppedThreadId)).runs.length, 1);
  }).pipe(Effect.provide(host()), Effect.scoped);

  yield* Console.log(
    "Emitted thread continuation passed SQLite reopen, parking, Stop, one planned follow-up and completion. Provider workers were disabled.",
  );
});

const command = Command.make(
  "check-thread-continuation-runtime",
  {},
  () => checkThreadContinuationRuntime,
);
if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
