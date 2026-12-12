import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2Command,
  type RunId,
  type ThreadPolicyApproval,
  type ThreadPolicyApprovalRespondRequest,
} from "@t3tools/contracts";
import {
  defineFeatureDomainCommand,
  type FeatureDomainImplementation,
  type FeatureDomainPlan,
} from "@t3tools/plugin-api/feature-domain";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import type {
  FeatureThreadKindDeclaration,
  FeatureThreadKindImplementation,
} from "@t3tools/plugin-api/feature-thread-policy";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DomainRegistry from "../plugins/DomainRegistry.ts";
import * as DomainCommit from "../plugins/DomainCommit.ts";
import * as DomainStore from "../plugins/DomainStore.ts";
import * as ThreadPolicyContinuation from "../plugins/ThreadPolicyContinuation.ts";
import * as ThreadPolicyContinuationStore from "../plugins/ThreadPolicyContinuationStore.ts";
import * as ThreadPolicyRegistry from "../plugins/ThreadPolicyRegistry.ts";
import * as ThreadPolicyRouting from "../plugins/ThreadPolicyRouting.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { planProjectCommand } from "./ProjectCommands.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadPolicyContinuationWorker from "./ThreadPolicyContinuationWorker.ts";
import * as PolicyProviderFixture from "./testkit/PolicyProviderFixture.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const environmentId = EnvironmentId.make("continuation-environment");
const projectId = ProjectId.make("continuation-project");
const providerInstanceId = ProviderInstanceId.make("continuation-provider");
const modelSelection = { instanceId: providerInstanceId, model: "continuation-model" };
const State = Schema.Struct({ count: Schema.Int });
const decodeState = Schema.decodeUnknownSync(State);
const declaration: FeatureThreadKindDeclaration = {
  localId: "review",
  contractVersion: "1",
  configVersion: 1,
  routing: { type: "plugin", localId: "augment", contractVersion: "1", domainId: "review" },
  continuation: {
    type: "plugin",
    localId: "settled",
    contractVersion: "1",
    domainId: "review",
    maxContinuations: 2,
  },
};
const domain: FeatureDomainImplementation = {
  declaration: {
    localId: "review",
    stateVersion: 1,
    commands: [{ localId: "update", version: "1" }],
    events: [{ localId: "observed", version: 1 }],
    tasks: [],
  },
  state: State,
  initialState: { count: 0 },
  commands: [
    defineFeatureDomainCommand({
      localId: "update",
      version: "1",
      input: State,
      output: State,
      error: Schema.Never,
      decide: ({ command }) => Result.succeed({ ...plan(command.count), result: command }),
    }),
  ],
  events: [{ localId: "observed", version: 1, payload: State }],
  tasks: [],
};
const release: FeaturePluginRelease = {
  format: 9,
  pluginId: "example/thread-continuation",
  releaseId: "continuation-v1",
  hostApiVersion: "1",
  effectVersion: "4.1.6",
  reactVersion: "19.3.0",
  operations: [],
  contributions: [],
  domains: [domain.declaration],
  threadKinds: [declaration],
  artifacts: { node: { entry: "https://example.com/mf-manifest.json", expose: "./feature" } },
};
const selection = {
  kind: { pluginId: release.pluginId, localId: declaration.localId, contractVersion: "1" },
  configVersion: 1,
  config: {},
};

function layerRuntime(
  name: string,
  afterDecision?: () => Effect.Effect<void>,
  afterApprovalRead?: () => Effect.Effect<void>,
) {
  // Every store and the harness must share one connection for transactional joins.
  // Each test's Effect.provide already creates an independent layer memo map.
  const database = SqlitePersistence.layerMemory;
  const environment = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  });
  const stores = Layer.mergeAll(
    DomainStore.layer,
    ProjectionStore.layer,
    ProjectStore.layer,
    CommandReceiptStore.layer,
  ).pipe(Layer.provide(Layer.merge(database, NodeCrypto.layer)));
  const features = Layer.merge(DomainRegistry.layer, ThreadPolicyRegistry.layer);
  const baseContinuationStore = ThreadPolicyContinuationStore.layer.pipe(
    Layer.provide(Layer.mergeAll(stores, environment, database, NodeCrypto.layer)),
  );
  const continuationStore =
    afterApprovalRead === undefined
      ? baseContinuationStore
      : Layer.effect(
          ThreadPolicyContinuationStore.ThreadPolicyContinuationStore,
          Effect.gen(function* () {
            const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
            return {
              ...store,
              checkApproval: (input: Parameters<typeof store.checkApproval>[0]) =>
                store.checkApproval(input).pipe(Effect.tap(afterApprovalRead)),
            };
          }),
        ).pipe(Layer.provide(baseContinuationStore));
  const routing = ThreadPolicyRouting.layer.pipe(
    Layer.provide(Layer.mergeAll(features, stores, environment)),
  );
  const baseContinuation = ThreadPolicyContinuation.layer.pipe(
    Layer.provide(Layer.mergeAll(features, stores, environment)),
  );
  const continuation =
    afterDecision === undefined
      ? baseContinuation
      : Layer.effect(
          ThreadPolicyContinuation.ThreadPolicyContinuation,
          Effect.gen(function* () {
            const compiler = yield* ThreadPolicyContinuation.ThreadPolicyContinuation;
            return {
              ...compiler,
              prepare: (input: Parameters<typeof compiler.prepare>[0]) =>
                compiler.prepare(input).pipe(Effect.tap(afterDecision)),
            };
          }),
        ).pipe(Layer.provide(baseContinuation));
  const runtime = ProviderReplayHarness.layerWithRegistry(
    { name },
    PolicyProviderFixture.layerProvider(providerInstanceId),
    {
      databaseLayer: database,
      runEffectWorker: false,
      runContinuationWorker: false,
      policyServices: Layer.mergeAll(routing, continuation, continuationStore),
    },
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        features,
        stores,
        environment,
        database,
        PolicyProviderFixture.startedTurnsLayer,
      ),
    ),
  );
  return DomainCommit.layer.pipe(Layer.provideMerge(runtime));
}

const createProject = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const commandId = CommandId.make("continuation:project");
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
          title: "Continuation",
          workspaceRoot: "/fixture",
        },
        state: { project: undefined, workspaceOwner: undefined },
        eventId: EventId.make("continuation:project"),
        now,
      }),
    ),
  });
});

const plan = (count: number): FeatureDomainPlan => ({
  state: { count },
  events: [{ localId: "observed", version: 1, payload: { count } }],
  intents: [],
  jobs: [],
  result: null,
});

const activate = Effect.fn("ThreadContinuation.integration.activate")(function* (
  continuation: NonNullable<FeatureThreadKindImplementation["continuation"]>,
  options: {
    readonly onRouting?: () => void;
    readonly isCurrent?: () => boolean;
    readonly approvals?: boolean;
  } = {},
) {
  const registry = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
  const domains = yield* DomainRegistry.DomainRegistry;
  const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
  const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
    Scope.close(owned, Exit.void),
  );
  const isCurrent = options.isCurrent ?? (() => true);
  const activeRelease = options.approvals ? { ...release, format: 14 as const } : release;
  yield* registry.configure({ format: 1, plugins: [{ enabled: true, release: activeRelease }] });
  yield* domains
    .register({
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      generation: "generation-1",
      domain,
      isAdmitted: isCurrent,
    })
    .pipe(Scope.provide(scope));
  yield* registry
    .register({
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      generation: "generation-1",
      implementation: {
        declaration,
        config: Schema.Struct({}),
        routing: (input) => {
          options.onRouting?.();
          return { type: "augment", plan: plan(decodeState(input.snapshot.state).count) };
        },
        continuation,
      },
      isCurrent,
    })
    .pipe(Scope.provide(scope));
  yield* store.install(activeRelease, isCurrent);
  yield* registry.finish;
  return scope;
});

const create = (id: string): Extract<OrchestrationV2Command, { type: "thread.create" }> => ({
  type: "thread.create",
  commandId: CommandId.make(`${id}:create`),
  threadId: ThreadId.make(id),
  projectId,
  createdBy: "user",
  creationSource: "web",
  title: "Thread continuation integration",
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  policySelection: selection,
  initialMessage: {
    messageId: MessageId.make(`${id}:message`),
    text: "Review the change",
    attachments: [],
  },
});

const identity = (threadId: ThreadId) => ({
  pluginId: release.pluginId,
  domainId: domain.declaration.localId,
  scope: { environmentId, projectId, threadId },
});

const settle = Effect.fn("ThreadContinuation.integration.settle")(function* (
  threadId: ThreadId,
  options: { readonly checkpointPending?: boolean } = {},
) {
  const runId = yield* PolicyProviderFixture.finishTurn(threadId);
  if (options.checkpointPending !== true) {
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* worker.drain();
  }
  return runId;
});

const claimFor = Effect.fn("ThreadContinuation.integration.claimFor")(function* (
  threadId: ThreadId,
  runId: RunId,
) {
  const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
  const record = yield* store.findByRun(threadId, runId);
  assert.isNotNull(record);
  const claim = yield* store.claim({
    observationId: record!.observation.observationId,
    workerId: "fixture",
  });
  assert.isNotNull(claim);
  return claim!;
});

const approvalScopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
const approvalPrincipal = "continuation-approver";
const approvalResponse = (approval: ThreadPolicyApproval): ThreadPolicyApprovalRespondRequest => ({
  scope: approval.scope,
  proposalId: approval.id,
  digest: approval.digest,
  commandId: CommandId.make(`${approval.scope.threadId}:approve`),
  decision: "approve",
});

const prepareApprovalSource = Effect.fn("ThreadContinuation.integration.prepareApprovalSource")(
  function* (id: string, onDecision: () => void = () => undefined, onRouting?: () => void) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* activate(
      () => {
        onDecision();
        return {
          type: "needs-approval",
          summary: "Send the proposed review follow-up",
          decision: { type: "continue", plan: plan(9), message: { text: "Approved follow-up" } },
        };
      },
      { approvals: true, ...(onRouting === undefined ? {} : { onRouting }) },
    );
    yield* createProject;
    const command = create(id);
    yield* orchestrator.dispatch(command);
    const runId = yield* settle(command.threadId);
    const claim = yield* claimFor(command.threadId, runId);
    return { command, claim };
  },
);

const pendingApproval = Effect.fn("ThreadContinuation.integration.pendingApproval")(function* (
  threadId: ThreadId,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const approvals = yield* orchestrator.listThreadPolicyApprovals(
    { scope: identity(threadId).scope },
    approvalScopes,
  );
  assert.strictEqual(approvals.length, 1);
  assert.strictEqual(approvals[0]?.status, "pending");
  return approvals[0]!;
});

it.effect(
  "hands an inert continuation to approval beyond its lease and preserves the approved chain",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
      const domains = yield* DomainStore.DomainStore;
      let decisions = 0;
      let routingCalls = 0;
      const { command, claim } = yield* prepareApprovalSource(
        "continuation-approval",
        () => decisions++,
        () => routingCalls++,
      );
      yield* orchestrator.processThreadContinuation(claim);
      const approval = yield* pendingApproval(command.threadId);
      const handed = yield* store.get(claim.observation.observationId);
      assert.strictEqual(handed?.status, "processed");
      assert.strictEqual(handed?.receipt?.outcome, "approval");
      assert.strictEqual(approval.sourceCommandId, claim.commandId);
      assert.strictEqual(
        (yield* orchestrator.getThreadProjection(command.threadId)).runs.length,
        1,
      );
      assert.deepEqual((yield* domains.inspect(identity(command.threadId)))?.state, { count: 0 });
      yield* TestClock.adjust("1 hour");
      assert.strictEqual(yield* ThreadPolicyContinuationWorker.processOnce("after-lease"), 0);
      assert.strictEqual(decisions, 1);

      const request = approvalResponse(approval);
      const accepted = yield* orchestrator.respondThreadPolicyApproval(
        request,
        approvalScopes,
        approvalPrincipal,
      );
      assert.strictEqual(accepted.approval.status, "approved");
      assert.deepEqual(
        yield* orchestrator.respondThreadPolicyApproval(request, approvalScopes, approvalPrincipal),
        accepted,
      );
      assert.deepEqual(
        yield* orchestrator.recoverThreadPolicyApproval(request, approvalScopes, approvalPrincipal),
        { status: "committed", ...accepted },
      );
      const projection = yield* orchestrator.getThreadProjection(command.threadId);
      assert.strictEqual(projection.runs.length, 2);
      assert.strictEqual(projection.messages.at(-1)?.text, "Approved follow-up");
      const source = yield* store.get(claim.observation.observationId);
      assert.strictEqual(source?.receipt?.outcome, "continue");
      assert.strictEqual(source?.receipt?.followupRunId, projection.runs.at(-1)?.id);
      assert.strictEqual(source?.receipt?.commandId, claim.commandId);
      assert.deepEqual((yield* domains.inspect(identity(command.threadId)))?.state, { count: 9 });
      assert.strictEqual(decisions, 1);
      assert.strictEqual(routingCalls, 1);
      const nextRun = yield* settle(command.threadId);
      const next = yield* store.findByRun(command.threadId, nextRun);
      assert.strictEqual(next?.observation.lineage.depth, 1);
      assert.strictEqual(next?.observation.lineage.originRunId, claim.observation.runId);
    }).pipe(Effect.provide(layerRuntime("continuation-approval"))),
);

it.effect("places successive continuation policy approvals after their terminal run history", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { command, claim } = yield* prepareApprovalSource("continuation-approval-position");
    const history = (
      projection: Effect.Success<ReturnType<typeof orchestrator.getThreadProjection>>,
    ) => projection.visibleTurnItems.map((entry) => entry.sourceItemId);
    const before = history(yield* orchestrator.getThreadProjection(command.threadId));
    assert.isNotEmpty(before);

    yield* orchestrator.processThreadContinuation(claim);
    const approval = yield* pendingApproval(command.threadId);
    const pending = yield* orchestrator.getThreadProjection(command.threadId);
    const firstNotice = pending.visibleTurnItems.at(-1)?.item;
    assert(firstNotice?.type === "system_notice");
    assert.deepInclude(firstNotice.policyApproval, { id: approval.id, status: "pending" });
    assert.deepEqual(history(pending), [...before, firstNotice.id]);

    yield* orchestrator.respondThreadPolicyApproval(
      approvalResponse(approval),
      approvalScopes,
      approvalPrincipal,
    );
    const followupRunId = yield* settle(command.threadId);
    const followedUp = history(yield* orchestrator.getThreadProjection(command.threadId));
    assert.isAbove(followedUp.length, before.length + 1);
    assert.deepEqual(followedUp.slice(0, before.length + 1), [...before, firstNotice.id]);
    const nextClaim = yield* claimFor(command.threadId, followupRunId);
    yield* orchestrator.processThreadContinuation(nextClaim);
    const nextApprovals = yield* orchestrator.listThreadPolicyApprovals(
      { scope: identity(command.threadId).scope },
      approvalScopes,
    );
    const pendingApprovals = nextApprovals.filter((proposal) => proposal.status === "pending");
    assert.lengthOf(pendingApprovals, 1);
    const [nextApproval] = pendingApprovals;
    assert(nextApproval !== undefined);
    const next = yield* orchestrator.getThreadProjection(command.threadId);
    const secondNotice = next.visibleTurnItems.at(-1)?.item;
    assert(secondNotice?.type === "system_notice");
    assert.deepInclude(secondNotice.policyApproval, { id: nextApproval.id, status: "pending" });
    assert.deepEqual(history(next), [...followedUp, secondNotice.id]);

    yield* orchestrator.respondThreadPolicyApproval(
      {
        ...approvalResponse(nextApproval),
        commandId: CommandId.make("continuation-approval-position:decline"),
        decision: "decline",
      },
      approvalScopes,
      approvalPrincipal,
    );
    const resolved = yield* orchestrator.getThreadProjection(command.threadId);
    assert.deepEqual(history(resolved), history(next));
    assert.deepEqual(
      resolved.visibleTurnItems.flatMap(({ item }) =>
        item.type === "system_notice" && item.policyApproval
          ? [[item.policyApproval.id, item.policyApproval.status]]
          : [],
      ),
      [
        [approval.id, "approved"],
        [nextApproval.id, "declined"],
      ],
    );
  }).pipe(Effect.provide(layerRuntime("continuation-approval-position"))),
);

it.effect.each(["handoff", "resolution"] as const)(
  "rolls back every continuation approval write when the %s receipt fails",
  (point) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
      const domains = yield* DomainStore.DomainStore;
      const sql = yield* SqlClient.SqlClient;
      let decisions = 0;
      const { command, claim } = yield* prepareApprovalSource(
        `continuation-approval-${point}`,
        () => decisions++,
      );
      if (point === "handoff") {
        yield* sql`CREATE TRIGGER refuse_approval_handoff BEFORE UPDATE OF receipt_json ON plugin_thread_policy_observations
        WHEN json_extract(NEW.receipt_json, '$.outcome') = 'approval'
        BEGIN SELECT RAISE(ABORT, 'fixture handoff failure'); END`;
        assert.isTrue(
          Result.isFailure(
            yield* orchestrator.processThreadContinuation(claim).pipe(Effect.result),
          ),
        );
        assert.deepEqual(
          yield* orchestrator.listThreadPolicyApprovals(
            { scope: identity(command.threadId).scope },
            approvalScopes,
          ),
          [],
        );
        assert.strictEqual((yield* store.get(claim.observation.observationId))?.status, "running");
        yield* sql`DROP TRIGGER refuse_approval_handoff`;
      }
      yield* orchestrator.processThreadContinuation(claim);
      const approval = yield* pendingApproval(command.threadId);
      const request = approvalResponse(approval);
      if (point === "resolution") {
        yield* sql`CREATE TRIGGER refuse_approval_resolution BEFORE UPDATE OF receipt_json ON plugin_thread_policy_observations
        WHEN json_extract(NEW.receipt_json, '$.outcome') = 'continue'
        BEGIN SELECT RAISE(ABORT, 'fixture resolution failure'); END`;
        assert.isTrue(
          Result.isFailure(
            yield* orchestrator
              .respondThreadPolicyApproval(request, approvalScopes, approvalPrincipal)
              .pipe(Effect.result),
          ),
        );
        assert.deepEqual(
          yield* orchestrator.recoverThreadPolicyApproval(
            request,
            approvalScopes,
            approvalPrincipal,
          ),
          { status: "missing", commandId: request.commandId },
        );
        yield* pendingApproval(command.threadId);
        assert.strictEqual(
          (yield* store.get(claim.observation.observationId))?.receipt?.outcome,
          "approval",
        );
        yield* sql`DROP TRIGGER refuse_approval_resolution`;
      }
      assert.strictEqual(
        (yield* orchestrator.getThreadProjection(command.threadId)).runs.length,
        1,
      );
      assert.deepEqual((yield* domains.inspect(identity(command.threadId)))?.state, { count: 0 });
      const beforeApproval = decisions;
      assert.strictEqual(
        (yield* orchestrator.respondThreadPolicyApproval(
          request,
          approvalScopes,
          approvalPrincipal,
        )).approval.status,
        "approved",
      );
      assert.strictEqual(decisions, beforeApproval);
    }).pipe(Effect.provide(layerRuntime(`continuation-approval-${point}`))),
);

it.effect.each(["stop", "lease-expiry"] as const)(
  "refuses a prepared approval handoff after %s",
  (change) =>
    Effect.gen(function* () {
      const prepared = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { command, claim } = yield* prepareApprovalSource(`continuation-handoff-${change}`);
        const deciding = yield* orchestrator
          .processThreadContinuation(claim)
          .pipe(Effect.result, Effect.forkScoped);
        yield* Deferred.await(prepared);
        if (change === "stop")
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("handoff-stop"),
            threadId: command.threadId,
          });
        else yield* TestClock.adjust("31 seconds");
        yield* Deferred.succeed(resume, undefined);
        assert.isTrue(Result.isFailure(yield* Fiber.join(deciding)));
        assert.deepEqual(
          yield* orchestrator.listThreadPolicyApprovals(
            { scope: identity(command.threadId).scope },
            approvalScopes,
          ),
          [],
        );
        assert.strictEqual(
          (yield* orchestrator.getThreadProjection(command.threadId)).runs.length,
          1,
        );
      }).pipe(
        Effect.provide(
          layerRuntime(`continuation-handoff-${change}`, () =>
            Deferred.succeed(prepared, undefined).pipe(Effect.andThen(Deferred.await(resume))),
          ),
        ),
      );
    }),
);

it.effect.each(["presentation", "semantic", "expiry", "stop"] as const)(
  "revalidates captured continuation approval after a concurrent %s change",
  (change) =>
    Effect.gen(function* () {
      const prepared = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      let pause = false;
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const domains = yield* DomainStore.DomainStore;
        let decisions = 0;
        const { command, claim } = yield* prepareApprovalSource(
          `continuation-resolution-${change}`,
          () => decisions++,
        );
        yield* orchestrator.processThreadContinuation(claim);
        const request = approvalResponse(yield* pendingApproval(command.threadId));
        pause = true;
        const deciding = yield* orchestrator
          .respondThreadPolicyApproval(request, approvalScopes, approvalPrincipal)
          .pipe(Effect.forkScoped);
        yield* Deferred.await(prepared);
        if (change === "expiry") yield* TestClock.adjust("24 hours");
        else if (change === "stop")
          yield* sink.commitCommand({
            commandId: CommandId.make("continuation-resolution-stop"),
            threadId: command.threadId,
            commandType: "thread.stop",
            acceptedAt: yield* DateTime.now,
            events: [],
            effects: [],
          });
        else {
          const before = yield* orchestrator.getThreadProjection(command.threadId);
          const now = yield* DateTime.now;
          yield* sink.write({
            events: [
              {
                type: "thread.metadata-updated",
                id: EventId.make(`continuation-resolution-${change}`),
                threadId: command.threadId,
                occurredAt: now,
                payload: {
                  ...before.thread,
                  ...(change === "presentation"
                    ? { title: "A harmless title change" }
                    : { branch: "changed-source-branch" }),
                  updatedAt: now,
                },
              },
            ],
          });
        }
        yield* Deferred.succeed(resume, undefined);
        const result = yield* Fiber.join(deciding);
        assert.strictEqual(
          result.approval.status,
          change === "presentation"
            ? "approved"
            : change === "semantic"
              ? "stale"
              : change === "expiry"
                ? "expired"
                : "cancelled",
        );
        const applied = change === "presentation";
        const projection = yield* orchestrator.getThreadProjection(command.threadId);
        assert.strictEqual(projection.runs.length, applied ? 2 : 1);
        assert.strictEqual(
          projection.messages.filter((message) => message.text === "Approved follow-up").length,
          applied ? 1 : 0,
        );
        assert.deepEqual((yield* domains.inspect(identity(command.threadId)))?.state, {
          count: applied ? 9 : 0,
        });
        assert.strictEqual(decisions, 1);
        assert.deepEqual(
          yield* orchestrator.respondThreadPolicyApproval(
            request,
            approvalScopes,
            approvalPrincipal,
          ),
          result,
        );
      }).pipe(
        Effect.provide(
          layerRuntime(`continuation-resolution-${change}`, () =>
            Effect.suspend(() => {
              if (!pause) return Effect.void;
              pause = false;
              return Deferred.succeed(prepared, undefined).pipe(
                Effect.andThen(Deferred.await(resume)),
              );
            }),
          ),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect("keeps approval pending when archival races between readiness and witness reads", () =>
  Effect.gen(function* () {
    const checked = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    let pause = true;
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const domains = yield* DomainStore.DomainStore;
      const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
      let decisions = 0;
      const { command, claim } = yield* prepareApprovalSource(
        "continuation-approval-archive-read-race",
        () => decisions++,
      );
      yield* orchestrator.processThreadContinuation(claim);
      const request = approvalResponse(yield* pendingApproval(command.threadId));
      const deciding = yield* orchestrator
        .respondThreadPolicyApproval(request, approvalScopes, approvalPrincipal)
        .pipe(Effect.result, Effect.forkScoped);
      yield* Deferred.await(checked);
      const before = yield* orchestrator.getThreadProjection(command.threadId);
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            type: "thread.archived",
            id: EventId.make("continuation-approval-archive-read-race:archive"),
            threadId: command.threadId,
            occurredAt: now,
            payload: { ...before.thread, archivedAt: now, updatedAt: now },
          },
        ],
      });
      yield* Deferred.succeed(resume, undefined);
      const result = yield* Fiber.join(deciding);
      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.strictEqual(result.failure.code, "refused");
        assert.strictEqual(result.failure.refusal?.reason, "busy");
      }
      yield* pendingApproval(command.threadId);
      assert.deepEqual(
        yield* orchestrator.recoverThreadPolicyApproval(request, approvalScopes, approvalPrincipal),
        { status: "missing", commandId: request.commandId },
      );
      assert.strictEqual(
        (yield* store.get(claim.observation.observationId))?.receipt?.outcome,
        "approval",
      );
      assert.deepEqual((yield* domains.inspect(identity(command.threadId)))?.state, { count: 0 });
      assert.strictEqual(
        (yield* orchestrator.getThreadProjection(command.threadId)).runs.length,
        1,
      );
      yield* sink.write({
        events: [
          {
            type: "thread.unarchived",
            id: EventId.make("continuation-approval-archive-read-race:unarchive"),
            threadId: command.threadId,
            occurredAt: now,
            payload: { ...before.thread, archivedAt: null, updatedAt: now },
          },
        ],
      });
      assert.strictEqual(
        (yield* orchestrator.respondThreadPolicyApproval(
          request,
          approvalScopes,
          approvalPrincipal,
        )).approval.status,
        "approved",
      );
      assert.strictEqual(decisions, 1);
      assert.strictEqual(
        (yield* orchestrator.getThreadProjection(command.threadId)).runs.length,
        2,
      );
    }).pipe(
      Effect.provide(
        layerRuntime("continuation-approval-archive-read-race", undefined, () =>
          Effect.suspend(() => {
            if (!pause) return Effect.void;
            pause = false;
            return Deferred.succeed(checked, undefined).pipe(
              Effect.andThen(Deferred.await(resume)),
            );
          }),
        ),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect("commits one follow-up with domain state and its receipt without rerunning routing", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
    const domains = yield* DomainStore.DomainStore;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const started = yield* PolicyProviderFixture.StartedTurns;
    let routingCalls = 0;
    let decisions = 0;
    yield* activate(
      (input) => {
        decisions++;
        assert.isTrue(Object.isFrozen(input));
        assert.isTrue(Object.isFrozen(input.observation.lineage));
        return {
          type: "continue",
          plan: plan(decodeState(input.snapshot.state).count + 1),
          message: { text: "Review the remaining issue" },
        };
      },
      { onRouting: () => routingCalls++ },
    );
    yield* createProject;
    const command = create("continuation-atomic");
    yield* orchestrator.dispatch(command);
    const sourceRunId = yield* settle(command.threadId);
    const claim = yield* claimFor(command.threadId, sourceRunId);
    yield* orchestrator.processThreadContinuation(claim);
    const committed = yield* store.get(claim.observation.observationId);
    assert.strictEqual(committed?.status, "processed");
    assert.strictEqual(committed?.receipt?.outcome, "continue");
    const projection = yield* orchestrator.getThreadProjection(command.threadId);
    assert.strictEqual(projection.runs.length, 2);
    assert.strictEqual(projection.messages.length, 2);
    assert.strictEqual(projection.messages.at(-1)?.text, "Review the remaining issue");
    assert.strictEqual(committed?.receipt?.followupRunId, projection.runs.at(-1)?.id);
    assert.strictEqual(routingCalls, 1);
    assert.strictEqual(decisions, 1);
    assert.deepEqual((yield* domains.inspect(identity(command.threadId)))?.state, { count: 1 });
    const replay = yield* orchestrator.processThreadContinuation(claim).pipe(Effect.result);
    assert.isTrue(Result.isFailure(replay));
    assert.strictEqual((yield* orchestrator.getThreadProjection(command.threadId)).runs.length, 2);
    assert.strictEqual(decisions, 1);
    yield* worker.drain();
    const followup = Option.getOrThrow(yield* Queue.poll(started));
    assert.strictEqual(followup.runId, projection.runs.at(-1)?.id);
    assert.include(followup.text, "Review the remaining issue");
    assert.isTrue(Option.isNone(yield* Queue.poll(started)));
  }).pipe(Effect.provide(layerRuntime("continuation-atomic"))),
);

it.effect("commits a complete domain decision with no synthetic core event or provider work", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
    const domains = yield* DomainStore.DomainStore;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const started = yield* PolicyProviderFixture.StartedTurns;
    yield* activate(() => ({ type: "complete", plan: plan(7) }));
    yield* createProject;
    const command = create("continuation-complete");
    yield* orchestrator.dispatch(command);
    const runId = yield* settle(command.threadId);
    const claim = yield* claimFor(command.threadId, runId);
    const sequence = yield* sink.latestSequence({ threadId: command.threadId });
    yield* orchestrator.processThreadContinuation(claim);
    assert.strictEqual(yield* sink.latestSequence({ threadId: command.threadId }), sequence);
    assert.deepEqual((yield* domains.inspect(identity(command.threadId)))?.state, { count: 7 });
    assert.strictEqual(
      (yield* store.get(claim.observation.observationId))?.receipt?.outcome,
      "complete",
    );
    const receipt = yield* receipts.getByCommandId(claim.commandId);
    assert.isTrue(Option.isSome(receipt));
    assert.strictEqual(Option.getOrUndefined(receipt)?.resultSequence, sequence);
    yield* worker.drain();
    assert.isTrue(Option.isNone(yield* Queue.poll(started)));
  }).pipe(Effect.provide(layerRuntime("continuation-complete"))),
);

it.effect(
  "observes provider completion after checkpoint capture and ignores preparation failure",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      let decisions = 0;
      yield* activate(() => {
        decisions++;
        return { type: "complete", plan: plan(1) };
      });
      yield* createProject;
      const preparing = create("continuation-preparing");
      yield* orchestrator.dispatch({
        ...preparing,
        initialMessage: {
          ...preparing.initialMessage!,
          workspaceStrategy: { type: "worktree", baseRef: "main" },
        },
      });
      const preparation = (yield* orchestrator.getThreadProjection(preparing.threadId)).runs[0]!;
      assert.strictEqual(preparation.status, "preparing");
      yield* orchestrator.dispatch({
        type: "prepared-run.fail",
        commandId: CommandId.make("continuation-preparing:failed"),
        threadId: preparing.threadId,
        runId: preparation.id,
        failure: {
          class: "validation_error",
          message: "Workspace unavailable",
          code: null,
          retryable: true,
        },
      });
      assert.strictEqual(
        (yield* orchestrator.getThreadProjection(preparing.threadId)).runs[0]?.status,
        "failed",
      );
      assert.isNull(yield* store.findByRun(preparing.threadId, preparation.id));

      const command = create("continuation-checkpoint");
      yield* orchestrator.dispatch(command);
      const runId = yield* settle(command.threadId, { checkpointPending: true });
      assert.isNotNull(yield* store.findByRun(command.threadId, runId));
      assert.deepEqual(yield* store.listReady(), []);
      assert.strictEqual(yield* ThreadPolicyContinuationWorker.processOnce("checkpoint-worker"), 0);
      assert.strictEqual(decisions, 0);
      yield* worker.drain();
      assert.isTrue(
        (yield* orchestrator.getThreadProjection(command.threadId)).checkpoints.some(
          (checkpoint) => checkpoint.runId === runId && checkpoint.status === "ready",
        ),
      );
      assert.strictEqual(yield* ThreadPolicyContinuationWorker.processOnce("checkpoint-worker"), 1);
      assert.strictEqual(decisions, 1);
    }).pipe(Effect.provide(layerRuntime("continuation-checkpoint"))),
);

it.effect("keeps the previous turn's continuation when a later queued message is cancelled", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    let decisions = 0;
    yield* activate(() => {
      decisions++;
      return { type: "complete", plan: plan(decisions) };
    });
    yield* createProject;
    const command = create("continuation-cancel-queued");
    yield* orchestrator.dispatch(command);
    // The first turn is live, so the next message waits behind it.
    yield* worker.drain();
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("continuation-cancel-queued:queue"),
      threadId: command.threadId,
      messageId: MessageId.make("continuation-cancel-queued:queued"),
      text: "A queued turn the user retracts",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      dispatchMode: { type: "queue_after_active" },
    });
    const queued = (yield* orchestrator.getThreadProjection(command.threadId)).runs.find(
      (run) => run.status === "queued",
    )!;
    assert.isDefined(queued);
    // The user retracts the queued follow-up while the first turn is still running.
    yield* orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make("continuation-cancel-queued:cancel"),
      threadId: command.threadId,
      runId: queued.id,
    });
    assert.strictEqual(
      (yield* orchestrator.getThreadProjection(command.threadId)).runs.find(
        (run) => run.id === queued.id,
      )?.status,
      "cancelled",
    );
    const runId = yield* settle(command.threadId);
    assert.isNotNull(yield* store.findByRun(command.threadId, runId));

    assert.strictEqual(yield* ThreadPolicyContinuationWorker.processOnce("cancel-worker"), 1);
    const record = yield* store.findByRun(command.threadId, runId);
    assert.strictEqual(record?.status, "processed");
    assert.strictEqual(record?.receipt?.outcome, "complete");
    assert.strictEqual(decisions, 1);
  }).pipe(Effect.provide(layerRuntime("continuation-cancel-queued"))),
);

it.effect(
  "fails an observation whose handler a later release replaced instead of reparking it",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
      let decisions = 0;
      const decide: NonNullable<FeatureThreadKindImplementation["continuation"]> = () => {
        decisions++;
        return { type: "complete", plan: plan(1) };
      };
      const scope = yield* activate(decide);
      yield* createProject;
      const command = create("continuation-replaced-handler");
      yield* orchestrator.dispatch(command);
      const runId = yield* settle(command.threadId);
      yield* Scope.close(scope, Exit.void);

      // The next release routes continuations through a different handler.
      const replaced: FeatureThreadKindDeclaration = {
        ...declaration,
        continuation: { ...declaration.continuation, localId: "settled-v2" } as Extract<
          FeatureThreadKindDeclaration["continuation"],
          { type: "plugin" }
        >,
      };
      const registry = yield* ThreadPolicyRegistry.ThreadPolicyRegistry;
      const domains = yield* DomainRegistry.DomainRegistry;
      const nextScope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
        Scope.close(owned, Exit.void),
      );
      yield* registry.configure({
        format: 1,
        plugins: [{ enabled: true, release: { ...release, threadKinds: [replaced] } }],
      });
      yield* domains
        .register({
          pluginId: release.pluginId,
          releaseId: release.releaseId,
          generation: "generation-2",
          domain,
          isAdmitted: () => true,
        })
        .pipe(Scope.provide(nextScope));
      yield* registry
        .register({
          pluginId: release.pluginId,
          releaseId: release.releaseId,
          generation: "generation-2",
          implementation: {
            declaration: replaced,
            config: Schema.Struct({}),
            routing: (input) => ({
              type: "augment",
              plan: plan(decodeState(input.snapshot.state).count),
            }),
            continuation: decide,
          },
          isCurrent: () => true,
        })
        .pipe(Scope.provide(nextScope));
      yield* registry.finish;

      assert.strictEqual(yield* ThreadPolicyContinuationWorker.processOnce("replaced-worker"), 1);
      const record = yield* store.findByRun(command.threadId, runId);
      assert.strictEqual(record?.status, "failed");
      assert.strictEqual(record?.lastReason, "invalid-decision");
      assert.strictEqual(decisions, 0);
      // A terminal record is never claimed again.
      assert.strictEqual(yield* ThreadPolicyContinuationWorker.processOnce("replaced-worker"), 0);
      yield* Scope.close(nextScope, Exit.void);
    }).pipe(Effect.provide(layerRuntime("continuation-replaced-handler"))),
);

it.effect(
  "parks missing executable code without consuming attempts and resumes after restore",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
      let decisions = 0;
      const decide: NonNullable<FeatureThreadKindImplementation["continuation"]> = () => {
        decisions++;
        return { type: "complete", plan: plan(3) };
      };
      const scope = yield* activate(decide);
      yield* createProject;
      const command = create("continuation-restore");
      yield* orchestrator.dispatch(command);
      const runId = yield* settle(command.threadId);
      yield* Scope.close(scope, Exit.void);
      assert.strictEqual(yield* ThreadPolicyContinuationWorker.processOnce("missing-worker"), 1);
      const parked = yield* store.findByRun(command.threadId, runId);
      assert.strictEqual(parked?.status, "pending");
      assert.strictEqual(parked?.attemptCount, 0);
      assert.strictEqual(parked?.lastReason, "unavailable");
      assert.strictEqual(decisions, 0);
      yield* activate(decide);
      assert.strictEqual(yield* ThreadPolicyContinuationWorker.processOnce("restored-worker"), 1);
      assert.strictEqual((yield* store.findByRun(command.threadId, runId))?.status, "processed");
      assert.strictEqual(decisions, 1);
    }).pipe(Effect.provide(layerRuntime("continuation-restore"))),
);

it.effect(
  "Stop cancels an already prepared decision before admission without waiting on the callback",
  () =>
    Effect.gen(function* () {
      const prepared = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
        const domains = yield* DomainStore.DomainStore;
        yield* activate(() => ({
          type: "continue",
          plan: plan(10),
          message: { text: "This must not start" },
        }));
        yield* createProject;
        const command = create("continuation-stop");
        yield* orchestrator.dispatch(command);
        const runId = yield* settle(command.threadId);
        const claim = yield* claimFor(command.threadId, runId);
        const deciding = yield* orchestrator
          .processThreadContinuation(claim)
          .pipe(Effect.result, Effect.forkScoped);
        yield* Deferred.await(prepared);
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("continuation:stop"),
          threadId: command.threadId,
        });
        yield* Deferred.succeed(resume, undefined);
        assert.isTrue(Result.isFailure(yield* Fiber.join(deciding)));
        assert.strictEqual(
          (yield* store.get(claim.observation.observationId))?.status,
          "cancelled",
        );
        assert.strictEqual(
          (yield* orchestrator.getThreadProjection(command.threadId)).runs.length,
          1,
        );
        assert.deepEqual((yield* domains.inspect(identity(command.threadId)))?.state, { count: 0 });
      }).pipe(
        Effect.provide(
          layerRuntime("continuation-stop", () =>
            Deferred.succeed(prepared, undefined).pipe(Effect.andThen(Deferred.await(resume))),
          ),
        ),
      );
    }),
);

it.effect(
  "rolls the entire continuation commit back when its observation receipt cannot persist",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
      const domains = yield* DomainStore.DomainStore;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      yield* activate(() => ({
        type: "continue",
        plan: plan(9),
        message: { text: "Atomic follow-up" },
      }));
      yield* createProject;
      const command = create("continuation-rollback");
      yield* orchestrator.dispatch(command);
      const runId = yield* settle(command.threadId);
      const claim = yield* claimFor(command.threadId, runId);
      yield* sql`CREATE TRIGGER refuse_continuation_receipt BEFORE UPDATE OF receipt_json
      ON plugin_thread_policy_observations WHEN NEW.status = 'processed'
      BEGIN SELECT RAISE(ABORT, 'fixture receipt failure'); END`;
      assert.isTrue(
        Result.isFailure(yield* orchestrator.processThreadContinuation(claim).pipe(Effect.result)),
      );
      assert.strictEqual(
        (yield* orchestrator.getThreadProjection(command.threadId)).runs.length,
        1,
      );
      assert.deepEqual((yield* domains.inspect(identity(command.threadId)))?.state, { count: 0 });
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(claim.commandId)));
      assert.deepEqual(yield* outbox.listByCommandId(claim.commandId), []);
      assert.strictEqual((yield* store.get(claim.observation.observationId))?.status, "running");
      yield* sql`DROP TRIGGER refuse_continuation_receipt`;
      yield* orchestrator.processThreadContinuation(claim);
      assert.strictEqual(
        (yield* orchestrator.getThreadProjection(command.threadId)).runs.length,
        2,
      );
      assert.strictEqual((yield* store.get(claim.observation.observationId))?.status, "processed");
    }).pipe(Effect.provide(layerRuntime("continuation-rollback"))),
);

it.effect("refuses another follow-up at the durable chain limit and still permits completion", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const store = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
    const depths: number[] = [];
    const origins: RunId[] = [];
    let complete = false;
    yield* activate((input) => {
      depths.push(input.observation.lineage.depth);
      origins.push(input.observation.lineage.originRunId);
      const next = plan(decodeState(input.snapshot.state).count + 1);
      return complete
        ? { type: "complete", plan: next }
        : { type: "continue", plan: next, message: { text: "One bounded review pass" } };
    });
    yield* createProject;
    const command = create("continuation-chain");
    yield* orchestrator.dispatch(command);
    for (let depth = 0; depth <= 2; depth++) {
      const runId = yield* settle(command.threadId);
      const claim = yield* claimFor(command.threadId, runId);
      assert.strictEqual(claim.observation.lineage.depth, depth);
      if (depth === 2) {
        const refusal = yield* orchestrator.processThreadContinuation(claim).pipe(Effect.flip);
        assert.strictEqual(refusal.reason, "invalid-decision");
        complete = true;
      }
      yield* orchestrator.processThreadContinuation(claim);
      assert.strictEqual((yield* store.get(claim.observation.observationId))?.status, "processed");
    }
    const projection = yield* orchestrator.getThreadProjection(command.threadId);
    assert.deepEqual(depths, [0, 1, 2, 2]);
    assert.deepEqual(
      origins,
      Array.from({ length: 4 }, () => projection.runs[0]?.id),
    );
    assert.strictEqual(projection.runs.length, 3);
  }).pipe(Effect.provide(layerRuntime("continuation-chain"))),
);

it.effect("refuses a stale refused decision after an independent domain-only commit", () =>
  Effect.gen(function* () {
    const prepared = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const ledger = yield* ThreadPolicyContinuationStore.ThreadPolicyContinuationStore;
      const domains = yield* DomainStore.DomainStore;
      const commits = yield* DomainCommit.DomainCommit;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      yield* activate(() => ({ type: "refused", reason: "unsupported" }));
      yield* createProject;
      const command = create("continuation-refused-readset");
      yield* orchestrator.dispatch(command);
      const runId = yield* settle(command.threadId);
      const claim = yield* claimFor(command.threadId, runId);
      const deciding = yield* orchestrator
        .processThreadContinuation(claim)
        .pipe(Effect.result, Effect.forkScoped);
      yield* Deferred.await(prepared);
      const before = yield* sink.latestSequence({ threadId: command.threadId });
      yield* commits.execute(
        {
          ...identity(command.threadId),
          releaseId: release.releaseId,
          generation: "generation-1",
          commandId: CommandId.make("continuation:independent-domain-write"),
          requestId: "continuation:independent-domain-request",
          commandName: "update",
          commandVersion: "1",
          input: { count: 4 },
        },
        { sessionId: "continuation-operator", scopes: [AuthOrchestrationOperateScope] },
      );
      assert.strictEqual(yield* sink.latestSequence({ threadId: command.threadId }), before);
      yield* Deferred.succeed(resume, undefined);
      const refused = yield* Fiber.join(deciding);
      assert.isTrue(Result.isFailure(refused));
      if (Result.isFailure(refused)) assert.strictEqual(refused.failure.reason, "stale-decision");
      assert.strictEqual((yield* ledger.get(claim.observation.observationId))?.status, "running");
      assert.isTrue(Option.isNone(yield* receipts.getByCommandId(claim.commandId)));
      assert.deepEqual((yield* domains.inspect(identity(command.threadId)))?.state, { count: 4 });
      yield* orchestrator.processThreadContinuation(claim);
      assert.strictEqual(
        (yield* ledger.get(claim.observation.observationId))?.receipt?.outcome,
        "refused",
      );
      assert.deepEqual((yield* domains.inspect(identity(command.threadId)))?.state, { count: 4 });
    }).pipe(
      Effect.provide(
        layerRuntime("continuation-refused-readset", () =>
          Deferred.succeed(prepared, undefined).pipe(Effect.andThen(Deferred.await(resume))),
        ),
      ),
    );
  }),
);
