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
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  type RunId,
  type ThreadPolicyApprovalRespondRequest,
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
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { acquireThreadRoutingArtifacts } from "../../../packages/plugin-thread-context/scripts/artifacts.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../src/orchestration-v2/ThreadManagementService.ts";
import { makeControlledProvider } from "../src/orchestration-v2/testkit/ControlledProvider.ts";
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
import * as ServerSettings from "../src/serverSettings.ts";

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
const policyScopes = ["orchestration:read", "orchestration:operate"] as const;
const approvalPrincipal = "host";

function runtimeLayer(
  filename: string,
  release: FeaturePluginRelease,
  loader: FeatureRuntime.FeatureRemoteLoader,
  providerLayer: Layer.Layer<ProviderAdapterRegistry.ProviderAdapterRegistryV2>,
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
    {
      databaseLayer: database,
      runEffectWorker: false,
      runContinuationWorker: false,
      useRealThreadManagement: true,
    },
  ).pipe(Layer.provideMerge(Layer.merge(feature, routing)));
}

const seed = Effect.fn("ThreadRoutingProof.seed")(function* (workspaceRoot: string) {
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
        workspaceRoot,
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

const awaitRunStatus = Effect.fn("ThreadRoutingProof.awaitRunStatus")(function* (
  childThreadId: ThreadId,
  runId: RunId,
  status: OrchestrationV2Run["status"],
) {
  const sink = yield* EventSink.EventSinkV2;
  const event = yield* sink
    .stream({ threadId: childThreadId, afterSequence: 0, eventType: "run.updated" })
    .pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "run.updated" &&
          event.payload.id === runId &&
          event.payload.status === status,
      ),
      Stream.runHead,
    );
  yield* assert("persisted-run-status", () => NodeAssert.equal(Option.isSome(event), true));
});

const awaitActiveTurn = Effect.fn("ThreadRoutingProof.awaitActiveTurn")(function* (
  executionThreadId: ThreadId,
  runId: RunId,
) {
  yield* awaitRunStatus(executionThreadId, runId, "running");
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const projection = yield* orchestrator.getThreadProjection(executionThreadId);
  const run = projection.runs.find((entry) => entry.id === runId);
  if (run === undefined)
    return yield* new ThreadRoutingProofError({ stage: "active-run", cause: "Missing run." });
  const event = yield* sink
    .stream({ threadId: executionThreadId, afterSequence: 0, eventType: "provider-turn.updated" })
    .pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "provider-turn.updated" &&
          event.payload.runAttemptId === run.activeAttemptId &&
          event.payload.providerThreadId === run.providerThreadId &&
          event.payload.nodeId === run.rootNodeId &&
          event.payload.status === "running",
      ),
      Stream.runHead,
    );
  if (Option.isNone(event) || event.value.event.type !== "provider-turn.updated")
    return yield* new ThreadRoutingProofError({
      stage: "active-turn",
      cause: "Missing native evidence.",
    });
  return { run, turn: event.value.event.payload };
});

const proposeReview = Effect.fn("ThreadRoutingProof.proposeReview")(function* (
  name: string,
  invocations: () => number,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const domains = yield* DomainStore.DomainStore;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const id = ThreadId.make(`thread-routing-proof:approval-${name}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`${id}:create`),
    threadId: id,
    projectId,
    createdBy: "user",
    creationSource: "web",
    title: `Approval ${name}`,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    policySelection: binding,
  });
  const source = {
    ...message,
    commandId: CommandId.make(`${id}:propose`),
    messageId: MessageId.make(`${id}:message`),
    threadId: id,
    text: "test-approval",
  } as const satisfies OrchestrationV2Command;
  const scope = { environmentId, projectId, threadId: id };
  const before = invocations();
  const requested = yield* orchestrator.dispatch(source);
  const approvals = yield* orchestrator.listThreadPolicyApprovals({ scope }, policyScopes);
  const proposal = approvals[0];
  if (proposal === undefined)
    return yield* new ThreadRoutingProofError({
      stage: "pending-approval",
      cause: "Missing host proposal.",
    });
  const projection = yield* orchestrator.getThreadProjection(id);
  const state = yield* domains.inspect({ ...domainIdentity, scope });
  const effects = yield* outbox.listByCommandId(source.commandId);
  const replay = yield* orchestrator.dispatch(source);
  const afterReplay = yield* orchestrator.listThreadPolicyApprovals({ scope }, policyScopes);
  yield* assert("proposal-is-inert-and-source-receipt-replays", () => {
    NodeAssert.equal(approvals.length, 1);
    NodeAssert.equal(proposal.status, "pending");
    NodeAssert.equal(proposal.sourceCommandId, source.commandId);
    NodeAssert.equal(proposal.summary, "Create a review child for this request.");
    NodeAssert.equal(Date.parse(proposal.expiresAt) - Date.parse(proposal.requestedAt), 86_400_000);
    NodeAssert.deepStrictEqual(proposal.binding, binding);
    NodeAssert.equal(projection.messages.length, 0);
    NodeAssert.equal(projection.runs.length, 0);
    NodeAssert.equal(projection.subagents.length, 0);
    NodeAssert.equal(state, null);
    NodeAssert.deepStrictEqual(effects, []);
    NodeAssert.equal(replay.replayed, true);
    NodeAssert.equal(replay.sequence, requested.sequence);
    NodeAssert.deepStrictEqual(afterReplay, approvals);
    NodeAssert.equal(invocations(), before + 1);
  });
  const response = {
    scope,
    proposalId: proposal.id,
    commandId: CommandId.make(`${id}:respond`),
    digest: proposal.digest,
    decision: "approve",
  } as const satisfies ThreadPolicyApprovalRespondRequest;
  return { source, scope, proposal, response, requested };
});

const approveReview = Effect.fn("ThreadRoutingProof.approveReview")(function* (
  review: Effect.Success<ReturnType<typeof proposeReview>>,
  invocations: () => number,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const domains = yield* DomainStore.DomainStore;
  const before = invocations();
  const approved = yield* orchestrator.respondThreadPolicyApproval(
    review.response,
    policyScopes,
    approvalPrincipal,
  );
  const parent = yield* orchestrator.getThreadProjection(review.scope.threadId);
  const task = parent.subagents[0];
  if (task?.childThreadId == null)
    return yield* new ThreadRoutingProofError({
      stage: "approved-child",
      cause: "Missing approved child work.",
    });
  const child = yield* orchestrator.getThreadProjection(task.childThreadId);
  const identity = { ...domainIdentity, scope: review.scope };
  const state = yield* domains.inspect(identity);
  const observations = yield* domains.readCommitted(identity);
  const replay = yield* orchestrator.respondThreadPolicyApproval(
    review.response,
    policyScopes,
    approvalPrincipal,
  );
  const recovered = yield* orchestrator.recoverThreadPolicyApproval(
    review.response,
    policyScopes,
    approvalPrincipal,
  );
  const sourceReplay = yield* orchestrator.dispatch(review.source);
  const afterReplay = yield* domains.inspect(identity);
  const childrenAfterReplay = yield* orchestrator.getThreadProjection(task.childThreadId);
  yield* assert("approval-atomically-executes-captured-plan-and-recovers-without-callback", () => {
    NodeAssert.equal(approved.approval.status, "approved");
    NodeAssert.equal(approved.approval.id, review.proposal.id);
    NodeAssert.equal(parent.messages.length, 1);
    NodeAssert.equal(parent.messages[0]?.id, review.source.messageId);
    NodeAssert.equal(parent.runs.length, 1);
    NodeAssert.equal(parent.subagents.length, 1);
    NodeAssert.equal(child.runs.length, 1);
    NodeAssert.equal(child.runs[0]?.policyWork?.commandId, review.source.commandId);
    NodeAssert.equal(child.runs[0]?.policyWork?.origin, "create");
    NodeAssert.deepStrictEqual(state?.state, { routed: 1 });
    NodeAssert.equal(observations.length, 1);
    NodeAssert.equal(observations[0]?.commandId, review.source.commandId);
    NodeAssert.equal(observations[0]?.coreSequence, approved.sequence);
    NodeAssert.deepStrictEqual(replay, approved);
    NodeAssert.deepStrictEqual(recovered, { status: "committed", ...approved });
    NodeAssert.equal(sourceReplay.replayed, true);
    NodeAssert.equal(sourceReplay.sequence, review.requested.sequence);
    NodeAssert.deepStrictEqual(afterReplay, state);
    NodeAssert.deepStrictEqual(childrenAfterReplay, child);
    NodeAssert.equal(invocations(), before);
  });
});

const checkRunRequiringSend = Effect.fn("ThreadRoutingProof.checkRunRequiringSend")(function* (
  invocations: () => number,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const domains = yield* DomainStore.DomainStore;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  yield* settings.updateSettings({
    projectSettingsOverrides: {
      [projectId]: { providerInstances: { [providerInstanceId]: { enabled: true } } },
    },
  });
  const id = ThreadId.make("thread-routing-proof:approval-run-requiring-send");
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`${id}:create`),
    threadId: id,
    projectId,
    createdBy: "user",
    creationSource: "web",
    title: "Run-requiring send approval",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    policySelection: binding,
  });
  const input = {
    projectId,
    threadId: id,
    commandId: CommandId.make(`${id}:propose`),
    messageId: MessageId.make(`${id}:message`),
    text: "test-approval",
    attachments: [],
    mode: "auto",
    createdBy: "agent",
    creationSource: "server",
  } as const satisfies ThreadManagementService.ThreadManagementSendInput;
  const before = invocations();
  const refused = yield* threads.sendToThread(input).pipe(Effect.flip);
  const scope = { environmentId, projectId, threadId: id };
  const approvals = yield* orchestrator.listThreadPolicyApprovals({ scope }, policyScopes);
  const projection = yield* orchestrator.getThreadProjection(id);
  const state = yield* domains.inspect({ ...domainIdentity, scope });
  const effects = yield* outbox.listByCommandId(input.commandId);
  const hasReceipt = yield* threads.hasReceipt(input.commandId);
  yield* assert("run-requiring-send-refuses-proposals-before-commit", () => {
    NodeAssert.equal(refused._tag, "ThreadPolicyRefusal");
    if (refused._tag === "ThreadPolicyRefusal")
      NodeAssert.equal(refused.reason, "invalid-decision");
    NodeAssert.deepStrictEqual(approvals, []);
    NodeAssert.equal(projection.messages.length, 0);
    NodeAssert.equal(projection.runs.length, 0);
    NodeAssert.equal(projection.subagents.length, 0);
    NodeAssert.equal(state, null);
    NodeAssert.deepStrictEqual(effects, []);
    NodeAssert.equal(hasReceipt, false);
    NodeAssert.equal(invocations(), before + 1);
  });
  const accepted = yield* threads.sendToThread({
    ...input,
    commandId: CommandId.make(`${id}:ordinary-send`),
    messageId: MessageId.make(`${id}:ordinary-message`),
    text: "An ordinary direct send still works.",
  });
  yield* assert("run-requiring-send-retains-ordinary-routing", () => {
    NodeAssert.equal(accepted.delivery, "started");
    NodeAssert.equal(accepted.message.id, `${id}:ordinary-message`);
    NodeAssert.equal(accepted.run.status, "starting");
    NodeAssert.equal(invocations(), before + 2);
  });
});

export const checkThreadRoutingRuntime = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-routing-proof-" });
  const filename = path.join(directory, "state.sqlite");
  const stopReached = yield* Deferred.make<void>();
  const deliverStop = yield* Deferred.make<void>();
  const provider = yield* makeControlledProvider(providerInstanceId, {
    beforeGeneric: Deferred.succeed(stopReached, undefined).pipe(
      Effect.andThen(Deferred.await(deliverStop)),
    ),
  });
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
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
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
    yield* seed(directory);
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
    const parentRun = parent.runs[0];
    if (parentRun === undefined)
      return yield* new ThreadRoutingProofError({
        stage: "parent-run",
        cause: "Missing parent run.",
      });
    yield* worker.drain();
    const active = yield* awaitActiveTurn(task.childThreadId, initialRun.id);
    const activeParent = yield* awaitActiveTurn(threadId, parentRun.id);
    const interrupt = {
      ...enqueue,
      commandId: CommandId.make("thread-routing-proof:interrupt-initial"),
      messageId: MessageId.make("thread-routing-proof:interrupt-initial"),
      text: "test-interrupt-initial",
    } as const satisfies OrchestrationV2Command;
    const interrupted = yield* orchestrator.dispatch(interrupt);
    const effects = yield* outbox.listByCommandId(interrupt.commandId);
    const exact = effects.filter(
      (effect) => effect.request.type === "provider-turn.interrupt-exact",
    );
    if (exact.length !== 1 || exact[0]?.request.type !== "provider-turn.interrupt-exact")
      return yield* new ThreadRoutingProofError({
        stage: "committed-exact-interrupt",
        cause: "Missing unique interrupt.",
      });
    const target = exact[0].request.target;
    const committedChild = yield* orchestrator.getThreadProjection(task.childThreadId);
    const interruptState = yield* domains.inspect(domainIdentity);
    const interruptObservations = yield* domains.readCommitted(domainIdentity);
    const callsBeforeDelivery = yield* Ref.get(provider.exactCalls);
    yield* assert("emitted-hook-captures-original-active-attempt", () => {
      NodeAssert.equal(target.runId, initialRun.id);
      NodeAssert.equal(target.attemptId, active.run.activeAttemptId);
      NodeAssert.equal(target.providerTurnId, active.turn.id);
      NodeAssert.equal(target.providerThreadId, active.turn.providerThreadId);
      NodeAssert.equal(target.nativeTurnId, active.turn.nativeTurnRef?.nativeId);
      NodeAssert.equal(target.sourceCommandId, interrupt.commandId);
      NodeAssert.deepStrictEqual(target.policyWork, initialRun.policyWork);
      NodeAssert.equal(exact[0]?.status, "pending");
      NodeAssert.deepStrictEqual(callsBeforeDelivery, []);
      NodeAssert.deepStrictEqual(
        committedChild.runs.find((run) => run.id === userRun.id),
        userRun,
      );
      NodeAssert.deepStrictEqual(interruptState?.state, { routed: 4 });
      NodeAssert.equal(interruptObservations.at(-1)?.coreSequence, interrupted.sequence);
    });
    yield* worker.drain();
    yield* awaitRunStatus(task.childThreadId, initialRun.id, "interrupted");
    yield* worker.drain();
    yield* awaitRunStatus(task.childThreadId, userRun.id, "starting");
    yield* worker.drain();
    const activeUser = yield* awaitActiveTurn(task.childThreadId, userRun.id);
    const replayInterrupt = yield* orchestrator.dispatch(interrupt);
    yield* worker.drain();
    const calls = yield* Ref.get(provider.exactCalls);
    const genericBeforeStop = yield* Ref.get(provider.genericCalls);
    const deliveredChild = yield* orchestrator.getThreadProjection(task.childThreadId);
    const deliveredEffects = yield* outbox.listByCommandId(interrupt.commandId);
    yield* assert("worker-delivers-once-and-user-execution-continues", () => {
      NodeAssert.equal(calls.length, 1);
      NodeAssert.equal(calls[0]?.runId, initialRun.id);
      NodeAssert.equal(calls[0]?.attemptId, target.attemptId);
      NodeAssert.equal(calls[0]?.providerTurnId, target.providerTurnId);
      NodeAssert.equal(calls[0]?.nativeTurnId, target.nativeTurnId);
      NodeAssert.deepStrictEqual(genericBeforeStop, []);
      NodeAssert.equal(
        deliveredChild.runs.find((run) => run.id === initialRun.id)?.status,
        "interrupted",
      );
      NodeAssert.equal(activeUser.run.status, "running");
      NodeAssert.equal(activeUser.run.policyWork, undefined);
      NodeAssert.notEqual(activeUser.run.queueHeld, true);
      NodeAssert.equal(replayInterrupt.replayed, true);
      NodeAssert.equal(replayInterrupt.sequence, interrupted.sequence);
      NodeAssert.equal(deliveredEffects.length, effects.length);
      NodeAssert.equal(
        deliveredEffects.find((effect) => effect.id === exact[0]?.id)?.status,
        "succeeded",
      );
    });
    const stop = {
      type: "thread.stop",
      commandId: CommandId.make("thread-routing-proof:live-stop"),
      threadId,
    } as const satisfies OrchestrationV2Command;
    yield* orchestrator.dispatch(stop);
    const stopping = yield* worker.drain().pipe(Effect.forkScoped);
    yield* Deferred.await(stopReached);
    const lateUserMessageId = MessageId.make("thread-routing-proof:late-child-user");
    yield* orchestrator.dispatch({
      ...message,
      commandId: CommandId.make("thread-routing-proof:late-child-user"),
      messageId: lateUserMessageId,
      threadId: task.childThreadId,
      text: "Keep this user request accepted after parent Stop.",
      dispatchMode: { type: "queue_after_active" },
    });
    const beforeCleanup = yield* orchestrator.getThreadProjection(task.childThreadId);
    const lateUserRun = beforeCleanup.runs.find((run) => run.userMessageId === lateUserMessageId);
    if (lateUserRun === undefined)
      return yield* new ThreadRoutingProofError({
        stage: "late-user-run",
        cause: "Missing late user run.",
      });
    yield* Deferred.succeed(deliverStop, undefined);
    yield* Fiber.join(stopping);
    const afterCleanup = yield* orchestrator.getThreadProjection(task.childThreadId);
    const stopEffects = yield* outbox.listByCommandId(stop.commandId);
    const genericAfterStop = yield* Ref.get(provider.genericCalls);
    const exactAfterStop = yield* Ref.get(provider.exactCalls);
    yield* assert("delayed-parent-stop-cleans-only-owned-executions", () => {
      NodeAssert.equal(
        stopEffects.find((effect) => effect.request.type === "delegated-tasks.stop")?.status,
        "succeeded",
      );
      NodeAssert.deepStrictEqual(
        afterCleanup.runs.find((run) => run.id === userRun.id),
        beforeCleanup.runs.find((run) => run.id === userRun.id),
      );
      NodeAssert.deepStrictEqual(
        afterCleanup.runs.find((run) => run.id === lateUserRun.id),
        lateUserRun,
      );
      NodeAssert.equal(lateUserRun.status, "queued");
      NodeAssert.equal(lateUserRun.policyWork, undefined);
      NodeAssert.notEqual(lateUserRun.queueHeld, true);
      NodeAssert.equal(genericAfterStop.length, 1);
      NodeAssert.equal(genericAfterStop[0]?.providerTurnId, activeParent.turn.id);
      NodeAssert.equal(exactAfterStop.length, 1);
    });
    const invocations = () => remote?.routingInvocations() ?? -1;
    yield* checkRunRequiringSend(invocations);
    const acceptedReview = yield* proposeReview("accept", invocations);
    // A presentation write advances core revisions without changing approval admission.
    yield* orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("thread-routing-proof:approval-title"),
      threadId: acceptedReview.scope.threadId,
      title: "A renamed pending review",
    });
    yield* approveReview(acceptedReview, invocations);
    const restoredReview = yield* proposeReview("restore", invocations);
    const declinedReview = yield* proposeReview("decline", invocations);
    const stoppedReview = yield* proposeReview("stop", invocations);
    return {
      childThreadId: task.childThreadId,
      initialRunId: initialRun.id,
      initialWork: initialRun.policyWork,
      policyRunId: policyRun.id,
      policyWork: policyRun.policyWork,
      userRunId: userRun.id,
      lateUserRunId: lateUserRun.id,
      enqueue,
      cancel,
      interrupt,
      stop,
      restoredReview,
      declinedReview,
      stoppedReview,
    };
  }).pipe(
    Effect.provide(Layer.fresh(runtimeLayer(filename, release, loader, provider.layer))),
    Effect.scoped,
  );

  yield* Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const domains = yield* DomainStore.DomainStore;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const policy = yield* orchestrator.getThreadPolicy({ threadId });
    const parent = yield* orchestrator.getThreadProjection(threadId);
    const child = yield* orchestrator.getThreadProjection(owned.childThreadId);
    const replay = yield* orchestrator.dispatch(message);
    const enqueueReplay = yield* orchestrator.dispatch(owned.enqueue);
    const cancelReplay = yield* orchestrator.dispatch(owned.cancel);
    const interruptReplay = yield* orchestrator.dispatch(owned.interrupt);
    const liveStopReplay = yield* orchestrator.dispatch(owned.stop);
    const stopped = yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("thread-routing-proof:stop"),
      threadId,
    });
    const state = yield* domains.inspect(domainIdentity);
    yield* worker.drain();
    const afterStop = yield* orchestrator.getThreadProjection(owned.childThreadId);
    const stopEffects = yield* outbox.listByCommandId(CommandId.make("thread-routing-proof:stop"));
    yield* assert("missing-code-keeps-reads-replay-and-stop", () => {
      NodeAssert.deepStrictEqual(policy.availability, { available: false, reason: "unavailable" });
      NodeAssert.equal(parent.subagents[0]?.childThreadId, child.thread.id);
      NodeAssert.equal(replay.replayed, true);
      NodeAssert.equal(enqueueReplay.replayed, true);
      NodeAssert.equal(cancelReplay.replayed, true);
      NodeAssert.equal(interruptReplay.replayed, true);
      NodeAssert.equal(liveStopReplay.replayed, true);
      NodeAssert.deepStrictEqual(
        child.runs.find((run) => run.id === owned.initialRunId)?.policyWork,
        owned.initialWork,
      );
      NodeAssert.deepStrictEqual(
        child.runs.find((run) => run.id === owned.policyRunId)?.policyWork,
        owned.policyWork,
      );
      NodeAssert.equal(child.runs.find((run) => run.id === owned.policyRunId)?.status, "cancelled");
      NodeAssert.equal(child.runs.find((run) => run.id === owned.userRunId)?.status, "running");
      NodeAssert.equal(child.runs.find((run) => run.id === owned.lateUserRunId)?.status, "queued");
      NodeAssert.deepStrictEqual(afterStop.runs, child.runs);
      NodeAssert.equal(
        stopEffects.find((effect) => effect.request.type === "delegated-tasks.stop")?.status,
        "succeeded",
      );
      NodeAssert.notEqual(stopped.replayed, true);
      NodeAssert.deepStrictEqual(state?.state, { routed: 4 });
    });
    const parked = yield* orchestrator
      .respondThreadPolicyApproval(owned.restoredReview.response, policyScopes, approvalPrincipal)
      .pipe(Effect.flip);
    const pending = yield* orchestrator.listThreadPolicyApprovals(
      { scope: owned.restoredReview.scope },
      policyScopes,
    );
    const decline = { ...owned.declinedReview.response, decision: "decline" } as const;
    const declined = yield* orchestrator.respondThreadPolicyApproval(
      decline,
      policyScopes,
      approvalPrincipal,
    );
    const declineReplay = yield* orchestrator.recoverThreadPolicyApproval(
      decline,
      policyScopes,
      approvalPrincipal,
    );
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("thread-routing-proof:cancel-pending-review"),
      threadId: owned.stoppedReview.scope.threadId,
    });
    const cancelled = yield* orchestrator.listThreadPolicyApprovals(
      { scope: owned.stoppedReview.scope },
      policyScopes,
    );
    for (const review of [owned.restoredReview, owned.declinedReview, owned.stoppedReview]) {
      const projection = yield* orchestrator.getThreadProjection(review.scope.threadId);
      const domain = yield* domains.inspect({ ...domainIdentity, scope: review.scope });
      const effects = yield* outbox.listByCommandId(review.source.commandId);
      yield* assert("missing-code-proposals-never-create-work", () => {
        NodeAssert.equal(projection.messages.length, 0);
        NodeAssert.equal(projection.runs.length, 0);
        NodeAssert.equal(projection.subagents.length, 0);
        NodeAssert.equal(domain, null);
        NodeAssert.deepStrictEqual(effects, []);
      });
    }
    yield* assert("missing-code-parks-approval-and-retains-decline-and-stop", () => {
      NodeAssert.equal(parked._tag, "ThreadPolicyOperationError");
      NodeAssert.equal(parked.code, "refused");
      NodeAssert.equal(parked.refusal?.reason, "unavailable");
      NodeAssert.deepStrictEqual(pending, [owned.restoredReview.proposal]);
      NodeAssert.equal(declined.approval.status, "declined");
      NodeAssert.deepStrictEqual(declineReplay, { status: "committed", ...declined });
      NodeAssert.equal(cancelled[0]?.status, "cancelled");
    });
  }).pipe(
    Effect.provide(
      Layer.fresh(
        runtimeLayer(
          filename,
          release,
          async () => {
            throw new Error("The proof intentionally makes routing code unavailable.");
          },
          provider.layer,
        ),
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
      NodeAssert.deepStrictEqual(state?.state, { routed: 4 });
    });
    yield* approveReview(owned.restoredReview, () => remote?.routingInvocations() ?? -1);
  }).pipe(
    Effect.provide(Layer.fresh(runtimeLayer(filename, release, loader, provider.layer))),
    Effect.scoped,
  );

  yield* Console.log(
    "Emitted format 13 routing artifact: shared public SDK/Effect identity; inert pending approval with 24-hour host expiry; atomic captured-plan approval and receipt recovery without rerunning its callback; irrelevant title changes; run-requiring send surfaces refusing proposals before commit while preserving ordinary routing; pending approval, decline and Stop with missing code; restored-code approval across reopened SQLite; and existing original execution ownership, exact enqueue/cancel/interruption, and delayed parent Stop isolation passed. Effect delivery used explicit drains and persisted events; the continuation daemon stayed disabled. No live provider or model call was made.",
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
