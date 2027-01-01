#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ThreadPolicyApproval,
  isBuiltinChatPolicy,
  threadPolicyOf,
  type ThreadPolicyApprovalRespondRequest,
  type ThreadPolicySelection,
} from "@t3tools/contracts/threadPolicy";
import { FeatureDomainPlan } from "@t3tools/plugin-api/feature-domain";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";

import {
  compositionContinuationIdentity,
  compositionContinuationKind,
  compositionContinuationRelease,
  compositionDomain,
  compositionFollowUp,
  compositionRoutingIdentity,
  compositionRoutingKind,
  compositionRoutingRelease,
  compositionTask,
  decodeDecisions,
} from "../../../examples/plugin-thread-context/src/policyCompositionMetadata.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadPolicyContinuationWorker from "../src/orchestration-v2/ThreadPolicyContinuationWorker.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as DomainCommit from "../src/plugins/DomainCommit.ts";
import * as DomainStore from "../src/plugins/DomainStore.ts";
import * as FeatureHostLayers from "../src/plugins/FeatureHostLayers.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";
import * as NativeInputAccess from "../src/plugins/NativeInputAccess.ts";
import * as ThreadPolicyApprovalStore from "../src/plugins/ThreadPolicyApprovalStore.ts";
import * as ThreadPolicyContinuationStore from "../src/plugins/ThreadPolicyContinuationStore.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { serveInstalledNode } from "../src/plugins/installedNodeArtifacts.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";

type Role = "routing" | "continuation";
type Remote =
  | typeof import("../../../examples/plugin-thread-context/src/policyCompositionRoutingServer.ts")
  | typeof import("../../../examples/plugin-thread-context/src/policyCompositionContinuationServer.ts");

const plugins = {
  routing: {
    identity: compositionRoutingIdentity,
    kind: compositionRoutingKind,
    release: compositionRoutingRelease,
  },
  continuation: {
    identity: compositionContinuationIdentity,
    kind: compositionContinuationKind,
    release: compositionContinuationRelease,
  },
} as const;
const orders = {
  forward: ["routing", "continuation"],
  reverse: ["continuation", "routing"],
} as const satisfies Record<string, ReadonlyArray<Role>>;
type Order = keyof typeof orders;

const environmentId = EnvironmentId.make("composition-environment");
const projectId = ProjectId.make("composition-project");
const instanceId = ProviderInstanceId.make("offline");
const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
const principal = "composition-approver";
const scopeOf = (threadId: ThreadId) => ({ environmentId, projectId, threadId });
const selectionOf = (role: Role, requireApproval = true): ThreadPolicySelection => ({
  kind: {
    pluginId: plugins[role].identity.pluginId,
    localId: plugins[role].kind.localId,
    contractVersion: plugins[role].kind.contractVersion,
  },
  configVersion: 1,
  config: role === "routing" ? {} : { requireApproval },
});

/** One host's plugin code. Each built remote counts its own calls. */
function makeRemotes(missing?: Role) {
  const remotes = new Map<string, { readonly remote: Remote; readonly before: number }>();
  const load: FeatureRuntime.FeatureRemoteLoader = async (release) => {
    if (missing !== undefined && release.pluginId === plugins[missing].identity.pluginId)
      throw new Error("This check removed the plugin's code.");
    const remote = (await loadNodePluginArtifact(
      {
        pluginId: release.pluginId,
        releaseId: release.releaseId,
        artifact: release.artifacts.node,
      },
      featureNodeShares,
    )) as Remote;
    const { FeatureDomainPlan: sdkPlan, effectGen } = remote.runtimeIdentity;
    if (sdkPlan !== FeatureDomainPlan || effectGen !== Effect.gen) {
      const message = `${release.pluginId} does not share the host's plugin SDK and Effect.`;
      // The host reports any failed load only as an unavailable plugin.
      process.stderr.write(`${message}\n`);
      throw new Error(message);
    }
    remotes.set(release.pluginId, { remote, before: remote.runtimeIdentity.calls() });
    return remote;
  };
  const callsOf = (role: Role) => {
    const loaded = remotes.get(plugins[role].identity.pluginId);
    return loaded === undefined ? 0 : loaded.remote.runtimeIdentity.calls() - loaded.before;
  };
  const calls = () => ({ routing: callsOf("routing"), continuation: callsOf("continuation") });
  return { load, calls, loaded: () => [...remotes.keys()] };
}

const serveReleases = Effect.fn("PolicyComposition.serveReleases")(function* (
  roles: ReadonlyArray<Role>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const nodeFiles = new Map<string, Uint8Array>();
  for (const role of roles) {
    const root = yield* path.fromFileUrl(
      new URL(
        `../../../examples/plugin-thread-context/dist/policy-composition/${role}/`,
        import.meta.url,
      ),
    );
    for (const file of yield* fs.readDirectory(root, { recursive: true })) {
      const entry = path.join(root, file);
      if ((yield* fs.stat(entry)).type === "File")
        nodeFiles.set(`/${role}/${file.split(path.sep).join("/")}`, yield* fs.readFile(entry));
    }
  }
  return yield* serveInstalledNode<FeaturePluginRelease>({
    nodeFiles,
    selection: {
      format: 1,
      plugins: roles.map((role) => ({
        enabled: true,
        release: plugins[role].release(`/${role}/mf-manifest.json`),
      })),
    },
  });
});

type Selection = Effect.Success<ReturnType<typeof serveReleases>>;

/** The production commit hooks and plugin loader around one SQLite file. Provider workers stay off. */
const layerHost = (
  filename: string,
  selection: Selection,
  load: FeatureRuntime.FeatureRemoteLoader,
) => {
  const database = SqlitePersistence.layerFromPath(filename).pipe(
    Layer.provide(NodeServices.layer),
  );
  const platform = Layer.mergeAll(
    database,
    NodeServices.layer,
    NodeCrypto.layer,
    SecureRandom.layerWebCrypto,
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  );
  const stores = Layer.mergeAll(ProjectStore.layer, ProjectionStore.layer, FeatureStateStore.layer);
  const orchestration = ProviderReplayHarness.layerWithRegistry(
    { name: "policy-composition" },
    ProviderAdapterRegistry.layerSingle({
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: () => Effect.die("Unexpected provider session"),
    }),
    { databaseLayer: database, runEffectWorker: false },
  );
  return Layer.fresh(
    FeatureRuntime.layerFromSelection(selection, load).pipe(
      Layer.provideMerge(DomainCommit.layer),
      Layer.provideMerge(orchestration),
      Layer.provideMerge(FeatureHostLayers.layerEvents),
      Layer.provide(NativeInputAccess.layerTest(undefined)),
      Layer.provideMerge(stores),
      Layer.provideMerge(platform),
    ),
  );
};

const seedProject = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const commandId = CommandId.make("composition:project");
  yield* sink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.create",
    acceptedAt: now,
    event: {
      eventId: EventId.make("composition:project"),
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
        title: "Policy composition",
        workspaceRoot: "/fixture",
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
      },
    },
  });
});

const send = (threadId: ThreadId, key = "send") =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make(`${threadId}:${key}`),
    threadId,
    messageId: MessageId.make(`${threadId}:${key}`),
    text: `Request from ${threadId}`,
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    dispatchMode: { type: "queue_after_active" },
  }) as const satisfies OrchestrationV2Command;

const createThread = Effect.fn("PolicyComposition.createThread")(function* (
  threadId: ThreadId,
  policySelection?: ThreadPolicySelection,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`${threadId}:create`),
    threadId,
    projectId,
    title: "Policy composition",
    createdBy: "user",
    creationSource: "web",
    modelSelection: { instanceId, model: "fixture" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    ...(policySelection === undefined ? {} : { policySelection }),
  });
});

const startThread = Effect.fn("PolicyComposition.startThread")(function* (
  threadId: ThreadId,
  policySelection?: ThreadPolicySelection,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* createThread(threadId, policySelection);
  yield* orchestrator.dispatch(send(threadId));
});

const resultOf = (threadId: ThreadId) => `Result of ${threadId}`;

/** Ends a run, by default the thread's first, the way its provider would, without starting one. */
const settle = Effect.fn("PolicyComposition.settle")(function* (threadId: ThreadId, runId?: RunId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const projection = yield* orchestrator.getThreadProjection(threadId);
  const run = projection.runs.find((entry) => runId === undefined || entry.id === runId);
  NodeAssert.ok(run);
  const now = yield* DateTime.now;
  const envelope = { threadId, runId: run.id, occurredAt: now };
  yield* sink.write({
    events: [
      ...projection.turnItems
        .filter((item) => item.runId === run.id && item.type === "user_message")
        .map((item) => ({
          ...envelope,
          type: "turn-item.updated" as const,
          id: EventId.make(`settle:${item.id}`),
          payload: { ...item, status: "completed" as const, completedAt: now, updatedAt: now },
        })),
      {
        ...envelope,
        type: "turn-item.updated",
        id: EventId.make(`settle:${run.id}:answer`),
        payload: {
          id: TurnItemId.make(`${run.id}:answer`),
          type: "assistant_message",
          threadId,
          runId: run.id,
          ordinal: 100,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          status: "completed",
          title: null,
          messageId: MessageId.make(`${run.id}:answer`),
          text: resultOf(threadId),
          streaming: false,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      },
      {
        ...envelope,
        type: "run.updated",
        id: EventId.make(`settle:${run.id}`),
        payload: { ...run, status: "completed", startedAt: now, completedAt: now },
      },
    ],
  });
});

const Work = Schema.Struct({
  runs: Schema.Array(RunId),
  messages: Schema.Array(Schema.Struct({ id: MessageId, text: Schema.String })),
  starts: Schema.Array(
    Schema.Struct({
      effectId: Schema.String,
      commandId: Schema.String,
      runId: RunId,
      status: Schema.String,
      attempts: Schema.Int,
    }),
  ),
});
const ThreadState = Schema.Struct({
  ...Work.fields,
  children: Schema.Array(Schema.Struct({ ...Work.fields, threadId: ThreadId })),
  observations: Schema.Array(
    Schema.Struct({
      observationId: Schema.String,
      commandId: Schema.String,
      runId: RunId,
      status: Schema.String,
      attempts: Schema.Int,
      lease: Schema.NullOr(
        Schema.Struct({ owner: Schema.String, token: Schema.String, expiresAt: Schema.String }),
      ),
      outcome: Schema.NullOr(Schema.String),
      followupRunId: Schema.NullOr(RunId),
    }),
  ),
  approvals: Schema.Array(ThreadPolicyApproval),
  /** Decisions committed in each plugin's own domain, or null before the first one. */
  decisions: Schema.Struct({
    routing: Schema.NullOr(Schema.Int),
    continuation: Schema.NullOr(Schema.Int),
  }),
});
type ThreadState = typeof ThreadState.Type;
const decodeThreadState = Schema.decodeUnknownEffect(ThreadState);

const inspectWork = Effect.fn("PolicyComposition.inspectWork")(function* (threadId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
  const work = {
    runs: projection.runs.map((run) => run.id),
    messages: projection.messages
      .filter((message) => message.role === "user")
      .map(({ id, text }) => ({ id, text })),
    starts: yield* sql`
      SELECT effect_id AS effectId, command_id AS commandId, status, attempt_count AS attempts,
        json_extract(payload_json, '$.runId') AS runId
      FROM orchestration_v2_effect_outbox
      WHERE thread_id = ${threadId} AND effect_type = 'provider-turn.start'
      ORDER BY created_at, effect_id
    `,
  };
  return { projection, work };
});

/** Reads tables and projections directly, so it also works while a held commit owns the thread lock. */
const inspect = Effect.fn("PolicyComposition.inspect")(function* (threadId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  const domains = yield* DomainStore.DomainStore;
  const approvals = yield* ThreadPolicyApprovalStore.ThreadPolicyApprovalStore;
  const { projection, work } = yield* inspectWork(threadId);
  const children = projection.subagents.flatMap(({ childThreadId }) =>
    childThreadId === null ? [] : [childThreadId],
  );
  NodeAssert.equal(children.length, projection.subagents.length, "every task has its child");
  const decisions = Effect.fnUntraced(function* (role: Role) {
    const { pluginId } = plugins[role].identity;
    const identity = { pluginId, domainId: compositionDomain.localId, scope: scopeOf(threadId) };
    const count = decodeDecisions(
      (yield* domains.inspect(identity))?.state ?? { decisions: 0 },
    ).decisions;
    NodeAssert.equal((yield* domains.readCommitted(identity)).length, count, "one event each");
    return count === 0 ? null : count;
  });
  const observations = yield* sql<{
    readonly owner: string | null;
    readonly token: string | null;
    readonly expiresAt: string | null;
  }>`
    SELECT observation_id AS observationId, command_id AS commandId, run_id AS runId, status,
      attempt_count AS attempts, json_extract(receipt_json, '$.outcome') AS outcome,
      followup_run_id AS followupRunId,
      lease_owner AS owner, lease_token AS token, lease_expires_at AS expiresAt
    FROM plugin_thread_policy_observations WHERE thread_id = ${threadId} ORDER BY run_ordinal
  `;
  return yield* decodeThreadState({
    ...work,
    children: yield* Effect.forEach(children, (id) =>
      inspectWork(id).pipe(Effect.map((child) => ({ ...child.work, threadId: id }))),
    ),
    observations: observations.map(({ owner, token, expiresAt, ...row }) => ({
      ...row,
      lease: (owner ?? token ?? expiresAt) === null ? null : { owner, token, expiresAt },
    })),
    approvals: yield* approvals.list({ scope: scopeOf(threadId) }),
    decisions: {
      routing: yield* decisions("routing"),
      continuation: yield* decisions("continuation"),
    },
  });
});

const readPolicy = Effect.fn("PolicyComposition.readPolicy")(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return yield* orchestrator.getScopedThreadPolicy({ scope: scopeOf(threadId) }, scopes);
});

const pendingApproval = (state: ThreadState) => {
  NodeAssert.deepEqual(
    state.approvals.map((approval) => approval.status),
    ["pending"],
  );
  return state.approvals[0]!;
};

const responseTo = (
  approval: ThreadPolicyApproval,
  decision: ThreadPolicyApprovalRespondRequest["decision"] = "approve",
): ThreadPolicyApprovalRespondRequest => ({
  scope: approval.scope,
  proposalId: approval.id,
  digest: approval.digest,
  commandId: CommandId.make(`${approval.scope.threadId}:respond`),
  decision,
});

/** Answers once, then repeats the answer and recovers its receipt as a client that lost it would. */
const respond = Effect.fn("PolicyComposition.respond")(function* (
  request: ThreadPolicyApprovalRespondRequest,
  status: ThreadPolicyApproval["status"],
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const answer = yield* orchestrator.respondThreadPolicyApproval(request, scopes, principal);
  NodeAssert.equal(answer.approval.status, status);
  NodeAssert.deepEqual(
    yield* orchestrator.respondThreadPolicyApproval(request, scopes, principal),
    answer,
  );
  NodeAssert.deepEqual(
    yield* orchestrator.recoverThreadPolicyApproval(request, scopes, principal),
    { status: "committed", ...answer },
  );
});

const pendingStart = (commandId: string, runId: RunId) => ({
  commandId,
  runId,
  status: "pending",
  attempts: 0,
});
const withoutEffectIds = (starts: (typeof Work.Type)["starts"]) =>
  starts.map(({ effectId: _effectId, ...start }) => start);

/** A proposal holds its request, but has created no message, run, child or domain state. */
function assertInertRouting(state: ThreadState, status: ThreadPolicyApproval["status"]) {
  const { approvals, ...rest } = state;
  NodeAssert.deepEqual(
    approvals.map((approval) => approval.status),
    [status],
  );
  NodeAssert.deepEqual(rest, {
    runs: [],
    messages: [],
    starts: [],
    children: [],
    observations: [],
    decisions: { routing: null, continuation: null },
  });
}

function assertRoutedOnce(state: ThreadState, before: ThreadState, threadId: ThreadId) {
  const proposal = pendingApproval(before);
  const [child] = state.children;
  NodeAssert.ok(child);
  NodeAssert.equal(state.children.length, 1);
  NodeAssert.equal(state.runs.length, 1);
  NodeAssert.equal(child.runs.length, 1);
  NodeAssert.deepEqual(state.messages, [
    { id: send(threadId).messageId, text: send(threadId).text },
  ]);
  NodeAssert.deepEqual(
    child.messages.map((message) => message.text),
    [compositionTask(send(threadId).text)],
  );
  NodeAssert.deepEqual(withoutEffectIds(state.starts), [
    pendingStart(proposal.sourceCommandId, state.runs[0]!),
  ]);
  NodeAssert.deepEqual(withoutEffectIds(child.starts), [
    pendingStart(proposal.sourceCommandId, child.runs[0]!),
  ]);
  NodeAssert.deepEqual(state.decisions, { routing: 1, continuation: null });
  NodeAssert.deepEqual(state.observations, []);
  assertResolved(state, before, "approved");
}

function assertResolved(
  state: ThreadState,
  before: ThreadState,
  status: ThreadPolicyApproval["status"],
) {
  const { resolvedAt, resultSequence: _resultSequence, ...resolved } = state.approvals[0]!;
  NodeAssert.ok(resolvedAt);
  NodeAssert.equal(state.approvals.length, 1);
  NodeAssert.deepEqual(resolved, { ...pendingApproval(before), status });
}

/** The observation reached a decision and holds no lease. */
function assertProposedFollowUp(state: ThreadState, before: ThreadState, attempts = 1) {
  const [captured] = before.observations;
  NodeAssert.ok(captured);
  NodeAssert.deepEqual(state.observations, [
    { ...captured, status: "processed", attempts, outcome: "approval" },
  ]);
  NodeAssert.equal(pendingApproval(state).sourceCommandId, captured.commandId);
  NodeAssert.deepEqual({ ...state, observations: before.observations, approvals: [] }, before);
}

function assertFollowedOnce(
  state: ThreadState,
  before: ThreadState,
  threadId: ThreadId,
  attempts = 1,
) {
  const captured = before.observations[0];
  const [source, followup, ...rest] = state.runs;
  NodeAssert.ok(captured && followup);
  NodeAssert.deepEqual(rest, []);
  NodeAssert.equal(source, before.runs[0]);
  NodeAssert.deepEqual(state.observations, [
    {
      ...captured,
      status: "processed",
      attempts,
      outcome: "continue",
      followupRunId: followup,
    },
  ]);
  NodeAssert.deepEqual(state.messages.slice(0, 1), before.messages);
  NodeAssert.deepEqual(
    state.messages.slice(1).map((message) => message.text),
    [compositionFollowUp(resultOf(threadId))],
  );
  NodeAssert.deepEqual(state.starts.slice(0, 1), before.starts);
  NodeAssert.deepEqual(withoutEffectIds(state.starts.slice(1)), [
    pendingStart(captured.commandId, followup),
  ]);
  NodeAssert.deepEqual(state.decisions, { routing: null, continuation: 1 });
  NodeAssert.deepEqual(state.children, []);
}

const assertPending = (state: ThreadState) => {
  NodeAssert.deepEqual(
    state.observations.map(({ status, attempts, lease, outcome }) => ({
      status,
      attempts,
      lease,
      outcome,
    })),
    [{ status: "pending", attempts: 0, lease: null, outcome: null }],
  );
  NodeAssert.equal(state.runs.length, 1);
  NodeAssert.deepEqual(state.approvals, []);
  NodeAssert.deepEqual(state.decisions, { routing: null, continuation: null });
};

const threads = {
  ordinary: ThreadId.make("composition:ordinary"),
  approved: ThreadId.make("composition:routing-approved"),
  declined: ThreadId.make("composition:routing-declined"),
  stopped: ThreadId.make("composition:routing-stopped"),
  restored: ThreadId.make("composition:routing-restored"),
  followed: ThreadId.make("composition:continuation-approved"),
  refused: ThreadId.make("composition:continuation-declined"),
  late: ThreadId.make("composition:continuation-late"),
};
const inspectAll = Effect.all({
  ordinary: inspect(threads.ordinary),
  approved: inspect(threads.approved),
  declined: inspect(threads.declined),
  stopped: inspect(threads.stopped),
  restored: inspect(threads.restored),
  followed: inspect(threads.followed),
  refused: inspect(threads.refused),
  late: inspect(threads.late),
});

const composeBoth = Effect.fn("PolicyComposition.composeBoth")(function* (
  filename: string,
  selection: Selection,
  order: Order,
) {
  const remotes = makeRemotes();
  return yield* Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    NodeAssert.deepEqual(
      runtime.catalog.map(({ pluginId, available }) => ({ pluginId, available })),
      orders[order].map((role) => ({ pluginId: plugins[role].identity.pluginId, available: true })),
    );
    NodeAssert.deepEqual(
      remotes.loaded(),
      orders[order].map((role) => plugins[role].identity.pluginId),
    );
    yield* seedProject;

    yield* startThread(threads.ordinary);
    const ordinary = yield* orchestrator.getThreadProjection(threads.ordinary);
    NodeAssert.ok(isBuiltinChatPolicy(threadPolicyOf(ordinary.thread)));
    NodeAssert.equal(ordinary.runs.length, 1);
    NodeAssert.deepEqual(remotes.calls(), { routing: 0, continuation: 0 }, "chat calls no plugin");

    for (const name of ["approved", "declined", "stopped", "restored"] as const)
      yield* startThread(threads[name], selectionOf("routing"));
    for (const name of ["followed", "refused", "late"] as const)
      yield* startThread(threads[name], selectionOf("continuation"));
    NodeAssert.deepEqual(remotes.calls(), { routing: 4, continuation: 0 });
    yield* settle(threads.followed);
    yield* settle(threads.refused);
    const seeded = yield* inspectAll;
    for (const name of ["approved", "declined", "stopped", "restored"] as const)
      assertInertRouting(seeded[name], "pending");
    assertPending(seeded.followed);
    assertPending(seeded.refused);
    NodeAssert.deepEqual(seeded.late.observations, []);

    NodeAssert.equal(yield* ThreadPolicyContinuationWorker.processOnce(), 2);
    const calls = { routing: 4, continuation: 2 };
    NodeAssert.deepEqual(remotes.calls(), calls);
    const proposed = yield* inspectAll;
    assertProposedFollowUp(proposed.followed, seeded.followed);
    assertProposedFollowUp(proposed.refused, seeded.refused);

    const approval = pendingApproval(proposed.approved);
    const crossed = yield* orchestrator
      .respondThreadPolicyApproval(
        { ...responseTo(pendingApproval(proposed.followed)), scope: approval.scope },
        scopes,
        principal,
      )
      .pipe(Effect.flip);
    NodeAssert.ok(
      crossed.code === "invalid-scope" || crossed.code === "command-conflict",
      "another thread's proposal cannot be answered here",
    );
    NodeAssert.deepEqual(yield* inspectAll, proposed);

    yield* respond(responseTo(approval), "approved");
    const replay = yield* orchestrator.dispatch(send(threads.approved));
    NodeAssert.equal(replay.replayed, true);
    yield* respond(responseTo(pendingApproval(proposed.declined), "decline"), "declined");
    yield* respond(responseTo(pendingApproval(proposed.refused), "decline"), "declined");
    const answered = yield* inspectAll;
    assertRoutedOnce(answered.approved, proposed.approved, threads.approved);
    assertInertRouting(answered.declined, "declined");
    assertResolved(answered.refused, proposed.refused, "declined");
    NodeAssert.deepEqual(
      { ...answered.refused, approvals: [] },
      { ...proposed.refused, approvals: [] },
    );
    for (const name of ["ordinary", "stopped", "restored", "followed", "late"] as const)
      NodeAssert.deepEqual(answered[name], proposed[name], `${name} is untouched`);
    NodeAssert.deepEqual(remotes.calls(), calls, "answers never call a plugin again");
    return {
      state: answered,
      policy: yield* readPolicy(threads.restored),
    };
  }).pipe(Effect.provide(layerHost(filename, selection, remotes.load)), Effect.scoped);
});

type Composed = Effect.Success<ReturnType<typeof composeBoth>>;

const composeWithoutRouting = Effect.fn("PolicyComposition.composeWithoutRouting")(function* (
  filename: string,
  selection: Selection,
  previous: Composed,
) {
  const remotes = makeRemotes("routing");
  return yield* Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    NodeAssert.deepEqual(remotes.loaded(), [compositionContinuationIdentity.pluginId]);
    NodeAssert.deepEqual(yield* inspectAll, previous.state, "history survives the missing code");
    const policy = yield* readPolicy(threads.restored);
    NodeAssert.deepEqual(policy.availability, { available: false, reason: "unavailable" });
    NodeAssert.deepEqual(policy, { ...previous.policy, availability: policy.availability });

    const unavailable = yield* orchestrator
      .respondThreadPolicyApproval(
        responseTo(pendingApproval(previous.state.restored)),
        scopes,
        principal,
      )
      .pipe(Effect.flip);
    NodeAssert.equal(unavailable.refusal?.reason, "unavailable");
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("composition:stop"),
      threadId: threads.stopped,
    });
    yield* orchestrator.dispatch(send(threads.ordinary, "again"));
    yield* respond(responseTo(pendingApproval(previous.state.followed)), "approved");

    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("composition:stop-late"),
      threadId: threads.late,
    });
    yield* settle(threads.late);
    // The next worker scan would cancel it too, so read what the terminal event itself recorded.
    const { observations: late } = yield* inspect(threads.late);
    NodeAssert.deepEqual(
      late.map(({ status, attempts, lease }) => ({ status, attempts, lease })),
      [{ status: "cancelled", attempts: 0, lease: null }],
    );
    NodeAssert.equal(yield* ThreadPolicyContinuationWorker.processOnce(), 0);
    NodeAssert.deepEqual(remotes.calls(), { routing: 0, continuation: 0 });

    const state = yield* inspectAll;
    assertInertRouting(state.stopped, "cancelled");
    assertFollowedOnce(state.followed, previous.state.followed, threads.followed);
    NodeAssert.equal(state.ordinary.runs.length, 2);
    NodeAssert.deepEqual(state.late.runs, previous.state.late.runs);
    NodeAssert.deepEqual(state.late.observations, late);
    for (const name of ["approved", "declined", "restored", "refused"] as const)
      NodeAssert.deepEqual(state[name], previous.state[name], `${name} is untouched`);

    const [originRunId] = previous.state.followed.runs;
    const followupRunId = state.followed.runs[1];
    NodeAssert.ok(followupRunId);
    yield* settle(threads.followed, followupRunId);
    const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
    const lineage = (yield* store.findByRun(threads.followed, followupRunId))?.observation.lineage;
    NodeAssert.deepEqual(
      [lineage?.originRunId, lineage?.depth, lineage?.maxContinuations],
      [originRunId, 1, 2],
      "a follow-up counts toward its origin's limit",
    );
    // Stopped here, so the restored host has no continuation left to process.
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("composition:stop-followed"),
      threadId: threads.followed,
    });
    return yield* inspectAll;
  }).pipe(Effect.provide(layerHost(filename, selection, remotes.load)), Effect.scoped);
});

const composeRestored = Effect.fn("PolicyComposition.composeRestored")(function* (
  filename: string,
  selection: Selection,
  previous: Composed,
  partial: Effect.Success<ReturnType<typeof composeWithoutRouting>>,
  order: Order,
) {
  const remotes = makeRemotes();
  return yield* Effect.gen(function* () {
    NodeAssert.deepEqual(
      remotes.loaded(),
      orders[order].map((role) => plugins[role].identity.pluginId),
    );
    NodeAssert.deepEqual(yield* inspectAll, partial);
    NodeAssert.deepEqual(yield* readPolicy(threads.restored), previous.policy);
    yield* respond(responseTo(pendingApproval(previous.state.restored)), "approved");
    yield* respond(responseTo(pendingApproval(previous.state.stopped)), "cancelled");
    NodeAssert.equal(yield* ThreadPolicyContinuationWorker.processOnce(), 0);
    NodeAssert.deepEqual(remotes.calls(), { routing: 0, continuation: 0 });
    const state = yield* inspectAll;
    assertRoutedOnce(state.restored, previous.state.restored, threads.restored);
    assertInertRouting(state.stopped, "cancelled");
    const { restored: _restored, stopped: _stopped, ...others } = state;
    for (const [name, value] of Object.entries(others))
      NodeAssert.deepEqual(value, partial[name as keyof typeof others], `${name} is untouched`);
    return state;
  }).pipe(Effect.provide(layerHost(filename, selection, remotes.load)), Effect.scoped);
});

const composeWithoutContinuation = Effect.fn("PolicyComposition.composeWithoutContinuation")(
  function* (
    filename: string,
    selection: Selection,
    previous: Effect.Success<ReturnType<typeof composeRestored>>,
  ) {
    const remotes = makeRemotes("continuation");
    const threadId = ThreadId.make("composition:routing-alone");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      NodeAssert.deepEqual(remotes.loaded(), [compositionRoutingIdentity.pluginId]);
      NodeAssert.deepEqual((yield* readPolicy(threads.refused)).availability, {
        available: false,
        reason: "unavailable",
      });
      yield* orchestrator.dispatch(send(threads.refused, "again")).pipe(Effect.flip);
      yield* startThread(threadId, selectionOf("routing"));
      const proposed = yield* inspect(threadId);
      assertInertRouting(proposed, "pending");
      yield* respond(responseTo(pendingApproval(proposed)), "approved");
      assertRoutedOnce(yield* inspect(threadId), proposed, threadId);
      NodeAssert.deepEqual(remotes.calls(), { routing: 1, continuation: 0 });
      NodeAssert.deepEqual(yield* inspectAll, previous, "the other threads are untouched");
    }).pipe(Effect.provide(layerHost(filename, selection, remotes.load)), Effect.scoped);
  },
);

/** Everything but the times and the digests that cover them must match between the two orders. */
const comparable = (state: ThreadState) => ({
  ...state,
  approvals: state.approvals.map(({ id, status, sourceCommandId, binding, resultSequence }) => ({
    id,
    status,
    sourceCommandId,
    binding,
    resultSequence,
  })),
});

const phases = ["observed", "leased", "proposed", "approved", "recovered"] as const;
type Phase = (typeof phases)[number];
const crash = {
  routing: ThreadId.make("recovery:routing"),
  direct: ThreadId.make("recovery:continuation"),
  followed: ThreadId.make("recovery:continuation-approval"),
};
const Recovery = Schema.Struct({
  routing: ThreadState,
  direct: ThreadState,
  followed: ThreadState,
});
const killedWorker = "killed-worker";
const inspectRecovery = Effect.all({
  routing: inspect(crash.routing),
  direct: inspect(crash.direct),
  followed: inspect(crash.followed),
});
const Calls = Schema.Struct({ routing: Schema.Int, continuation: Schema.Int });
const Checkpoint = Schema.Struct({
  pid: Schema.Int,
  /** Read before this process wrote anything; null in the first process. */
  opened: Schema.NullOr(Recovery),
  committed: Recovery,
  calls: Calls,
});
const checkpointJson = Schema.fromJsonString(Checkpoint);
const outcomeJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const resultPrefix = "T3_POLICY_COMPOSITION ";
const report = (json: string) => Console.log(`${resultPrefix}${json}`);

/** Stops commands just before or after SQLite commits them; their caller never hears back. */
const holdCommits = Effect.fn("PolicyComposition.holdCommits")(function* (
  side: "before" | "after",
  count: number,
) {
  const sink = yield* EventSink.EventSinkV2;
  const commit = sink.commitCommand;
  const reached = yield* Deferred.make<void>();
  let held = 0;
  Object.assign(sink, {
    commitCommand: (input: Parameters<typeof commit>[0]) =>
      (side === "before" ? Effect.void : Effect.asVoid(commit(input))).pipe(
        Effect.andThen(() => {
          held += 1;
          return held === count ? Deferred.succeed(reached, undefined) : Effect.void;
        }),
        Effect.andThen(Effect.never),
      ),
  });
  return {
    reached: Deferred.await(reached),
    /** Work that must stay unanswered until the process dies. Finishing early fails the phase. */
    fork: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.andThen(Effect.die("A held command returned to its caller.")),
        Effect.catchCause((cause) => Deferred.failCause(reached, Cause.die(Cause.squash(cause)))),
        Effect.forkScoped,
      ),
  };
});

/** Stands still until the check moves it, so a lease ends exactly when asked. Timers stay real. */
const makeHostClock = Effect.fn("PolicyComposition.makeHostClock")(function* (start: number) {
  const live = yield* Clock.Clock;
  let now = start;
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => now,
    currentTimeMillis: Effect.sync(() => now),
    currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: live.monotonicTimeNanos,
    sleep: (duration) => live.sleep(duration),
  };
  return {
    clock,
    moveTo: (millis: number) => {
      now = millis;
    },
  };
});

/** The claim a killed worker held, rebuilt from the lease its database still names. */
const readClaim = Effect.fn("PolicyComposition.readClaim")(function* (state: ThreadState) {
  const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
  const [held] = state.observations;
  NodeAssert.ok(held?.lease);
  const record = yield* store.get(held.observationId);
  NodeAssert.ok(record);
  const { observation, binding, scope, commandId, runOrdinal } = record;
  const { owner: workerId, token, expiresAt } = held.lease;
  return {
    observation,
    binding,
    scope,
    commandId,
    runOrdinal,
    workerId,
    token,
    expiresAt,
    attempt: held.attempts,
  };
});

/** Whatever a worker tries with an expired claim is refused and changes nothing. */
const assertLateResultRefused = Effect.fn("PolicyComposition.assertLateResultRefused")(function* (
  claims: ReadonlyArray<Effect.Success<ReturnType<typeof readClaim>>>,
) {
  const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const before = yield* inspectRecovery;
  for (const claim of claims) {
    const { commandId } = claim;
    const receipt = { outcome: "complete", commandId, resultSequence: 0 } as const;
    NodeAssert.equal(yield* store.complete(claim, receipt), false, "a late result is refused");
    NodeAssert.equal(yield* store.park(claim, "blocked"), false);
    NodeAssert.equal(yield* store.retryOrFail(claim, "failed"), false);
    NodeAssert.equal(yield* store.fail(claim, "failed"), false);
    const refusal = yield* orchestrator.processThreadContinuation(claim).pipe(Effect.flip);
    NodeAssert.equal(refusal.reason, "stale-decision");
  }
  NodeAssert.deepEqual(yield* inspectRecovery, before);
});

const runPhase = Effect.fn("PolicyComposition.runPhase")(function* (input: {
  readonly phase: Phase;
  readonly database: string;
  readonly finalized: string;
  readonly now: number;
}) {
  const host = yield* makeHostClock(input.now);
  const remotes = makeRemotes();
  const selection = yield* serveReleases(orders.forward);
  yield* Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* Effect.addFinalizer(() => fs.writeFileString(input.finalized, "").pipe(Effect.orDie));
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    NodeAssert.equal(remotes.loaded().length, 2);
    const opened = input.phase === "observed" ? null : yield* inspectRecovery;

    if (opened === null) {
      yield* seedProject;
      yield* createThread(crash.routing, selectionOf("routing"));
      yield* startThread(crash.direct, selectionOf("continuation", false));
      yield* startThread(crash.followed, selectionOf("continuation"));
      yield* settle(crash.direct);
      yield* settle(crash.followed);
    } else if (input.phase === "leased") {
      const held = yield* holdCommits("before", 2);
      yield* held.fork(ThreadPolicyContinuationWorker.processOnce(killedWorker));
      yield* held.reached;
    } else if (input.phase === "proposed") {
      const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
      const claims = [yield* readClaim(opened.direct), yield* readClaim(opened.followed)];
      const expiry = Date.parse(claims[0]!.expiresAt);
      host.moveTo(expiry - 1);
      for (const claim of claims) NodeAssert.equal(yield* store.isClaimCurrent(claim), true);
      NodeAssert.equal(yield* ThreadPolicyContinuationWorker.processOnce("early-worker"), 0);
      NodeAssert.deepEqual(yield* inspectRecovery, opened, "a dead worker's lease still holds");
      NodeAssert.deepEqual(remotes.calls(), { routing: 0, continuation: 0 });

      host.moveTo(expiry);
      yield* assertLateResultRefused(claims);
      const held = yield* holdCommits("after", 3);
      yield* held.fork(orchestrator.dispatch(send(crash.routing)));
      yield* held.fork(
        Effect.forEach(
          ["second-worker", "third-worker"],
          (id) => ThreadPolicyContinuationWorker.processOnce(id),
          { concurrency: "unbounded" },
        ),
      );
      yield* held.reached;
      yield* assertLateResultRefused(claims);
    } else if (input.phase === "approved") {
      const held = yield* holdCommits("after", 2);
      for (const state of [opened.routing, opened.followed])
        yield* held.fork(
          orchestrator.respondThreadPolicyApproval(
            responseTo(pendingApproval(state)),
            scopes,
            principal,
          ),
        );
      yield* held.reached;
    } else {
      for (const state of [opened.routing, opened.followed]) {
        const request = responseTo(state.approvals[0]!);
        const recovered = yield* orchestrator.recoverThreadPolicyApproval(
          request,
          scopes,
          principal,
        );
        NodeAssert.equal(recovered.status, "committed");
        yield* respond(request, "approved");
      }
      NodeAssert.equal((yield* orchestrator.dispatch(send(crash.routing))).replayed, true);
      NodeAssert.equal(yield* ThreadPolicyContinuationWorker.processOnce(), 0);
    }
    yield* report(
      yield* Schema.encodeEffect(checkpointJson)({
        pid: process.pid,
        opened,
        committed: yield* inspectRecovery,
        calls: remotes.calls(),
      }),
    );
    if (input.phase !== "recovered") return yield* Effect.never;
  }).pipe(
    Effect.provide(layerHost(input.database, selection, remotes.load)),
    Effect.provideService(Clock.Clock, host.clock),
    Effect.scoped,
  );
});

/** Starts this script again as a fresh Node process and returns its one result line. */
const spawnSelf = Effect.fn("PolicyComposition.spawnSelf")(function* (
  directory: string,
  args: ReadonlyArray<string>,
) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const script = yield* path.fromFileUrl(new URL(import.meta.url));
  const child = yield* spawner.spawn(
    ChildProcess.make(yield* HostProcess.ExecutablePath, [script, ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
      // A killed host cannot remove its own temporary files, so they go in ours.
      env: { TMPDIR: directory },
      extendEnv: true,
      // Signals then go to this one PID, never to a process group.
      detached: false,
      forceKillAfter: "5 seconds",
    }),
  );
  const line = yield* child.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    // Keep a failing host's own log readable.
    Stream.tap((text) => (text.startsWith(resultPrefix) ? Effect.void : Console.error(text))),
    Stream.filter((text) => text.startsWith(resultPrefix)),
    Stream.runHead,
  );
  NodeAssert.ok(Option.isSome(line), `${args.join(" ")} ended without a result`);
  return { child, json: line.value.slice(resultPrefix.length) };
});

const runKilledPhase = Effect.fn("PolicyComposition.runKilledPhase")(function* (
  directory: string,
  phase: Phase,
  now: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const finalized = path.join(directory, `${phase}.finalized`);
  const { child, json } = yield* spawnSelf(directory, [
    "recover",
    `--phase=${phase}`,
    `--database=${path.join(directory, "recovery.sqlite")}`,
    `--finalized=${finalized}`,
    `--now=${now}`,
  ]);
  const checkpoint = yield* Schema.decodeEffect(checkpointJson)(json);
  NodeAssert.equal(checkpoint.pid, child.pid);
  if (phase === "recovered") {
    NodeAssert.equal(yield* child.exitCode, 0);
    NodeAssert.equal(yield* fs.exists(finalized), true);
    return checkpoint;
  }
  NodeAssert.equal(yield* child.isRunning, true);
  yield* child.kill({ killSignal: "SIGKILL" });
  NodeAssert.deepEqual(yield* child.exitStatus, { _tag: "Signaled", signal: "SIGKILL" });
  NodeAssert.equal(yield* fs.exists(finalized), false, "a killed host runs no finalizer");
  return checkpoint;
}, Effect.scoped);

const checkProcessLoss = Effect.fn("PolicyComposition.checkProcessLoss")(function* (
  directory: string,
) {
  const start = yield* Clock.currentTimeMillis;
  const expiry = start + ThreadPolicyContinuationStore.LEASE_MS;
  const observed = yield* runKilledPhase(directory, "observed", start);
  const leased = yield* runKilledPhase(directory, "leased", start);
  const proposed = yield* runKilledPhase(directory, "proposed", start);
  const approved = yield* runKilledPhase(directory, "approved", expiry);
  const recovered = yield* runKilledPhase(directory, "recovered", expiry);
  const checkpoints = [observed, leased, proposed, approved, recovered];
  NodeAssert.equal(new Set(checkpoints.map(({ pid }) => pid)).size, 5);
  for (const [index, checkpoint] of checkpoints.entries())
    NodeAssert.deepEqual(
      checkpoint.opened,
      checkpoints[index - 1]?.committed ?? null,
      `process ${index + 1} opens exactly what the killed process committed`,
    );
  NodeAssert.deepEqual(
    checkpoints.map(({ calls }) => calls),
    [
      { routing: 0, continuation: 0 },
      { routing: 0, continuation: 2 },
      { routing: 1, continuation: 2 },
      { routing: 0, continuation: 0 },
      { routing: 0, continuation: 0 },
    ],
  );

  const [first, second, third] = [observed.committed, proposed.committed, approved.committed];
  assertPending(first.direct);
  assertPending(first.followed);
  assertInertRouting(second.routing, "pending");
  // The killed worker had both decisions and committed neither, so only its leases remain.
  for (const name of ["direct", "followed"] as const) {
    const [captured] = first[name].observations;
    const token = leased.committed[name].observations[0]?.lease?.token;
    NodeAssert.ok(captured && token);
    const lease = {
      owner: killedWorker,
      token,
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiry)),
    };
    NodeAssert.deepEqual(leased.committed[name], {
      ...first[name],
      observations: [{ ...captured, status: "running", attempts: 1, lease }],
    });
  }
  NodeAssert.deepEqual(leased.committed.routing, first.routing);
  assertProposedFollowUp(second.followed, first.followed, 2);
  assertFollowedOnce(second.direct, first.direct, crash.direct, 2);
  assertRoutedOnce(third.routing, second.routing, crash.routing);
  assertFollowedOnce(third.followed, first.followed, crash.followed, 2);
  assertResolved(third.followed, second.followed, "approved");
  NodeAssert.deepEqual(third.direct, second.direct);
  NodeAssert.deepEqual(recovered.committed, third);
  yield* Console.log(
    "Policy recovery passed. Four hosts were killed: after an observation was committed, while a worker held two leases with uncommitted decisions, and after two proposals and two approvals were committed. The leases held until their expiry, then each was reclaimed once and the dead worker's claims were refused. Committed decisions kept their identities and receipts, called no plugin again and created one child and one follow-up per approval.",
  );
});

const checkWithoutPlugins = Effect.fn("PolicyComposition.checkWithoutPlugins")(function* (
  filename: string,
) {
  yield* Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    NodeAssert.deepEqual((yield* FeatureRuntime.FeatureRuntime).catalog, []);
    yield* seedProject;
    yield* startThread(threads.ordinary);
    const { thread, runs, messages } = yield* orchestrator.getThreadProjection(threads.ordinary);
    NodeAssert.ok(isBuiltinChatPolicy(threadPolicyOf(thread)));
    NodeAssert.deepEqual([runs.length, messages.length], [1, 1]);
  }).pipe(
    Effect.provide(
      layerHost(filename, { format: 1, plugins: [] }, () =>
        Promise.reject(new Error("No plugin was selected.")),
      ),
    ),
    Effect.scoped,
  );
});

const checkComposition = Effect.fn("PolicyComposition.checkComposition")(function* (
  directory: string,
) {
  const path = yield* Path.Path;
  yield* checkWithoutPlugins(path.join(directory, "chat.sqlite"));
  const compose = Effect.fnUntraced(function* (order: Order) {
    const { child, json } = yield* spawnSelf(directory, [
      "compose",
      `--order=${order}`,
      `--database=${path.join(directory, `${order}.sqlite`)}`,
    ]);
    NodeAssert.equal(yield* child.exitCode, 0);
    return yield* Schema.decodeEffect(outcomeJson)(json);
  }, Effect.scoped);
  const [forward, reverse] = yield* Effect.all([compose("forward"), compose("reverse")], {
    concurrency: 2,
  });
  NodeAssert.deepEqual(reverse, forward);
  yield* Console.log(
    "Policy composition passed in both plugin orders with the same work identities and outcomes. The same database also reopened with the order reversed. Ordinary chat, Stop and the other plugin kept working while either plugin's code was missing.",
  );
});

const composeCommand = Command.make(
  "compose",
  {
    order: Flag.Literals("order", ["forward", "reverse"]),
    database: Flag.String("database"),
  },
  Effect.fn("PolicyComposition.compose")(function* ({ order, database }) {
    const selection = yield* serveReleases(orders[order]);
    const both = yield* composeBoth(database, selection, order);
    const partial = yield* composeWithoutRouting(database, selection, both);
    // The plugins come back in the other order over the same database.
    const other = order === "forward" ? "reverse" : "forward";
    const restored = { ...selection, plugins: selection.plugins.toReversed() };
    const state = yield* composeRestored(database, restored, both, partial, other);
    yield* composeWithoutContinuation(database, restored, state);
    const outcome = Object.fromEntries(
      Object.entries(state).map(([name, value]) => [name, comparable(value)]),
    );
    yield* report(yield* Schema.encodeEffect(outcomeJson)(outcome));
  }),
);
const recoverCommand = Command.make(
  "recover",
  {
    phase: Flag.Literals("phase", phases),
    database: Flag.String("database"),
    finalized: Flag.String("finalized"),
    now: Flag.Int("now"),
  },
  runPhase,
);
const command = Command.make("check-policy-composition", {}, () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-policy-composition-" });
    yield* Effect.all([checkComposition(directory), checkProcessLoss(directory)], {
      concurrency: 2,
      discard: true,
    });
  }).pipe(Effect.timeout("150 seconds")),
).pipe(Command.withSubcommands([composeCommand, recoverCommand]));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(NodeServices.layer, SecureRandom.layerWebCrypto)),
    Effect.provideService(References.MinimumLogLevel, "Warn"),
    NodeRuntime.runMain,
  );
}
