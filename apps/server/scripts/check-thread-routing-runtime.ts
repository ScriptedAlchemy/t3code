#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2Command,
  type ThreadPolicyBinding,
} from "@t3tools/contracts";
import { FeatureDomainPlan } from "@t3tools/plugin-api/feature-domain";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import {
  FeatureThreadRelatedWorkSnapshot,
  FeatureThreadRoutingInput,
} from "@t3tools/plugin-api/feature-thread-policy";
import {
  threadRoutingDeclaration,
  threadRoutingDomain,
  threadRoutingIdentity,
  threadRoutingRelease,
} from "@t3tools/plugin-thread-context/thread-routing-metadata";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { acquireThreadRoutingArtifacts } from "../../../packages/plugin-thread-context/scripts/artifacts.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import { CodexProviderCapabilitiesV2 } from "../src/orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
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
import * as ThreadPolicyRegistry from "../src/plugins/ThreadPolicyRegistry.ts";
import * as ThreadPolicyRouting from "../src/plugins/ThreadPolicyRouting.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";

class ThreadRoutingProofError extends Schema.TaggedError<
  ThreadRoutingProofError,
  { readonly brand: unique symbol }
>()("ThreadRoutingProofError", { stage: Schema.String, cause: Schema.Defect() }) {}

const assert = (stage: string, check: () => void) =>
  Effect.try({ try: check, catch: (cause) => new ThreadRoutingProofError({ stage, cause }) });

const environmentId = EnvironmentId.make("thread-routing-proof-environment");
const projectId = ProjectId.make("thread-routing-proof-project");
const threadId = ThreadId.make("thread-routing-proof-thread");
const providerInstanceId = ProviderInstanceId.make("thread-routing-proof-provider");
const modelSelection = { instanceId: providerInstanceId, model: "fixture" };
const now = DateTime.makeUnsafe("2026-11-30T00:00:00.000Z");
const binding: ThreadPolicyBinding = {
  kind: {
    pluginId: threadRoutingIdentity.pluginId,
    localId: threadRoutingDeclaration.localId,
    contractVersion: threadRoutingDeclaration.contractVersion,
  },
  configVersion: 1,
  config: { delegate: true },
  revision: 1,
};
const domainIdentity = {
  pluginId: threadRoutingIdentity.pluginId,
  domainId: threadRoutingDomain.localId,
  scope: { environmentId, projectId, threadId },
};
const message = {
  type: "message.dispatch",
  commandId: CommandId.make("thread-routing-proof:send"),
  threadId,
  messageId: MessageId.make("thread-routing-proof:message"),
  createdBy: "user",
  creationSource: "web",
  text: "Review this planned change through a federated routing hook.",
  attachments: [],
  dispatchMode: { type: "start_immediately" },
} as const satisfies OrchestrationV2Command;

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

function runtimeLayer(
  filename: string,
  release: FeaturePluginRelease,
  loader: FeatureRuntime.FeatureRemoteLoader,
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
  const infrastructure = Layer.mergeAll(
    stores,
    DomainRegistry.layer,
    TaskRegistry.layer,
    ThreadPolicyRegistry.layer,
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  );
  const feature = FeatureRuntime.layerFromSelectionWithDomains(
    { format: 1, plugins: [{ enabled: true, release }] },
    loader,
  ).pipe(Layer.provideMerge(infrastructure), Layer.provide(SecureRandom.layerWebCrypto));
  const routing = ThreadPolicyRouting.layer.pipe(Layer.provide(infrastructure));
  return ProviderReplayHarness.layerWithRegistry(
    { name: "emitted-thread-routing" },
    providerLayer,
    { databaseLayer: database, runEffectWorker: false, runContinuationWorker: false },
  ).pipe(Layer.provideMerge(Layer.merge(feature, routing)));
}

const seed = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const commandId = CommandId.make("thread-routing-proof:create-project");
  yield* sink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.create",
    acceptedAt: now,
    event: {
      eventId: EventId.make("thread-routing-proof:project-created"),
      aggregateKind: "project",
      aggregateId: projectId,
      commandId,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      occurredAt: DateTime.formatIso(now),
      type: "project.created",
      payload: {
        projectId,
        title: "Thread routing proof",
        workspaceRoot: "/fixture",
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
      },
    },
  });
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("thread-routing-proof:create-thread"),
    threadId,
    projectId,
    createdBy: "user",
    creationSource: "web",
    title: "Federated routing",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    policySelection: binding,
  });
});

const checkThreadRoutingRuntime = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-routing-proof-" });
  const filename = path.join(directory, "state.sqlite");
  const artifact = yield* acquireThreadRoutingArtifacts(0);
  const release = threadRoutingRelease(artifact.entry);
  let remote: typeof import("@t3tools/plugin-thread-context/thread-routing-server") | undefined;
  const loader: FeatureRuntime.FeatureRemoteLoader = async (selected) => {
    const loaded = await loadNodePluginArtifact(
      {
        pluginId: selected.pluginId,
        releaseId: selected.releaseId,
        artifact: selected.artifacts.node,
      },
      featureNodeShares,
    );
    remote = loaded as typeof import("@t3tools/plugin-thread-context/thread-routing-server");
    return loaded;
  };

  const owned = yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const domains = yield* DomainStore.DomainStore;
    yield* assert("shared-public-modules", () => {
      NodeAssert.equal(runtime.catalog[0]?.available, true);
      NodeAssert.equal(
        remote?.runtimeIdentity.FeatureThreadRoutingInput,
        FeatureThreadRoutingInput,
      );
      NodeAssert.equal(remote?.runtimeIdentity.FeatureDomainPlan, FeatureDomainPlan);
      NodeAssert.equal(
        remote?.runtimeIdentity.FeatureThreadRelatedWorkSnapshot,
        FeatureThreadRelatedWorkSnapshot,
      );
      NodeAssert.equal(remote?.runtimeIdentity.effectGen, Effect.gen);
    });
    yield* seed;
    const accepted = yield* orchestrator.dispatch(message);
    const parent = yield* orchestrator.getThreadProjection(threadId);
    const state = yield* domains.inspect(domainIdentity);
    const observations = yield* domains.readCommitted(domainIdentity);
    const task = parent.subagents[0];
    yield* assert("atomic-parent-child-and-domain", () => {
      NodeAssert.equal(parent.subagents.length, 1);
      NodeAssert.equal(task?.origin, "app_owned");
      NodeAssert.deepStrictEqual(task?.policyOwnership, {
        pluginId: threadRoutingIdentity.pluginId,
        domainId: threadRoutingDomain.localId,
        kindLocalId: threadRoutingDeclaration.localId,
        kindContractVersion: "1",
        bindingRevision: 1,
        key: "review",
      });
      NodeAssert.deepStrictEqual(state?.state, { routed: 1 });
      NodeAssert.equal(observations.length, 1);
      NodeAssert.equal(observations[0]?.commandId, message.commandId);
    });
    if (task?.childThreadId == null)
      return yield* new ThreadRoutingProofError({ stage: "child-thread", cause: "Missing child." });
    const child = yield* orchestrator.getThreadProjection(task.childThreadId);
    const initialRun = child.runs[0];
    if (initialRun === undefined)
      return yield* new ThreadRoutingProofError({ stage: "initial-run", cause: "Missing run." });
    yield* assert("child-uses-host-lifecycle", () => {
      NodeAssert.deepStrictEqual(child.thread.policyBinding, BUILTIN_CHAT_POLICY_BINDING);
      NodeAssert.equal(child.messages.length, 1);
      NodeAssert.equal(child.runs.length, 1);
      NodeAssert.equal(initialRun.status, "starting");
      NodeAssert.equal(initialRun.delegatedTaskId, task.id);
      NodeAssert.deepStrictEqual(initialRun.policyWork, {
        parentThreadId: threadId,
        parentRunId: task.runId,
        taskId: task.id,
        owner: task.policyOwnership,
        key: "initial",
        origin: "create",
        commandId: message.commandId,
        queuedOrdinal: initialRun.ordinal,
      });
    });
    const replay = yield* orchestrator.dispatch(message);
    const afterReplay = yield* domains.inspect(domainIdentity);
    const childAfterReplay = yield* orchestrator.getThreadProjection(task.childThreadId);
    yield* assert("accepted-replay-does-not-decide-again", () => {
      NodeAssert.equal(replay.replayed, true);
      NodeAssert.equal(replay.sequence, accepted.sequence);
      NodeAssert.deepStrictEqual(afterReplay, state);
      NodeAssert.deepStrictEqual(childAfterReplay, child);
    });
    const beforeRefusal = yield* orchestrator.getThreadProjection(threadId);
    const refused = yield* orchestrator
      .dispatch({
        ...message,
        commandId: CommandId.make("thread-routing-proof:refused"),
        messageId: MessageId.make("thread-routing-proof:refused"),
        text: "/refuse",
        dispatchMode: { type: "queue_after_active" },
      })
      .pipe(Effect.flip);
    const afterRefusal = yield* orchestrator.getThreadProjection(threadId);
    const unchanged = yield* domains.inspect(domainIdentity);
    yield* assert("refusal-has-no-partial-core-or-domain-write", () => {
      NodeAssert.equal(refused._tag, "ThreadPolicyRefusal");
      if (refused._tag === "ThreadPolicyRefusal") NodeAssert.equal(refused.reason, "refused");
      NodeAssert.equal(afterRefusal.messages.length, beforeRefusal.messages.length);
      NodeAssert.equal(afterRefusal.runs.length, beforeRefusal.runs.length);
      NodeAssert.deepStrictEqual(unchanged, state);
    });
    const userMessageId = MessageId.make("thread-routing-proof:child-user-message");
    yield* orchestrator.dispatch({
      ...message,
      commandId: CommandId.make("thread-routing-proof:child-user-send"),
      threadId: task.childThreadId,
      messageId: userMessageId,
      text: "Keep this independently queued user request.",
      dispatchMode: { type: "queue_after_active" },
    });
    const enqueue = {
      ...message,
      commandId: CommandId.make("thread-routing-proof:enqueue"),
      messageId: MessageId.make("thread-routing-proof:enqueue"),
      text: "test-enqueue",
      dispatchMode: { type: "queue_after_active" },
    } as const satisfies OrchestrationV2Command;
    const enqueued = yield* orchestrator.dispatch(enqueue);
    const withPolicyWork = yield* orchestrator.getThreadProjection(task.childThreadId);
    const policyRun = withPolicyWork.runs.find((run) => run.policyWork?.key === "follow-up");
    const userRun = withPolicyWork.runs.find((run) => run.userMessageId === userMessageId);
    const afterEnqueue = yield* domains.inspect(domainIdentity);
    const enqueueObservations = yield* domains.readCommitted(domainIdentity);
    yield* assert("exact-child-enqueue-commits-with-domain", () => {
      NodeAssert.equal(withPolicyWork.runs.length, 3);
      NodeAssert.equal(policyRun?.status, "queued");
      NodeAssert.equal(policyRun?.delegatedTaskId, task.id);
      NodeAssert.equal(policyRun?.policyWork?.parentThreadId, threadId);
      NodeAssert.equal(policyRun?.policyWork?.parentRunId, task.runId);
      NodeAssert.equal(policyRun?.policyWork?.taskId, task.id);
      NodeAssert.deepStrictEqual(policyRun?.policyWork?.owner, task.policyOwnership);
      NodeAssert.equal(policyRun?.policyWork?.commandId, enqueue.commandId);
      NodeAssert.equal(policyRun?.policyWork?.queuedOrdinal, policyRun?.ordinal);
      NodeAssert.equal(userRun?.status, "queued");
      NodeAssert.equal(userRun?.policyWork, undefined);
      NodeAssert.deepStrictEqual(afterEnqueue?.state, { routed: 2 });
      NodeAssert.equal(enqueueObservations.at(-1)?.coreSequence, enqueued.sequence);
    });
    if (policyRun === undefined || userRun === undefined)
      return yield* new ThreadRoutingProofError({
        stage: "queued-executions",
        cause: "The exact policy and user runs must both exist.",
      });
    const cancel = {
      ...enqueue,
      commandId: CommandId.make("thread-routing-proof:cancel"),
      messageId: MessageId.make("thread-routing-proof:cancel"),
      text: "test-cancel",
    } as const satisfies OrchestrationV2Command;
    const cancelled = yield* orchestrator.dispatch(cancel);
    const afterCancel = yield* orchestrator.getThreadProjection(task.childThreadId);
    const cancelledState = yield* domains.inspect(domainIdentity);
    const replayEnqueue = yield* orchestrator.dispatch(enqueue);
    const replayCancel = yield* orchestrator.dispatch(cancel);
    const afterControlReplay = yield* orchestrator.getThreadProjection(task.childThreadId);
    yield* assert("cancel-preserves-unrelated-work-and-replay-never-resurrects", () => {
      NodeAssert.equal(
        afterCancel.runs.find((run) => run.id === policyRun.id)?.status,
        "cancelled",
      );
      NodeAssert.deepStrictEqual(
        afterCancel.runs.find((run) => run.id === userRun.id),
        userRun,
      );
      NodeAssert.equal(afterCancel.runs[0]?.status, child.runs[0]?.status);
      NodeAssert.deepStrictEqual(cancelledState?.state, { routed: 3 });
      NodeAssert.equal(replayEnqueue.replayed, true);
      NodeAssert.equal(replayEnqueue.sequence, enqueued.sequence);
      NodeAssert.equal(replayCancel.replayed, true);
      NodeAssert.equal(replayCancel.sequence, cancelled.sequence);
      NodeAssert.deepStrictEqual(afterControlReplay, afterCancel);
    });
    return {
      childThreadId: task.childThreadId,
      initialRunId: initialRun.id,
      initialWork: initialRun.policyWork,
      policyRunId: policyRun.id,
      policyWork: policyRun.policyWork,
      userRunId: userRun.id,
      enqueue,
      cancel,
    };
  }).pipe(Effect.provide(Layer.fresh(runtimeLayer(filename, release, loader))), Effect.scoped);

  yield* Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const domains = yield* DomainStore.DomainStore;
    const policy = yield* orchestrator.getThreadPolicy({ threadId });
    const parent = yield* orchestrator.getThreadProjection(threadId);
    const child = yield* orchestrator.getThreadProjection(owned.childThreadId);
    const replay = yield* orchestrator.dispatch(message);
    const enqueueReplay = yield* orchestrator.dispatch(owned.enqueue);
    const cancelReplay = yield* orchestrator.dispatch(owned.cancel);
    const stopped = yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("thread-routing-proof:stop"),
      threadId,
    });
    const state = yield* domains.inspect(domainIdentity);
    yield* assert("missing-code-keeps-reads-replay-and-stop", () => {
      NodeAssert.deepStrictEqual(policy.availability, { available: false, reason: "unavailable" });
      NodeAssert.equal(parent.subagents[0]?.childThreadId, child.thread.id);
      NodeAssert.equal(replay.replayed, true);
      NodeAssert.equal(enqueueReplay.replayed, true);
      NodeAssert.equal(cancelReplay.replayed, true);
      NodeAssert.deepStrictEqual(
        child.runs.find((run) => run.id === owned.initialRunId)?.policyWork,
        owned.initialWork,
      );
      NodeAssert.deepStrictEqual(
        child.runs.find((run) => run.id === owned.policyRunId)?.policyWork,
        owned.policyWork,
      );
      NodeAssert.equal(child.runs.find((run) => run.id === owned.policyRunId)?.status, "cancelled");
      NodeAssert.equal(child.runs.find((run) => run.id === owned.userRunId)?.status, "queued");
      NodeAssert.notEqual(stopped.replayed, true);
      NodeAssert.deepStrictEqual(state?.state, { routed: 3 });
    });
  }).pipe(
    Effect.provide(
      Layer.fresh(
        runtimeLayer(filename, release, async () => {
          throw new Error("The proof intentionally makes routing code unavailable.");
        }),
      ),
    ),
    Effect.scoped,
  );

  yield* Effect.gen(function* () {
    const policies = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
    const domains = yield* DomainStore.DomainStore;
    const pin = yield* policies.resolve(binding);
    const state = yield* domains.inspect(domainIdentity);
    yield* assert("restored-code-retains-domain-history", () => {
      NodeAssert.equal(pin.routing?.declaration.localId, "review");
      NodeAssert.equal(pin.isCurrent(), true);
      NodeAssert.deepStrictEqual(state?.state, { routed: 3 });
    });
  }).pipe(Effect.provide(Layer.fresh(runtimeLayer(filename, release, loader))), Effect.scoped);

  yield* Console.log(
    "Emitted format 12 routing artifact: public SDK/Effect identity, explicit original-run ownership with the accepted source command, atomic owned-child creation and exact queued follow-up, cancellation preserving unrelated user work, replay without duplication or resurrection, refused-plan rollback, durable original and follow-up ownership, and missing-code reads/replay/core Stop across reopened SQLite passed. Provider and continuation workers were disabled; active interruption was not exercised and no provider or model call was made.",
  );
});

const command = Command.make("check-thread-routing-runtime", {}, () => checkThreadRoutingRuntime);
if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
