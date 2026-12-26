#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  threadPolicySummaryOf,
} from "@t3tools/contracts/threadPolicy";
import { FeatureDomainPlan } from "@t3tools/plugin-api/feature-domain";
import { FeatureThreadRoutingInput } from "@t3tools/plugin-api/feature-thread-policy";
import {
  reviewPolicy,
  routingDomain,
  routingPluginId,
  threadRoutingRelease,
} from "@t3tools/plugin-thread-context/thread-routing-metadata";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { acquireThreadContextArtifacts } from "../../../examples/plugin-thread-context/scripts/artifacts.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecovery from "../src/orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as DomainCommit from "../src/plugins/DomainCommit.ts";
import * as DomainRegistry from "../src/plugins/DomainRegistry.ts";
import * as DomainStore from "../src/plugins/DomainStore.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";
import * as TaskRegistry from "../src/plugins/TaskRegistry.ts";
import * as ThreadPolicyRegistry from "../src/plugins/ThreadPolicyRegistry.ts";
import * as ThreadPolicyRouting from "../src/plugins/ThreadPolicyRouting.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import { makeControlledProvider } from "../testkit/ControlledProvider.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";

const environmentId = EnvironmentId.make("routing-environment");
const projectId = ProjectId.make("routing-project");
const threadId = ThreadId.make("routing-parent");
const instanceId = ProviderInstanceId.make("offline");
const scope = { environmentId, projectId, threadId };
const identity = { pluginId: routingPluginId, domainId: routingDomain.localId, scope };
const create = {
  type: "thread.create",
  commandId: CommandId.make("create-and-review"),
  threadId,
  projectId,
  title: "Routing check",
  createdBy: "user",
  creationSource: "web",
  modelSelection: { instanceId, model: "fixture" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  policySelection: {
    kind: { pluginId: routingPluginId, localId: reviewPolicy.localId, contractVersion: "1" },
    configVersion: 1,
    config: {},
  },
  initialMessage: {
    messageId: MessageId.make("first"),
    text: "Review this patch",
    attachments: [],
  },
} as const satisfies OrchestrationV2Command;

const send = (text: string) =>
  ({
    type: "message.dispatch",
    threadId,
    commandId: CommandId.make("next-command"),
    messageId: MessageId.make("next-message"),
    text,
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    dispatchMode: { type: "queue_after_active" },
  }) as const satisfies OrchestrationV2Command;

const load: FeatureRuntime.FeatureRemoteLoader = async (release) => {
  const remote = (await loadNodePluginArtifact(
    { pluginId: release.pluginId, releaseId: release.releaseId, artifact: release.artifacts.node },
    featureNodeShares,
  )) as typeof import("../../../examples/plugin-thread-context/src/threadRoutingServer.ts");
  NodeAssert.equal(remote.runtimeIdentity.FeatureThreadRoutingInput, FeatureThreadRoutingInput);
  NodeAssert.equal(remote.runtimeIdentity.FeatureDomainPlan, FeatureDomainPlan);
  NodeAssert.equal(remote.runtimeIdentity.effectGen, Effect.gen);
  return remote;
};

const offlineAdapters = ProviderAdapterRegistry.layerSingle({
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("Unexpected provider session"),
});

function host(
  filename: string,
  release: ReturnType<typeof threadRoutingRelease>,
  adapters: Layer.Layer<ProviderAdapterRegistry.ProviderAdapterRegistryV2> = offlineAdapters,
) {
  const database = SqlitePersistence.layerFromPath(filename).pipe(
    Layer.provide(NodeServices.layer),
  );
  const stores = Layer.mergeAll(
    DomainStore.layer,
    FeatureStateStore.layer,
    ProjectStore.layer,
    ProjectionStore.layer,
  ).pipe(Layer.provideMerge(Layer.merge(database, NodeCrypto.layer)));
  const services = ThreadPolicyRouting.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        stores,
        DomainRegistry.layer,
        ThreadPolicyRegistry.layer,
        TaskRegistry.layer,
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
    ),
  );
  const orchestration = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-routing" },
    adapters,
    { databaseLayer: database, runEffectWorker: false },
  ).pipe(Layer.provideMerge(services));
  const activation = FeatureRuntime.layerFromSelection(
    { format: 1, plugins: [{ enabled: true, release }] },
    load,
  );
  return Layer.fresh(
    activation.pipe(
      Layer.provideMerge(DomainCommit.layer.pipe(Layer.provideMerge(orchestration))),
      Layer.provide(SecureRandom.layerWebCrypto),
    ),
  );
}

const seedProject = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const commandId = CommandId.make("seed-project");
  yield* sink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.create",
    acceptedAt: now,
    event: {
      eventId: EventId.make("project-created"),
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
        title: "Routing fixture",
        workspaceRoot: "/fixture",
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
      },
    },
  });
});

const replaceWith = (id: string, text = "/replace Review this patch") =>
  ({
    ...send(text),
    threadId: ThreadId.make(id),
    commandId: CommandId.make(`${id}:source`),
    messageId: MessageId.make(`${id}:message`),
    dispatchMode: { type: "start_immediately" },
  }) as const satisfies OrchestrationV2Command;

const recoverAtStartup = ProviderRuntimeRecovery.ProviderRuntimeRecoveryService.use((service) =>
  service.reconcile("startup"),
).pipe(
  Effect.provide(
    ProviderRuntimeRecovery.layer.pipe(
      Layer.provide(Layer.merge(IdAllocator.layer, ServerSettings.layerTest())),
      Layer.provide(SecureRandom.layerWebCrypto),
    ),
  ),
);

const awaitRun = Effect.fn("ThreadRoutingProof.awaitRun")(function* (
  id: ThreadId,
  runId: RunId,
  status: OrchestrationV2Run["status"],
) {
  const sink = yield* EventSink.EventSinkV2;
  yield* sink.stream({ threadId: id, afterSequence: 0, eventType: "run.updated" }).pipe(
    Stream.filter(
      ({ event }) =>
        event.type === "run.updated" &&
        event.payload.id === runId &&
        event.payload.status === status,
    ),
    Stream.runHead,
    Effect.timeout("20 seconds"),
  );
});

/** The parent run is a host coordinator: its one owned child is the only execution. */
const readReplacement = Effect.fn("ThreadRoutingProof.readReplacement")(function* (id: ThreadId) {
  const api = yield* Orchestrator.OrchestratorV2;
  const parent = yield* api.getThreadProjection(id);
  NodeAssert.equal(parent.runs.length, 1);
  NodeAssert.equal(parent.subagents.length, 1);
  NodeAssert.deepEqual(parent.providerTurns, []);
  const run = parent.runs[0]!;
  const task = parent.subagents[0]!;
  NodeAssert.ok(task.childThreadId);
  const child = yield* api.getThreadProjection(task.childThreadId);
  NodeAssert.equal(child.runs.length, 1);
  const childRun = child.runs[0]!;
  NodeAssert.deepEqual(task.policyOwnership, {
    pluginId: routingPluginId,
    domainId: routingDomain.localId,
    kindLocalId: reviewPolicy.localId,
    kindContractVersion: "1",
    bindingRevision: 1,
    key: "review",
  });
  NodeAssert.deepEqual(run.routingCoordinator, {
    owner: task.policyOwnership,
    taskId: task.id,
    childThreadId: task.childThreadId,
    childRunId: childRun.id,
  });
  NodeAssert.equal(childRun.policyWork?.key, "initial");
  NodeAssert.equal(childRun.policyWork?.parentRunId, run.id);
  return { parent, run, child, childRun, childThreadId: task.childThreadId };
});

const checkReplacement = Effect.fn("ThreadRoutingProof.checkReplacement")(function* (
  filename: string,
  entry: string,
) {
  const live = yield* Clock.Clock;
  let skipped = 0;
  // Timers stay real. Only the durable hold on a start whose plugin is missing is skipped.
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe() + skipped,
    currentTimeMillis: Effect.sync(() => live.currentTimeMillisUnsafe() + skipped),
    currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe() + BigInt(skipped) * 1_000_000n,
    currentTimeNanos: Effect.sync(
      () => live.currentTimeNanosUnsafe() + BigInt(skipped) * 1_000_000n,
    ),
    monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: live.monotonicTimeNanos,
    sleep: (duration) => live.sleep(duration),
  };
  const passHold = Effect.sync(() => {
    skipped += 31_000;
  });
  const starts: Array<{ readonly threadId: ThreadId; readonly runId: RunId }> = [];
  const provider = yield* makeControlledProvider(instanceId, {
    beforeStart: ({ threadId, runId }) =>
      Effect.sync(() => {
        starts.push({ threadId, runId });
      }),
  });
  const replaced = replaceWith("replaced");
  const stopped = replaceWith("replaced-then-stopped");
  const domainOf = (id: ThreadId) => ({ ...identity, scope: { ...scope, threadId: id } });
  const assertRoutedOnce = Effect.fnUntraced(function* (id: ThreadId, runId: RunId) {
    const domains = yield* DomainStore.DomainStore;
    NodeAssert.deepEqual((yield* domains.inspect(domainOf(id)))?.state, { reviews: 1 });
    NodeAssert.deepEqual(
      (yield* domains.readCommitted(domainOf(id))).map(({ event }) => event.payload),
      [{ runId, releaseId: "thread-routing-v1" }],
    );
  });
  const inHost = <A, E, R>(
    release: ReturnType<typeof threadRoutingRelease>,
    use: Effect.Effect<A, E, R>,
  ) =>
    use.pipe(
      Effect.provide(host(filename, release, provider.layer)),
      Effect.provideService(Clock.Clock, clock),
      Effect.scoped,
    );

  const accepted = yield* inHost(
    threadRoutingRelease(entry),
    Effect.gen(function* () {
      const api = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const domains = yield* DomainStore.DomainStore;
      yield* seedProject;
      const { initialMessage, ...thread } = create;
      const atomic = yield* api
        .dispatch({ ...create, initialMessage: { ...initialMessage, text: replaced.text } })
        .pipe(Effect.flip);
      NodeAssert.equal(atomic._tag, "ThreadPolicyRefusal");
      NodeAssert.equal(atomic.reason, "invalid-decision");
      NodeAssert.equal(yield* projections.findThread(threadId), null);
      for (const { threadId: id } of [replaced, stopped])
        yield* api.dispatch({ ...thread, threadId: id, commandId: CommandId.make(`${id}:create`) });

      const unkeyed = yield* api
        .dispatch({
          ...replaceWith(replaced.threadId, "/replace-unkeyed Review this patch"),
          commandId: CommandId.make("unkeyed"),
        })
        .pipe(Effect.flip);
      NodeAssert.equal(unkeyed._tag, "ThreadPolicyRefusal");
      NodeAssert.equal(unkeyed.reason, "invalid-decision");
      const untouched = yield* api.getThreadProjection(replaced.threadId);
      NodeAssert.deepEqual([untouched.runs, untouched.messages, untouched.subagents], [[], [], []]);
      NodeAssert.equal(yield* domains.inspect(domainOf(replaced.threadId)), null);

      const { sequence } = yield* api.dispatch(replaced);
      yield* api.dispatch(stopped);
      for (const { threadId: id, commandId, messageId, text } of [replaced, stopped]) {
        const owned = yield* readReplacement(id);
        NodeAssert.equal(owned.run.status, "running");
        NodeAssert.equal(owned.run.userMessageId, messageId);
        NodeAssert.equal(owned.childRun.status, "starting");
        NodeAssert.deepEqual(
          owned.parent.messages.map(({ text }) => text),
          [text],
        );
        NodeAssert.equal(owned.child.messages[0]?.text, "Review this request: Review this patch");
        NodeAssert.deepEqual(
          (yield* outbox.listByCommandId(commandId))
            .filter(({ request }) => request.type === "provider-turn.start")
            .map((effect) => effect.threadId),
          [owned.childThreadId],
          "a replaced message queues no start for its own thread",
        );
        yield* assertRoutedOnce(id, owned.run.id);
      }
      const owned = yield* readReplacement(replaced.threadId);
      return {
        sequence,
        runId: owned.run.id,
        start: { threadId: owned.childThreadId, runId: owned.childRun.id },
      };
    }),
  );

  yield* inHost(
    threadRoutingRelease(new URL("missing/mf-manifest.json", entry).href),
    Effect.gen(function* () {
      const api = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* recoverAtStartup;
      const replay = yield* api.dispatch(replaced);
      NodeAssert.equal(replay.replayed, true);
      NodeAssert.equal(replay.sequence, accepted.sequence);
      const blocked = yield* api
        .dispatch({ ...send("/replace Review it again"), threadId: replaced.threadId })
        .pipe(Effect.flip);
      NodeAssert.equal(blocked._tag, "ThreadPolicyRefusal");
      NodeAssert.equal(blocked.reason, "unavailable");
      yield* worker.drain();
      NodeAssert.deepEqual(starts, [], "an owned child waits for its plugin");

      const stop = {
        type: "thread.stop",
        threadId: stopped.threadId,
        commandId: CommandId.make("stop-replacement"),
      } as const;
      yield* api.dispatch(stop);
      NodeAssert.equal((yield* api.dispatch(stop)).replayed, true);
      yield* worker.drain();
      const cancelled = yield* readReplacement(stopped.threadId);
      NodeAssert.equal(cancelled.run.status, "interrupted");
      NodeAssert.ok(["cancelled", "interrupted"].includes(cancelled.childRun.status));
      const held = yield* readReplacement(replaced.threadId);
      NodeAssert.equal(held.run.status, "running");
      NodeAssert.equal(held.childRun.status, "starting");
    }),
  );

  yield* inHost(
    threadRoutingRelease(entry, 2),
    Effect.gen(function* () {
      const api = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* recoverAtStartup;
      NodeAssert.equal((yield* api.dispatch(replaced)).replayed, true);
      yield* passHold;
      yield* worker.drain();
      yield* awaitRun(accepted.start.threadId, accepted.start.runId, "running");
      NodeAssert.deepEqual(starts, [accepted.start]);
      yield* provider.finish(accepted.start.runId, "completed");
      yield* awaitRun(replaced.threadId, accepted.runId, "completed");
      yield* worker.drain();
    }),
  );

  yield* inHost(
    threadRoutingRelease(entry, 2),
    Effect.gen(function* () {
      const api = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* recoverAtStartup;
      NodeAssert.equal((yield* api.dispatch(replaced)).replayed, true);
      NodeAssert.equal((yield* api.dispatch(stopped)).replayed, true);
      yield* passHold;
      yield* worker.drain();
      NodeAssert.deepEqual(starts, [accepted.start], "no reopen starts a second execution");
      const settled = yield* readReplacement(replaced.threadId);
      NodeAssert.equal(settled.run.status, "completed");
      NodeAssert.equal(settled.childRun.status, "completed");
      NodeAssert.equal(settled.parent.subagents[0]?.status, "completed");
      NodeAssert.deepEqual(
        settled.parent.contextTransfers
          .filter(({ type }) => type === "subagent_result")
          .map((transfer) => [transfer.sourceThreadId, transfer.targetRunId]),
        [[settled.childThreadId, settled.run.id]],
      );
      yield* assertRoutedOnce(replaced.threadId, settled.run.id);
      const cancelled = yield* readReplacement(stopped.threadId);
      NodeAssert.equal(cancelled.run.status, "interrupted");
      NodeAssert.ok(["cancelled", "interrupted"].includes(cancelled.childRun.status));
      yield* assertRoutedOnce(stopped.threadId, cancelled.run.id);
    }),
  );
});

export const checkThreadRoutingRuntime = Effect.gen(function* () {
  const { entry } = yield* acquireThreadContextArtifacts(0, "thread-routing-node");
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-routing-" });
  const filename = path.join(root, "statev2.sqlite");

  const { childThreadId, sequence, runId } = yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const api = yield* Orchestrator.OrchestratorV2;
    const domains = yield* DomainStore.DomainStore;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    NodeAssert.equal(runtime.catalog[0]?.available, true);
    yield* seedProject;
    const accepted = yield* api.dispatch(create);
    const parent = yield* api.getThreadProjection(threadId);
    NodeAssert.equal(parent.subagents.length, 1);
    const task = parent.subagents[0]!;
    NodeAssert.ok(task.childThreadId);
    NodeAssert.equal(task.origin, "app_owned");
    NodeAssert.equal(task.runId, parent.runs[0]?.id);
    NodeAssert.deepEqual(task.policyOwnership, {
      pluginId: routingPluginId,
      domainId: routingDomain.localId,
      kindLocalId: reviewPolicy.localId,
      kindContractVersion: "1",
      bindingRevision: 1,
      key: "review",
    });
    const child = yield* api.getThreadProjection(task.childThreadId);
    NodeAssert.deepEqual(child.thread.policy, threadPolicySummaryOf(BUILTIN_CHAT_POLICY_BINDING));
    NodeAssert.equal(child.thread.runtimeMode, create.runtimeMode);
    NodeAssert.deepEqual(child.thread.modelSelection, create.modelSelection);
    NodeAssert.equal(child.runs[0]?.policyWork?.taskId, task.id);
    NodeAssert.equal(child.messages[0]?.text, "Review this request: Review this patch");
    const starts = (yield* outbox.listByCommandId(create.commandId)).filter(
      ({ request }) => request.type === "provider-turn.start",
    );
    NodeAssert.equal(starts.length, 2);
    NodeAssert.deepEqual(
      new Set(starts.map((effect) => effect.threadId)),
      new Set([threadId, task.childThreadId]),
    );
    const snapshot = yield* domains.inspect(identity);
    NodeAssert.deepEqual(snapshot?.state, { reviews: 1 });
    const receipt = yield* domains.receipt(
      routingPluginId,
      routingDomain.localId,
      create.commandId,
    );
    NodeAssert.equal(receipt?.coreSequence, accepted.sequence);
    const events = yield* domains.readCommitted(identity);
    NodeAssert.equal(events.length, 1);
    NodeAssert.equal(events[0]?.coreSequence, accepted.sequence);
    NodeAssert.equal(events[0]?.commandId, create.commandId);
    NodeAssert.deepEqual(events[0]?.event.payload, {
      runId: task.runId,
      releaseId: "thread-routing-v1",
    });
    const refused = yield* api.dispatch(send("/refuse")).pipe(Effect.flip);
    NodeAssert.equal(refused._tag, "ThreadPolicyRefusal");
    NodeAssert.equal(refused.reason, "refused");
    NodeAssert.deepEqual(yield* api.getThreadProjection(threadId), parent);
    NodeAssert.deepEqual(yield* domains.inspect(identity), snapshot);
    return {
      childThreadId: task.childThreadId,
      sequence: accepted.sequence,
      runId: parent.runs[0]!.id,
    };
  }).pipe(Effect.provide(host(filename, threadRoutingRelease(entry))), Effect.scoped);

  yield* Effect.gen(function* () {
    const api = yield* Orchestrator.OrchestratorV2;
    const policy = yield* api.getScopedThreadPolicy({ scope }, [AuthOrchestrationReadScope]);
    NodeAssert.deepEqual(policy.availability, { available: false, reason: "unavailable" });
    const replay = yield* api.dispatch(create);
    NodeAssert.equal(replay.replayed, true);
    NodeAssert.equal(replay.sequence, sequence);
    NodeAssert.equal(
      (yield* api.getThreadProjection(threadId)).subagents[0]?.childThreadId,
      childThreadId,
    );
    const blocked = yield* api.dispatch(send("Retry later")).pipe(Effect.flip);
    NodeAssert.equal(blocked._tag, "ThreadPolicyRefusal");
    NodeAssert.equal(blocked.reason, "unavailable");
    const stopId = CommandId.make("stop");
    yield* api.dispatch({ type: "thread.stop", threadId, commandId: stopId });
    const parent = yield* api.getThreadProjection(threadId);
    NodeAssert.equal(parent.runs[0]?.status, "interrupted");
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const stop = (yield* outbox.listByCommandId(stopId)).find(
      ({ request }) => request.type === "delegated-tasks.stop",
    );
    NodeAssert.ok(stop?.request.type === "delegated-tasks.stop");
    const child = yield* api.getThreadProjection(childThreadId);
    NodeAssert.equal(stop.request.scope?.policyWork[0]?.childThreadId, childThreadId);
    NodeAssert.equal(stop.request.scope?.policyWork[0]?.runId, child.runs[0]?.id);
  }).pipe(
    Effect.provide(
      host(filename, threadRoutingRelease(new URL("missing/mf-manifest.json", entry).href)),
    ),
    Effect.scoped,
  );

  yield* Effect.gen(function* () {
    const api = yield* Orchestrator.OrchestratorV2;
    const domains = yield* DomainStore.DomainStore;
    NodeAssert.equal((yield* api.dispatch(create)).replayed, true);
    const stale = yield* api.dispatch({
      ...send(create.initialMessage.text),
      commandId: CommandId.make("stale"),
      messageId: create.initialMessage.messageId,
      steerFollowUpOfRunId: runId,
    });
    NodeAssert.ok(stale.storedEvents.length > 0);
    NodeAssert.ok(
      stale.storedEvents.every(({ event }) => event.type === "thread.metadata-updated"),
    );
    NodeAssert.equal((yield* domains.readCommitted(identity)).length, 1);
    yield* api.dispatch(send("Retry later"));
    const events = yield* domains.readCommitted(identity);
    NodeAssert.equal(events.length, 2);
    NodeAssert.deepEqual(events[1]?.event.payload, {
      runId: (yield* api.getThreadProjection(threadId)).runs.at(-1)?.id,
      releaseId: "thread-routing-v2",
    });
    NodeAssert.deepEqual((yield* domains.inspect(identity))?.state, { reviews: 2 });
  }).pipe(Effect.provide(host(filename, threadRoutingRelease(entry, 2))), Effect.scoped);

  yield* checkReplacement(path.join(root, "replacement.sqlite"), entry);

  yield* Console.log(
    "Thread routing passed. SQLite retained both starts and replayed the accepted command. Stop captured the child, and the new release handled the next request. A replaced message waited for its missing plugin, then ran one child once on a scripted provider. Stop kept the other from starting.",
  );
});

if (import.meta.main) {
  const command = Command.make("check-thread-routing-runtime", {}, () => checkThreadRoutingRuntime);
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
