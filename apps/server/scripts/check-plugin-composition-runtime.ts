#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  BUILTIN_CHAT_POLICY_BINDING,
  CommandId,
  MessageId,
  ThreadId,
  type OrchestrationV2Command,
  type RunId,
  type ThreadPolicyApprovalRespondRequest,
  type ThreadPolicyBinding,
} from "@t3tools/contracts";
import { FeatureDomainPlan } from "@t3tools/plugin-api/feature-domain";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import {
  FeatureThreadContinuationInput,
  FeatureThreadRoutingInput,
} from "@t3tools/plugin-api/feature-thread-policy";
import {
  threadContinuationDomain,
  threadContinuationIdentity,
  threadContinuationRelease,
} from "@t3tools/plugin-thread-context/thread-continuation-metadata";
import {
  threadRoutingDeclaration,
  threadRoutingDomain,
  threadRoutingIdentity,
  threadRoutingRelease,
} from "@t3tools/plugin-thread-context/thread-routing-metadata";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  acquireThreadContinuationArtifacts,
  acquireThreadRoutingArtifacts,
} from "../../../packages/plugin-thread-context/scripts/artifacts.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ThreadPolicyContinuationWorker from "../src/orchestration-v2/ThreadPolicyContinuationWorker.ts";
import * as DomainStore from "../src/plugins/DomainStore.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as ThreadPolicyContinuationStore from "../src/plugins/ThreadPolicyContinuationStore.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";
import {
  PluginPolicyProofError,
  approvalScopes,
  assert,
  environmentId,
  modelSelection,
  projectId,
  runtimeLayer,
  seedProject,
  seedThread,
  settleRun,
} from "./plugin-policy-proof.ts";

const principal = "composition-proof-user";
const loadOrders = ["forward", "reverse"] as const;
const outcomeCodec = Schema.fromJsonString(Schema.Unknown);
const decodeOutcome = Schema.decodeUnknownEffect(outcomeCodec);
const encodeOutcome = Schema.encodeEffect(outcomeCodec);
const scopeFor = (threadId: ThreadId) => ({ environmentId, projectId, threadId });
const routingBinding: ThreadPolicyBinding = {
  kind: {
    pluginId: threadRoutingIdentity.pluginId,
    localId: threadRoutingDeclaration.localId,
    contractVersion: threadRoutingDeclaration.contractVersion,
  },
  configVersion: 1,
  config: { delegate: true },
  revision: 1,
};
const routingDomainFor = (threadId: ThreadId) => ({
  pluginId: threadRoutingIdentity.pluginId,
  domainId: threadRoutingDomain.localId,
  scope: scopeFor(threadId),
});
const continuationDomainFor = (threadId: ThreadId) => ({
  pluginId: threadContinuationIdentity.pluginId,
  domainId: threadContinuationDomain.localId,
  scope: scopeFor(threadId),
});

type RoutingRemote = typeof import("@t3tools/plugin-thread-context/thread-routing-server");
type ContinuationRemote =
  typeof import("@t3tools/plugin-thread-context/thread-continuation-server");

function makeLoader() {
  let routing: RoutingRemote | undefined;
  let continuation: ContinuationRemote | undefined;
  const loader: FeatureRuntime.FeatureRemoteLoader = async (selected) => {
    const loaded = await loadNodePluginArtifact(
      {
        pluginId: selected.pluginId,
        releaseId: selected.releaseId,
        artifact: selected.artifacts.node,
      },
      featureNodeShares,
    );
    if (selected.pluginId === threadRoutingIdentity.pluginId) routing = loaded as RoutingRemote;
    if (selected.pluginId === threadContinuationIdentity.pluginId)
      continuation = loaded as ContinuationRemote;
    return loaded;
  };
  const counters = () => ({
    routing: routing?.routingInvocations() ?? 0,
    continuationRouting: continuation?.policyInvocations().routing ?? 0,
    continuation: continuation?.policyInvocations().continuation ?? 0,
  });
  return { loader, counters, routing: () => routing, continuation: () => continuation };
}

const createThread = Effect.fn("PluginCompositionProof.createThread")(function* (
  threadId: ThreadId,
  policySelection?: ThreadPolicyBinding,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`${threadId}:create`),
    threadId,
    projectId,
    title: "Independent plugin composition",
    createdBy: "user",
    creationSource: "web",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    ...(policySelection === undefined ? {} : { policySelection }),
  });
});

const send = (threadId: ThreadId, key: string, text: string) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make(`${threadId}:${key}`),
    threadId,
    messageId: MessageId.make(`${threadId}:${key}:message`),
    text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  }) as const satisfies OrchestrationV2Command;

const proposeRouting = Effect.fn("PluginCompositionProof.proposeRouting")(function* (
  name: string,
  counters: ReturnType<typeof makeLoader>["counters"],
) {
  const threadId = ThreadId.make(`plugin-composition:routing:${name}`);
  yield* createThread(threadId, routingBinding);
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const domains = yield* DomainStore.DomainStore;
  const source = send(threadId, "propose", "test-approval");
  const before = counters();
  const receipt = yield* orchestrator.dispatch(source);
  const approvals = yield* orchestrator.listThreadPolicyApprovals(
    { scope: scopeFor(threadId) },
    approvalScopes,
  );
  const proposal = approvals[0];
  if (proposal === undefined)
    return yield* new PluginPolicyProofError({
      stage: "routing-proposal",
      cause: "Missing proposal.",
    });
  const projection = yield* orchestrator.getThreadProjection(threadId);
  const state = yield* domains.inspect(routingDomainFor(threadId));
  const otherState = yield* domains.inspect(continuationDomainFor(threadId));
  const replay = yield* orchestrator.dispatch(source);
  yield* assert("routing-proposal-is-inert-and-does-not-invoke-the-other-plugin", () => {
    NodeAssert.equal(approvals.length, 1);
    NodeAssert.equal(proposal.status, "pending");
    NodeAssert.deepStrictEqual(proposal.binding, routingBinding);
    NodeAssert.equal(projection.messages.length, 0);
    NodeAssert.equal(projection.runs.length, 0);
    NodeAssert.equal(projection.subagents.length, 0);
    NodeAssert.equal(state, null);
    NodeAssert.equal(otherState, null);
    NodeAssert.equal(replay.replayed, true);
    NodeAssert.equal(replay.sequence, receipt.sequence);
    NodeAssert.deepStrictEqual(counters(), { ...before, routing: before.routing + 1 });
  });
  const response = {
    scope: scopeFor(threadId),
    proposalId: proposal.id,
    commandId: CommandId.make(`${threadId}:respond`),
    digest: proposal.digest,
    decision: "approve",
  } as const satisfies ThreadPolicyApprovalRespondRequest;
  return { threadId, source, proposal, response };
});

const approveRouting = Effect.fn("PluginCompositionProof.approveRouting")(function* (
  request: Effect.Success<ReturnType<typeof proposeRouting>>,
  counters: ReturnType<typeof makeLoader>["counters"],
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const domains = yield* DomainStore.DomainStore;
  const before = counters();
  const accepted = yield* orchestrator.respondThreadPolicyApproval(
    request.response,
    approvalScopes,
    principal,
  );
  const replay = yield* orchestrator.respondThreadPolicyApproval(
    request.response,
    approvalScopes,
    principal,
  );
  const recovered = yield* orchestrator.recoverThreadPolicyApproval(
    request.response,
    approvalScopes,
    principal,
  );
  const parent = yield* orchestrator.getThreadProjection(request.threadId);
  const task = parent.subagents[0];
  if (task?.childThreadId == null)
    return yield* new PluginPolicyProofError({ stage: "routing-child", cause: "Missing child." });
  const child = yield* orchestrator.getThreadProjection(task.childThreadId);
  const state = yield* domains.inspect(routingDomainFor(request.threadId));
  const otherState = yield* domains.inspect(continuationDomainFor(request.threadId));
  yield* assert("routing-approval-creates-one-owned-child-without-repeating-either-plugin", () => {
    NodeAssert.equal(accepted.approval.status, "approved");
    NodeAssert.deepStrictEqual(replay, accepted);
    NodeAssert.deepStrictEqual(recovered, { status: "committed", ...accepted });
    NodeAssert.equal(parent.messages.length, 1);
    NodeAssert.equal(parent.runs.length, 1);
    NodeAssert.equal(parent.subagents.length, 1);
    NodeAssert.equal(child.runs.length, 1);
    NodeAssert.equal(child.runs[0]?.policyWork?.commandId, request.source.commandId);
    NodeAssert.equal(child.runs[0]?.policyWork?.origin, "create");
    NodeAssert.deepStrictEqual(child.thread.policyBinding, BUILTIN_CHAT_POLICY_BINDING);
    NodeAssert.deepStrictEqual(state?.state, { routed: 1 });
    NodeAssert.equal(otherState, null);
    NodeAssert.deepStrictEqual(counters(), before);
  });
  return {
    proposalId: accepted.approval.id,
    parentRunId: parent.runs[0]?.id,
    childThreadId: task.childThreadId,
    childRunId: child.runs[0]?.id,
    state: state?.state,
  };
});

const proposeContinuation = Effect.fn("PluginCompositionProof.proposeContinuation")(function* (
  threadId: ThreadId,
  runId: RunId,
  counters: ReturnType<typeof makeLoader>["counters"],
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const ledger = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
  const domains = yield* DomainStore.DomainStore;
  yield* settleRun(threadId, runId);
  const observation = yield* ledger.findByRun(threadId, runId);
  if (observation === null)
    return yield* new PluginPolicyProofError({
      stage: "continuation-source",
      cause: "Missing observation.",
    });
  const claim = yield* ledger.claim({
    observationId: observation.observation.observationId,
    workerId: "composition",
  });
  if (claim === null)
    return yield* new PluginPolicyProofError({
      stage: "continuation-claim",
      cause: "Missing claim.",
    });
  const before = counters();
  const beforeState = yield* domains.inspect(continuationDomainFor(threadId));
  yield* orchestrator.processThreadContinuation(claim);
  const proposals = yield* orchestrator.listThreadPolicyApprovals(
    { scope: scopeFor(threadId) },
    approvalScopes,
  );
  const proposal = proposals.find((entry) => entry.sourceCommandId === observation.commandId);
  if (proposal === undefined)
    return yield* new PluginPolicyProofError({
      stage: "continuation-proposal",
      cause: "Missing proposal.",
    });
  const captured = yield* ledger.get(observation.observation.observationId);
  const afterState = yield* domains.inspect(continuationDomainFor(threadId));
  const projection = yield* orchestrator.getThreadProjection(threadId);
  yield* assert("continuation-approval-is-inert-and-isolated-from-routing-plugin", () => {
    NodeAssert.equal(proposal.status, "pending");
    NodeAssert.equal(captured?.receipt?.outcome, "approval");
    NodeAssert.equal(projection.messages.length, 1);
    NodeAssert.equal(projection.runs.length, 1);
    NodeAssert.equal(projection.subagents.length, 0);
    NodeAssert.deepStrictEqual(afterState, beforeState);
    NodeAssert.deepStrictEqual(counters(), { ...before, continuation: before.continuation + 1 });
  });
  const response = {
    scope: scopeFor(threadId),
    proposalId: proposal.id,
    commandId: CommandId.make(`${threadId}:respond`),
    digest: proposal.digest,
    decision: "approve",
  } as const satisfies ThreadPolicyApprovalRespondRequest;
  return { threadId, runId, observation, response };
});

const checkOrder = Effect.fn("PluginCompositionProof.checkOrder")(function* (
  filename: string,
  releases: ReadonlyArray<FeaturePluginRelease>,
) {
  const remotes = makeLoader();
  const continuationId = ThreadId.make("plugin-composition:continuation");
  const lateId = ThreadId.make("plugin-composition:late");
  const ordinaryId = ThreadId.make("plugin-composition:ordinary");
  const initial = yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const domains = yield* DomainStore.DomainStore;
    const before = remotes.counters();
    yield* assert("independent-emitted-remotes-share-public-host-identities", () => {
      NodeAssert.equal(runtime.catalog.length, 2);
      NodeAssert.equal(
        runtime.catalog.every((entry) => entry.available),
        true,
      );
      NodeAssert.equal(
        remotes.routing()?.runtimeIdentity.FeatureThreadRoutingInput,
        FeatureThreadRoutingInput,
      );
      NodeAssert.equal(
        remotes.continuation()?.runtimeIdentity.FeatureThreadContinuationInput,
        FeatureThreadContinuationInput,
      );
      NodeAssert.equal(remotes.routing()?.runtimeIdentity.FeatureDomainPlan, FeatureDomainPlan);
      NodeAssert.equal(
        remotes.continuation()?.runtimeIdentity.FeatureDomainPlan,
        FeatureDomainPlan,
      );
      NodeAssert.equal(remotes.routing()?.runtimeIdentity.effectGen, Effect.gen);
      NodeAssert.equal(remotes.continuation()?.runtimeIdentity.effectGen, Effect.gen);
    });
    yield* seedProject;
    yield* createThread(ordinaryId);
    yield* orchestrator.dispatch(send(ordinaryId, "send", "Ordinary chat remains independent."));
    const ordinary = yield* orchestrator.getThreadProjection(ordinaryId);
    yield* assert("ordinary-chat-does-not-adopt-installed-policies", () => {
      NodeAssert.deepStrictEqual(ordinary.thread.policyBinding, BUILTIN_CHAT_POLICY_BINDING);
      NodeAssert.equal(ordinary.runs.length, 1);
      NodeAssert.deepStrictEqual(remotes.counters(), before);
    });
    const approvedRequest = yield* proposeRouting("approved", remotes.counters);
    const approved = yield* approveRouting(approvedRequest, remotes.counters);
    const declined = yield* proposeRouting("declined", remotes.counters);
    const beforeDecline = remotes.counters();
    const declinedResult = yield* orchestrator.respondThreadPolicyApproval(
      { ...declined.response, decision: "decline" },
      approvalScopes,
      principal,
    );
    const declinedProjection = yield* orchestrator.getThreadProjection(declined.threadId);
    const declinedState = yield* domains.inspect(routingDomainFor(declined.threadId));
    yield* assert("declining-one-plugin-proposal-creates-no-work-in-either-plugin", () => {
      NodeAssert.equal(declinedResult.approval.status, "declined");
      NodeAssert.equal(declinedProjection.messages.length, 0);
      NodeAssert.equal(declinedProjection.runs.length, 0);
      NodeAssert.equal(declinedProjection.subagents.length, 0);
      NodeAssert.equal(declinedState, null);
      NodeAssert.deepStrictEqual(remotes.counters(), beforeDecline);
    });
    const stopped = yield* proposeRouting("stopped", remotes.counters);
    const restored = yield* proposeRouting("restored", remotes.counters);
    const runId = yield* seedThread(continuationId, true);
    const continuation = yield* proposeContinuation(continuationId, runId, remotes.counters);
    const lateRunId = yield* seedThread(lateId, true);
    return {
      approved,
      approvedRequest,
      stopped,
      restored,
      continuation,
      lateRunId,
      catalog: runtime.catalog
        .map(({ pluginId, releaseId, available }) => ({ pluginId, releaseId, available }))
        .sort((a, b) => a.pluginId.localeCompare(b.pluginId)),
    };
  }).pipe(
    Effect.provide(Layer.fresh(runtimeLayer(filename, releases, remotes.loader))),
    Effect.scoped,
  );

  const withoutRouting: FeatureRuntime.FeatureRemoteLoader = (selected) => {
    if (selected.pluginId === threadRoutingIdentity.pluginId)
      return Promise.reject(
        new Error("The composition proof intentionally removes the routing artifact."),
      );
    return remotes.loader(selected);
  };
  const continued = yield* Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const ledger = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
    const domains = yield* DomainStore.DomainStore;
    const before = remotes.counters();
    const missing = yield* orchestrator.getThreadPolicy({ threadId: initial.restored.threadId });
    const present = yield* orchestrator.getThreadPolicy({ threadId: continuationId });
    const refused = yield* orchestrator
      .respondThreadPolicyApproval(initial.restored.response, approvalScopes, principal)
      .pipe(Effect.flip);
    const pending = yield* orchestrator.listThreadPolicyApprovals(
      { scope: initial.restored.response.scope },
      approvalScopes,
    );
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("composition:stop-missing"),
      threadId: initial.stopped.threadId,
    });
    const stopped = yield* orchestrator.respondThreadPolicyApproval(
      initial.stopped.response,
      approvalScopes,
      principal,
    );
    const accepted = yield* orchestrator.respondThreadPolicyApproval(
      initial.continuation.response,
      approvalScopes,
      principal,
    );
    const replay = yield* orchestrator.respondThreadPolicyApproval(
      initial.continuation.response,
      approvalScopes,
      principal,
    );
    const recovered = yield* orchestrator.recoverThreadPolicyApproval(
      initial.continuation.response,
      approvalScopes,
      principal,
    );
    const source = yield* ledger.get(initial.continuation.observation.observation.observationId);
    const projection = yield* orchestrator.getThreadProjection(continuationId);
    const state = yield* domains.inspect(continuationDomainFor(continuationId));
    yield* assert("one-missing-plugin-does-not-disable-other-policy-or-host-stop", () => {
      NodeAssert.deepStrictEqual(missing.availability, { available: false, reason: "unavailable" });
      NodeAssert.deepStrictEqual(missing.binding, routingBinding);
      NodeAssert.deepStrictEqual(
        missing.history.entries.map((entry) => entry.binding),
        [routingBinding],
      );
      NodeAssert.equal(present.availability.available, true);
      NodeAssert.equal(refused.code, "refused");
      NodeAssert.equal(refused.refusal?.reason, "unavailable");
      NodeAssert.equal(pending[0]?.status, "pending");
      NodeAssert.equal(stopped.approval.status, "cancelled");
      NodeAssert.equal(accepted.approval.status, "approved");
      NodeAssert.deepStrictEqual(replay, accepted);
      NodeAssert.deepStrictEqual(recovered, { status: "committed", ...accepted });
      NodeAssert.equal(source?.receipt?.outcome, "continue");
      NodeAssert.equal(projection.runs.length, 2);
      NodeAssert.equal(projection.messages.length, 2);
      NodeAssert.equal(
        projection.messages[1]?.text,
        "Review the previous result and complete the next step: The controlled fixture step is complete.",
      );
      NodeAssert.deepStrictEqual(state?.state, { routed: 1, continued: 1, completed: 0 });
      NodeAssert.deepStrictEqual(remotes.counters(), before);
    });
    const followupRunId = source?.receipt?.followupRunId;
    if (followupRunId === undefined)
      return yield* new PluginPolicyProofError({
        stage: "continuation-followup",
        cause: "Missing followup.",
      });
    yield* settleRun(continuationId, followupRunId);
    const next = yield* ledger.findByRun(continuationId, followupRunId);
    yield* assert("continuation-retains-its-own-lineage-with-other-plugin-missing", () => {
      NodeAssert.equal(next?.observation.lineage.originRunId, initial.continuation.runId);
      NodeAssert.equal(next?.observation.lineage.depth, 1);
      NodeAssert.equal(next?.observation.lineage.maxContinuations, 2);
    });
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("composition:stop-late"),
      threadId: lateId,
    });
    yield* settleRun(lateId, initial.lateRunId);
    // Stop the completed chain so the subsequent reopen has no unrelated runnable observation.
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("composition:stop-chain"),
      threadId: continuationId,
    });
    const scannedAfterStop =
      yield* ThreadPolicyContinuationWorker.processOnce("composition-after-stop");
    const late = yield* orchestrator.getThreadProjection(lateId);
    const lateApprovals = yield* orchestrator.listThreadPolicyApprovals(
      { scope: scopeFor(lateId) },
      approvalScopes,
    );
    yield* assert("late-terminal-event-after-stop-cannot-create-new-continuation", () => {
      NodeAssert.equal(scannedAfterStop, 0);
      NodeAssert.equal(late.runs.length, 1);
      NodeAssert.equal(late.messages.length, 1);
      NodeAssert.deepStrictEqual(lateApprovals, []);
      NodeAssert.deepStrictEqual(remotes.counters(), before);
    });
    return { followupRunId, state: state?.state };
  }).pipe(
    Effect.provide(Layer.fresh(runtimeLayer(filename, releases, withoutRouting))),
    Effect.scoped,
  );

  const restored = yield* Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const domains = yield* DomainStore.DomainStore;
    const before = remotes.counters();
    const result = yield* approveRouting(initial.restored, remotes.counters);
    const old = yield* orchestrator.respondThreadPolicyApproval(
      initial.approvedRequest.response,
      approvalScopes,
      principal,
    );
    const stopped = yield* orchestrator.respondThreadPolicyApproval(
      initial.stopped.response,
      approvalScopes,
      principal,
    );
    const originalProjection = yield* orchestrator.getThreadProjection(
      initial.approvedRequest.threadId,
    );
    const originalChild = yield* orchestrator.getThreadProjection(initial.approved.childThreadId);
    const stoppedProjection = yield* orchestrator.getThreadProjection(initial.stopped.threadId);
    const stoppedState = yield* domains.inspect(routingDomainFor(initial.stopped.threadId));
    const scanned = yield* ThreadPolicyContinuationWorker.processOnce("composition-restored");
    yield* assert("restoration-preserves-decisions-and-cannot-resurrect-stopped-work", () => {
      NodeAssert.equal(old.approval.status, "approved");
      NodeAssert.equal(old.approval.id, initial.approved.proposalId);
      NodeAssert.deepStrictEqual(
        originalProjection.runs.map((run) => run.id),
        [initial.approved.parentRunId],
      );
      NodeAssert.deepStrictEqual(
        originalProjection.subagents.map((task) => task.childThreadId),
        [initial.approved.childThreadId],
      );
      NodeAssert.deepStrictEqual(
        originalChild.runs.map((run) => run.id),
        [initial.approved.childRunId],
      );
      NodeAssert.equal(stopped.approval.status, "cancelled");
      NodeAssert.equal(stoppedProjection.runs.length, 0);
      NodeAssert.equal(stoppedProjection.messages.length, 0);
      NodeAssert.equal(stoppedProjection.subagents.length, 0);
      NodeAssert.equal(stoppedState, null);
      NodeAssert.equal(scanned, 0);
      NodeAssert.deepStrictEqual(remotes.counters(), before);
    });
    return result;
  }).pipe(
    Effect.provide(Layer.fresh(runtimeLayer(filename, [...releases].reverse(), remotes.loader))),
    Effect.scoped,
  );
  return { catalog: initial.catalog, approved: initial.approved, continued, restored };
});

export const checkPluginCompositionRuntime = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugin-composition-proof-" });
  yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* seedProject;
    const threadId = ThreadId.make("plugin-composition:no-plugins");
    yield* createThread(threadId);
    yield* orchestrator.dispatch(
      send(threadId, "send", "The host works without optional plugins."),
    );
    const projection = yield* orchestrator.getThreadProjection(threadId);
    yield* assert("ordinary-host-remains-usable-with-no-selected-artifacts", () => {
      NodeAssert.deepStrictEqual(runtime.catalog, []);
      NodeAssert.deepStrictEqual(projection.thread.policyBinding, BUILTIN_CHAT_POLICY_BINDING);
      NodeAssert.equal(projection.messages.length, 1);
      NodeAssert.equal(projection.runs.length, 1);
      NodeAssert.equal(projection.subagents.length, 0);
    });
  }).pipe(
    Effect.provide(
      Layer.fresh(
        runtimeLayer(path.join(directory, "baseline.sqlite"), [], () =>
          Promise.reject(new Error("No artifact may be requested for the unextended baseline.")),
        ),
      ),
    ),
    Effect.scoped,
  );
  const routing = yield* acquireThreadRoutingArtifacts(0);
  const continuation = yield* acquireThreadContinuationArtifacts(0);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const executable = yield* HostProcess.ExecutablePath;
  const script = yield* path.fromFileUrl(new URL(import.meta.url));
  const runOrderProcess = Effect.fn("PluginCompositionProof.runOrderProcess")(function* (
    order: (typeof loadOrders)[number],
  ) {
    const result = path.join(directory, `${order}.json`);
    const child = yield* spawner.spawn(
      ChildProcess.make(
        executable,
        [
          script,
          "order",
          "--order",
          order,
          "--database",
          path.join(directory, `${order}.sqlite`),
          "--result",
          result,
          "--routing-entry",
          routing.entry,
          "--continuation-entry",
          continuation.entry,
        ],
        { stdout: "inherit", stderr: "inherit" },
      ),
    );
    const code = yield* child.exitCode;
    yield* assert(`fresh-${order}-process-completed`, () => NodeAssert.equal(code, 0));
    return yield* decodeOutcome(yield* fs.readFileString(result));
  }, Effect.scoped);
  const [forward, reverse] = yield* Effect.all([
    runOrderProcess(loadOrders[0]),
    runOrderProcess(loadOrders[1]),
  ]);
  yield* assert("release-selection-order-preserves-public-identities-and-durable-outcomes", () =>
    NodeAssert.deepStrictEqual(reverse, forward),
  );
  yield* Console.log(
    "Independent emitted routing and continuation artifacts in one host: public SDK/Effect identity, ordinary/custom binding isolation, inert approve/decline, exact receipt recovery, one missing plugin with the other still usable, host Stop and late-terminal fences, restoration, and equivalent durable identities/outcomes under reversed cold load order in fresh OS processes passed. Provider workers were disabled and terminal events were controlled fixtures; this proof makes no live-provider or abrupt-process-crash claim.",
  );
});

const orderCommand = Command.make(
  "order",
  {
    order: Flag.Literals("order", loadOrders),
    database: Flag.String("database"),
    result: Flag.String("result"),
    routingEntry: Flag.String("routing-entry"),
    continuationEntry: Flag.String("continuation-entry"),
  },
  Effect.fn("PluginCompositionProof.runOrder")(function* (input) {
    const fs = yield* FileSystem.FileSystem;
    const releases = [
      threadRoutingRelease(input.routingEntry),
      threadContinuationRelease(input.continuationEntry),
    ];
    const outcome = yield* checkOrder(
      input.database,
      input.order === "forward" ? releases : releases.reverse(),
    );
    yield* fs.writeFileString(input.result, yield* encodeOutcome(outcome));
  }),
);

const command = Command.make(
  "check-plugin-composition-runtime",
  {},
  () => checkPluginCompositionRuntime,
).pipe(Command.withSubcommands([orderCommand]));
if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer)),
    NodeRuntime.runMain,
  );
}
