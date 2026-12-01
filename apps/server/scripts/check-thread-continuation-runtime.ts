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
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2Command,
  type RunId,
  type ThreadPolicyBinding,
} from "@t3tools/contracts";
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
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { acquireThreadContinuationArtifacts } from "../../../packages/plugin-thread-context/scripts/artifacts.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import { planProjectCommand } from "../src/orchestration-v2/ProjectCommands.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ThreadPolicyContinuationWorker from "../src/orchestration-v2/ThreadPolicyContinuationWorker.ts";
import * as PolicyProviderFixture from "../src/orchestration-v2/testkit/PolicyProviderFixture.ts";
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
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";

class ThreadContinuationProofError extends Schema.TaggedError<
  ThreadContinuationProofError,
  { readonly brand: unique symbol }
>()("ThreadContinuationProofError", { stage: Schema.String, cause: Schema.Defect() }) {}

const assert = (stage: string, check: () => void) =>
  Effect.try({ try: check, catch: (cause) => new ThreadContinuationProofError({ stage, cause }) });

const environmentId = EnvironmentId.make("thread-continuation-proof-environment");
const projectId = ProjectId.make("thread-continuation-proof-project");
const threadId = ThreadId.make("thread-continuation-proof-thread");
const stoppedThreadId = ThreadId.make("thread-continuation-proof-stopped");
const providerInstanceId = ProviderInstanceId.make("thread-continuation-proof-provider");
const modelSelection = { instanceId: providerInstanceId, model: "fixture" };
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
    { format: 1, plugins: [{ enabled: true, release }] },
    loader,
  ).pipe(Layer.provideMerge(infrastructure), Layer.provide(SecureRandom.layerWebCrypto));
  const routing = ThreadPolicyRouting.layer.pipe(Layer.provide(infrastructure));
  const continuation = ThreadPolicyContinuation.layer.pipe(Layer.provide(infrastructure));
  return ProviderReplayHarness.layerWithRegistry(
    { name: "emitted-thread-continuation" },
    PolicyProviderFixture.layerProvider(providerInstanceId),
    { databaseLayer: database, runEffectWorker: false, runContinuationWorker: false },
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(feature, routing, continuation, PolicyProviderFixture.startedTurnsLayer),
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
    policySelection: binding,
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
    return yield* new ThreadContinuationProofError({ stage: "seed-run", cause: "Missing run." });
  return run.id;
});

const settleRun = Effect.fn("ThreadContinuationProof.settleRun")(function* (
  id: ThreadId,
  runId: RunId,
) {
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const settledRunId = yield* PolicyProviderFixture.finishTurn(
    id,
    "The controlled fixture step is complete.",
  );
  yield* assert("provider-finished-the-expected-run", () => NodeAssert.equal(settledRunId, runId));
  yield* worker.drain();
});

export const checkThreadContinuationRuntime = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-continuation-proof-" });
  const filename = path.join(directory, "state.sqlite");
  const artifact = yield* acquireThreadContinuationArtifacts(0);
  const release = threadContinuationRelease(artifact.entry);
  let remote:
    | typeof import("@t3tools/plugin-thread-context/thread-continuation-server")
    | undefined;
  const loader: FeatureRuntime.FeatureRemoteLoader = async (selected) => {
    const loaded = await loadNodePluginArtifact(
      {
        pluginId: selected.pluginId,
        releaseId: selected.releaseId,
        artifact: selected.artifacts.node,
      },
      featureNodeShares,
    );
    remote = loaded as typeof import("@t3tools/plugin-thread-context/thread-continuation-server");
    return loaded;
  };

  const source = yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const ledger = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
    yield* assert("shared-public-modules", () => {
      NodeAssert.equal(runtime.catalog[0]?.available, true);
      NodeAssert.equal(
        remote?.runtimeIdentity.FeatureThreadContinuationInput,
        FeatureThreadContinuationInput,
      );
      NodeAssert.equal(remote?.runtimeIdentity.FeatureDomainPlan, FeatureDomainPlan);
      NodeAssert.equal(remote?.runtimeIdentity.effectGen, Effect.gen);
    });
    yield* seedProject;
    const runId = yield* seedThread(threadId);
    yield* settleRun(threadId, runId);
    const stoppedRunId = yield* seedThread(stoppedThreadId);
    yield* settleRun(stoppedThreadId, stoppedRunId);
    const record = yield* ledger.findByRun(threadId, runId);
    yield* assert("source-observation-is-durable-before-worker", () => {
      NodeAssert.equal(record?.status, "pending");
      NodeAssert.equal(record?.attemptCount, 0);
      NodeAssert.equal(record?.observation.lineage.depth, 0);
      NodeAssert.equal(record?.observation.lineage.maxContinuations, 2);
      NodeAssert.equal(record?.observation.resultText, "The controlled fixture step is complete.");
    });
    if (record === null)
      return yield* new ThreadContinuationProofError({
        stage: "capture",
        cause: "Missing observation.",
      });
    return { runId, stoppedRunId, observationId: record.observation.observationId };
  }).pipe(Effect.provide(Layer.fresh(runtimeLayer(filename, release, loader))), Effect.scoped);

  yield* Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const ledger = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
    yield* ThreadPolicyContinuationWorker.processOnce("emitted-continuation-missing-code");
    const policy = yield* orchestrator.getThreadPolicy({ threadId });
    const parked = yield* ledger.get(source.observationId);
    const stoppedSource = yield* ledger.findByRun(stoppedThreadId, source.stoppedRunId);
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("thread-continuation-proof:stop"),
      threadId: stoppedThreadId,
    });
    const stopped = yield* ledger.findByRun(stoppedThreadId, source.stoppedRunId);
    yield* assert("missing-code-parks-and-core-stop-remains-effective", () => {
      NodeAssert.deepStrictEqual(policy.availability, { available: false, reason: "unavailable" });
      NodeAssert.equal(parked?.status, "pending");
      NodeAssert.equal(parked?.attemptCount, 0);
      NodeAssert.equal(stoppedSource?.status, "pending");
      NodeAssert.equal(stopped?.status, "cancelled");
    });
  }).pipe(
    Effect.provide(
      Layer.fresh(
        runtimeLayer(filename, release, async () => {
          throw new Error("The proof intentionally makes continuation code unavailable.");
        }),
      ),
    ),
    Effect.scoped,
  );

  yield* Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const ledger = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
    const domains = yield* DomainStore.DomainStore;
    const claim = yield* ledger.claim({
      observationId: source.observationId,
      workerId: "emitted-continuation-restored",
    });
    if (claim === null)
      return yield* new ThreadContinuationProofError({ stage: "claim", cause: "Missing claim." });
    yield* orchestrator.processThreadContinuation(claim);
    const accepted = yield* ledger.get(source.observationId);
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const domain = yield* domains.inspect(domainIdentity);
    const followupRunId = accepted?.receipt?.followupRunId;
    yield* assert("followup-and-domain-and-receipt-commit-together", () => {
      NodeAssert.equal(accepted?.status, "processed");
      NodeAssert.equal(accepted?.receipt?.outcome, "continue");
      NodeAssert.equal(projection.runs.length, 2);
      NodeAssert.equal(projection.messages.length, 2);
      NodeAssert.equal(projection.thread.runtimeMode, "approval-required");
      NodeAssert.deepStrictEqual(domain?.state, { routed: 1, continued: 1, completed: 0 });
      NodeAssert.ok(followupRunId);
    });
    const duplicate = yield* orchestrator.processThreadContinuation(claim).pipe(Effect.exit);
    const unchanged = yield* domains.inspect(domainIdentity);
    yield* assert("processed-claim-cannot-repeat-the-decision", () => {
      NodeAssert.equal(Exit.isFailure(duplicate), true);
      NodeAssert.deepStrictEqual(unchanged, domain);
    });
    if (followupRunId === undefined)
      return yield* new ThreadContinuationProofError({
        stage: "followup",
        cause: "Missing followup.",
      });
    yield* settleRun(threadId, followupRunId);
    const next = yield* ledger.findByRun(threadId, followupRunId);
    yield* assert("lineage-survives-host-followup", () => {
      NodeAssert.equal(next?.observation.lineage.originRunId, source.runId);
      NodeAssert.equal(next?.observation.lineage.depth, 1);
      NodeAssert.equal(next?.observation.lineage.maxContinuations, 2);
    });
    yield* ThreadPolicyContinuationWorker.processOnce("emitted-continuation-complete");
    const completed = yield* ledger.findByRun(threadId, followupRunId);
    const final = yield* domains.inspect(domainIdentity);
    const finalProjection = yield* orchestrator.getThreadProjection(threadId);
    yield* assert("complete-settles-without-another-message-or-inbound-routing", () => {
      NodeAssert.equal(completed?.status, "processed");
      NodeAssert.equal(completed?.receipt?.outcome, "complete");
      NodeAssert.equal(finalProjection.messages.length, 2);
      NodeAssert.equal(finalProjection.runs.length, 2);
      NodeAssert.deepStrictEqual(final?.state, { routed: 1, continued: 1, completed: 1 });
    });
  }).pipe(Effect.provide(Layer.fresh(runtimeLayer(filename, release, loader))), Effect.scoped);

  yield* Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const ledger = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
    const domains = yield* DomainStore.DomainStore;
    yield* ThreadPolicyContinuationWorker.processOnce("emitted-continuation-reopened");
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const state = yield* domains.inspect(domainIdentity);
    const stopped = yield* ledger.findByRun(stoppedThreadId, source.stoppedRunId);
    yield* assert("reopen-does-not-repeat-processed-or-stopped-work", () => {
      NodeAssert.equal(projection.messages.length, 2);
      NodeAssert.equal(projection.runs.length, 2);
      NodeAssert.deepStrictEqual(state?.state, { routed: 1, continued: 1, completed: 1 });
      NodeAssert.equal(stopped?.status, "cancelled");
    });
  }).pipe(Effect.provide(Layer.fresh(runtimeLayer(filename, release, loader))), Effect.scoped);

  yield* Console.log(
    "Emitted continuation artifact: actual SDK/Effect identity, durable terminal evidence, missing-code parking and Stop, restored same-thread followup, atomic domain and processed receipts, stable chain lineage, no recursive inbound routing, complete without another message, and no duplicate work after SQLite reopen passed. A fixture provider drove terminal events through orchestration without network or model calls.",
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
