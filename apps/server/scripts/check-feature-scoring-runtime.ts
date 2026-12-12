#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  PluginOperationResult,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import { FeatureDomainSnapshot, FeatureTaskContext } from "@t3tools/plugin-api/feature-domain";
import { FeatureGeneration } from "@t3tools/plugin-api/feature-generation";
import { FeatureEvidence } from "@t3tools/plugin-api/feature-evidence";
import type {
  FeaturePluginRelease,
  FeaturePluginSelection,
} from "@t3tools/plugin-api/feature-release";
import { FeatureInvocation } from "@t3tools/plugin-api/feature-server";
import {
  ScoringState,
  scoringDomain,
  scoringIdentity,
  scoringModelSelection,
  scoringRelease,
} from "@t3tools/plugin-thread-context/scoring-metadata";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as McpSchema from "effect/ai/McpSchema";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- This artifact proof only calls the server registered through McpHttpServer's checked feature toolkit below.
import * as McpServer from "effect/ai/McpServer";
import * as Command from "effect/cli/Command";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SqlClient from "effect/sql/SqlClient";

import { acquireScoringArtifacts } from "../../../packages/plugin-thread-context/scripts/artifacts.ts";
import {
  acquireScoringModel,
  scoringFixtureReply,
} from "../../../packages/plugin-thread-context/scripts/scoring-model.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as McpHttpServer from "../src/mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../src/mcp/McpInvocationContext.ts";
import * as CheckpointCaptureService from "../src/orchestration-v2/CheckpointCaptureService.ts";
import * as CheckpointService from "../src/orchestration-v2/CheckpointService.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ThreadCommandExecutor from "../src/orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../src/orchestration-v2/ThreadManagementService.ts";
import * as ThreadViewers from "../src/orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../src/orchestration-v2/TurnItemPositionStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as OrchestrationEventStore from "../src/persistence/OrchestrationEventStore.ts";
import * as FeatureEvidenceHost from "../src/plugins/FeatureEvidenceHost.ts";
import * as DomainCommit from "../src/plugins/DomainCommit.ts";
import * as DomainRegistry from "../src/plugins/DomainRegistry.ts";
import * as DomainStore from "../src/plugins/DomainStore.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";
import * as FinalizationContributions from "../src/plugins/FinalizationContributions.ts";
import * as GenerationPort from "../src/plugins/GenerationPort.ts";
import * as TaskRegistry from "../src/plugins/TaskRegistry.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as TextGenerators from "../src/textGeneration/TextGenerators.ts";

class ScoringProofError extends Schema.TaggedError<
  ScoringProofError,
  { readonly brand: unique symbol }
>()("ScoringProofError", { stage: Schema.String, cause: Schema.Defect() }) {}

const assert = (stage: string, check: () => void) =>
  Effect.try({ try: check, catch: (cause) => new ScoringProofError({ stage, cause }) });
const decodeMcpResult = Schema.decodeUnknownEffect(Schema.fromJsonString(PluginOperationResult));
const decodeScoringState = Schema.decodeUnknownEffect(ScoringState);
const encodeSnapshot = Schema.encodeEffect(Schema.fromJsonString(FeatureDomainSnapshot));

const environmentId = EnvironmentId.make("scoring-proof-environment");
const projectId = ProjectId.make("scoring-proof-project");
const providerInstanceId = ProviderInstanceId.make("codex");
const now = DateTime.makeUnsafe("2026-11-30T00:00:00.000Z");
const principal = {
  sessionId: "scoring-proof-session",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};
const checkpointIdFor = (runId: RunId) => CheckpointId.make(`checkpoint:${runId}`);

function fixture(name: string) {
  const threadId = ThreadId.make(`scoring-proof-${name}`);
  const runId = RunId.make(`scoring-proof-${name}-run`);
  const rootNodeId = NodeId.make(`scoring-proof-${name}-node`);
  const providerThreadId = ProviderThreadId.make(`scoring-proof-${name}-provider-thread`);
  const scopeId = CheckpointScopeId.make(`scoring-proof-${name}-checkpoint-scope`);
  const scope = { environmentId, projectId, threadId };
  const modelSelection = { instanceId: providerInstanceId, model: "default" };
  const thread: OrchestrationV2AppThread = {
    id: threadId,
    projectId,
    title: `Result scoring ${name}`,
    createdBy: "user",
    creationSource: "web",
    providerInstanceId,
    modelSelection,
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
  };
  const run: OrchestrationV2Run = {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection,
    providerThreadId,
    userMessageId: MessageId.make(`scoring-proof-${name}-user`),
    rootNodeId,
    activeAttemptId: null,
    status: "completed",
    requestedAt: now,
    startedAt: now,
    completedAt: now,
    checkpointId: null,
    contextHandoffId: null,
    delegatedCompletion: { disposition: "open", nextGeneration: 1, delivery: null },
  };
  const answer = {
    id: TurnItemId.make(`scoring-proof-${name}-answer`),
    threadId,
    runId,
    nodeId: rootNodeId,
    providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed" as const,
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "assistant_message" as const,
    messageId: MessageId.make(`scoring-proof-${name}-message`),
    phase: "final_answer" as const,
    text: `Completed result for ${name}: implemented and verified the requested change.`,
    streaming: false,
  };
  const event = (id: string) => ({
    id: EventId.make(`scoring-proof-${name}-${id}`),
    threadId,
    occurredAt: now,
  });
  const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
    { ...event("thread"), type: "thread.created", payload: thread },
    { ...event("run"), type: "run.updated", payload: run },
    {
      ...event("node"),
      type: "node.updated",
      payload: {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "completed",
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: scopeId,
        startedAt: now,
        completedAt: now,
      },
    },
    {
      ...event("provider-thread"),
      type: "provider-thread.updated",
      payload: {
        id: providerThreadId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: rootNodeId,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    },
    {
      ...event("checkpoint-scope"),
      type: "checkpoint-scope.created",
      payload: {
        id: scopeId,
        threadId,
        runId,
        nodeId: rootNodeId,
        parentScopeId: null,
        providerThreadId,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/fixture",
        createdAt: now,
      },
    },
    {
      ...event("baseline"),
      type: "checkpoint.captured",
      payload: {
        id: CheckpointId.make(`scoring-proof-${name}-baseline`),
        threadId,
        scopeId,
        runId: null,
        nodeId: rootNodeId,
        parentCheckpointId: null,
        ordinalWithinScope: 0,
        appRunOrdinal: null,
        ref: CheckpointRef.make(`scoring-proof-${name}-baseline-ref`),
        status: "ready",
        files: [],
        capturedAt: now,
      },
    },
    { ...event("answer"), type: "turn-item.updated", payload: answer },
  ];
  return {
    scope,
    run,
    answer,
    capture: { threadId, runId, scopeId },
    identity: { pluginId: scoringIdentity.pluginId, domainId: scoringDomain.localId, scope },
    seed: Effect.flatMap(EventSink.EventSinkV2, (sink) => sink.write({ events })),
  };
}
type Fixture = ReturnType<typeof fixture>;

const seedProject = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const commandId = CommandId.make("scoring-proof-create-project");
  yield* sink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.create",
    acceptedAt: now,
    event: {
      eventId: EventId.make("scoring-proof-project-created"),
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
        title: "Result scoring proof",
        workspaceRoot: "/fixture",
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
      },
    },
  });
});

// Only Git capture is replaced. The real capture service writes through EventSink and SQLite.
const gitCapture = Layer.mock(CheckpointService.CheckpointServiceV2)({
  repositoryScopes: () => Effect.succeed([]),
  capturesSoFar: () => Effect.succeed(0),
  capture: ({ scope, runId, nodeId, ordinalWithinScope, appRunOrdinal, capturedAt }) => {
    if (runId === null) return Effect.die("The scoring proof captures only completed runs.");
    return Effect.succeed({
      id: checkpointIdFor(runId),
      threadId: scope.threadId,
      scopeId: scope.id,
      runId,
      nodeId,
      parentCheckpointId: null,
      ordinalWithinScope,
      appRunOrdinal,
      ref: CheckpointRef.make(`ref:${runId}`),
      status: "ready",
      files: [],
      capturedAt,
    });
  },
});

function runtimeLayer(
  filename: string,
  selection: FeaturePluginSelection,
  loader: FeatureRuntime.FeatureRemoteLoader,
  baseUrl: string,
  featureScope?: Scope.Closeable,
) {
  const database = SqlitePersistence.layerFromPath(filename);
  const stores = Layer.mergeAll(
    DomainStore.layer,
    FeatureStateStore.layer,
    EffectOutbox.layer,
    CommandReceiptStore.layer,
    EventStore.layer,
    OrchestrationEventStore.layer,
    ProjectStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ThreadViewers.layer,
    TurnItemPositionStore.layer,
  ).pipe(Layer.provideMerge(database));
  const finalizations = FinalizationContributions.layer.pipe(
    Layer.provideMerge(stores),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
  );
  const infrastructure = Layer.mergeAll(
    finalizations,
    EventSink.layerFromStoresWithFeatures.pipe(Layer.provide(finalizations)),
    DomainRegistry.layer,
    TaskRegistry.layer,
    IdAllocator.layer,
    ThreadCommandExecutor.layer,
    gitCapture,
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  );
  const featureRuntime = FeatureRuntime.layerFromSelectionWithDomains(selection, loader);
  const ownedRuntime =
    featureScope === undefined
      ? featureRuntime
      : Layer.effectContext(Layer.buildWithScope(featureRuntime, featureScope));
  const features = ownedRuntime.pipe(
    Layer.provideMerge(FeatureEvidenceHost.layer.pipe(Layer.provideMerge(infrastructure))),
    Layer.provide(SecureRandom.layerWebCrypto),
  );
  const commands = DomainCommit.layer.pipe(Layer.provideMerge(features));
  const generators = Layer.effect(TextGenerators.TextGenerators, TextGenerators.make).pipe(
    Layer.provide(
      ServerSettings.layerTest({
        textGenerators: {
          [scoringModelSelection.instanceId]: {
            kind: "openaiCompatible",
            baseUrl,
            apiKey: "",
            enabled: true,
          },
        },
      }),
    ),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.mock(SecretResolver.SecretResolver)({})),
  );
  const generation = GenerationPort.layer.pipe(
    Layer.provideMerge(commands),
    Layer.provide(generators),
  );
  const capture = CheckpointCaptureService.layer.pipe(Layer.provide(commands));
  return EffectWorker.layerWithFeaturesAndOptions({ workerId: "scoring-proof-worker" }).pipe(
    Layer.provideMerge(Layer.merge(generation, capture)),
    Layer.provide(
      Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
        execute: Effect.fn("ScoringProof.builtInEffect")((effect) =>
          Effect.fail(
            new EffectWorker.OrchestrationEffectExecutionError({
              effectId: effect.id,
              effectType: effect.request.type,
              cause: "The scoring proof must not enqueue built-in provider work.",
            }),
          ),
        ),
      }),
    ),
  );
}

const receipts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ task_id: string; run_id: string; payload_json: string }>`
    SELECT task_id, run_id, payload_json FROM plugin_finalization_receipts
    WHERE plugin_id = ${scoringIdentity.pluginId} ORDER BY run_id
  `;
});

const read = Effect.fn("ScoringProof.read")(function* (target: Fixture, requestId: string) {
  const runtime = yield* FeatureRuntime.FeatureRuntime;
  return yield* runtime.invoke(
    {
      ...scoringIdentity,
      generation: runtime.catalog[0]!.generation!,
      operationId: "result",
      operationVersion: "1",
      requestId,
      scope: target.scope,
      input: {},
    },
    { ...principal, scopes: [AuthOrchestrationReadScope] },
  );
});

const expectedResult = (target: Fixture) => ({
  ...scoringFixtureReply,
  runId: target.run.id,
  checkpointId: checkpointIdFor(target.run.id),
  evidenceTruncated: false,
});

const checkMcp = Effect.fn("ScoringProof.checkMcp")(function* (target: Fixture) {
  const runtime = yield* FeatureRuntime.FeatureRuntime;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const ui = yield* read(target, "scoring-ui-result");
  const before = yield* DomainCommit.DomainCommit.pipe(
    Effect.flatMap((domain) => domain.snapshot(target.identity)),
  );
  const response = yield* Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server.callTool({
      name: runtime.tools[0]!.name,
      arguments: { threadId: target.scope.threadId, input: {} },
    });
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId,
      capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
      issuedAt: 0,
      requestNamespace: "scoring-proof-mcp",
      thread: undefined,
      client: { sessionId: "scoring-proof-reader", label: "Scoring reader", access: "read-only" },
    }),
    Effect.provideService(
      McpSchema.McpServerClient,
      McpSchema.McpServerClient.of({
        clientId: 1,
        protocolVersion: "2025-06-18",
        clientCapabilities: {},
        clientInfo: { name: "scoring-proof", version: "1.0.0" },
        initializePayload: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "scoring-proof", version: "1.0.0" },
        },
        getClient: Effect.die("unused"),
      }),
    ),
    Effect.provide(
      McpHttpServer.layerFeatureToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(FeatureRuntime.FeatureRuntime, runtime),
            SecureRandom.layerWebCrypto,
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (id) => projections.getThreadShell(id).pipe(Effect.orDie),
            }),
          ),
        ),
      ),
    ),
  );
  const text = yield* Effect.fromNullishOr(
    response.content.find((content) => content.type === "text"),
  ).pipe(Effect.mapError((cause) => new ScoringProofError({ stage: "mcp-response", cause })));
  const mcp = yield* decodeMcpResult(text.text);
  const after = yield* DomainCommit.DomainCommit.pipe(
    Effect.flatMap((domain) => domain.snapshot(target.identity)),
  );
  yield* assert("ui-and-mcp", () => {
    NodeAssert.notEqual(response.isError, true);
    NodeAssert.deepStrictEqual(ui.value, { result: expectedResult(target) });
    NodeAssert.deepStrictEqual(mcp.value, ui.value);
    NodeAssert.deepStrictEqual(after, before);
  });
});

type RemoteModule = typeof import("../../../packages/plugin-thread-context/src/scoringServer.ts");
type Gate = { started: Deferred.Deferred<void>; finish: Deferred.Deferred<void> };

const checkFeatureScoringRuntime = Effect.gen(function* () {
  const artifact = yield* acquireScoringArtifacts(0);
  const release = scoringRelease(artifact.entry);
  const selection = (enabled: boolean): FeaturePluginSelection => ({
    format: 1,
    plugins: [{ enabled, release }],
  });
  const gates = new Map<RunId, Gate>();
  const model = yield* acquireScoringModel(0, (request) =>
    Effect.gen(function* () {
      for (const [runId, gate] of gates) {
        if (!request.messages[0].content.includes(`Run: ${runId}\n`)) continue;
        yield* Deferred.succeed(gate.started, undefined);
        yield* Deferred.await(gate.finish);
      }
    }),
  );
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-scoring-proof-" });
  const filename = path.join(directory, "statev2.sqlite");
  let remote: RemoteModule | undefined;
  const loader: FeatureRuntime.FeatureRemoteLoader = async (selected: FeaturePluginRelease) => {
    const loaded = await loadNodePluginArtifact(
      {
        pluginId: selected.pluginId,
        releaseId: selected.releaseId,
        artifact: selected.artifacts.node,
      },
      featureNodeShares,
    );
    remote = loaded as RemoteModule;
    return loaded;
  };
  const getRemote = () =>
    Effect.fromNullishOr(remote).pipe(
      Effect.mapError((cause) => new ScoringProofError({ stage: "artifact", cause })),
    );
  const active = (featureScope?: Scope.Closeable) =>
    Layer.fresh(runtimeLayer(filename, selection(true), loader, model.baseUrl, featureScope));
  const first = fixture("first");
  const absent = fixture("absent");
  const disabled = fixture("disabled");
  let firstTaskId = "";

  yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const module = yield* getRemote();
    yield* assert("artifact-identity", () => {
      NodeAssert.equal(runtime.catalog[0]?.available, true);
      NodeAssert.equal(module.runtimeIdentity.FeatureInvocation, FeatureInvocation);
      NodeAssert.equal(module.runtimeIdentity.FeatureTaskContext, FeatureTaskContext);
      NodeAssert.equal(module.runtimeIdentity.FeatureGeneration, FeatureGeneration);
      NodeAssert.equal(module.runtimeIdentity.FeatureEvidence, FeatureEvidence);
      NodeAssert.equal(module.runtimeIdentity.effectGen, Effect.gen);
      NodeAssert.equal(module.runtimeIdentity.contextService, Context.Service);
    });
    yield* seedProject;
    yield* first.seed;
    const domainStore = yield* DomainStore.DomainStore;
    const sql = yield* SqlClient.SqlClient;
    yield* domainStore.install(scoringIdentity.pluginId, scoringDomain);
    const legacySnapshot = {
      ...first.identity,
      stateVersion: 1,
      revision: 1,
      state: { epoch: 0, latest: null },
      relations: [],
    };
    const legacySnapshotJson = yield* encodeSnapshot(legacySnapshot);
    yield* sql`INSERT INTO plugin_domain_aggregates(plugin_id, domain_id, thread_id, state_version, revision, snapshot_json)
      VALUES (${scoringIdentity.pluginId}, ${scoringDomain.localId}, ${first.scope.threadId}, 1, 1, ${legacySnapshotJson})`;
    const terminalReceipts = yield* receipts;
    const initial = yield* read(first, "scoring-before-checkpoint");
    const migrated = yield* domainStore.inspect(first.identity);
    const migrationReceipts = yield* sql`SELECT to_version FROM plugin_domain_migrations
      WHERE plugin_id = ${scoringIdentity.pluginId} AND domain_id = ${scoringDomain.localId} AND thread_id = ${first.scope.threadId}`;
    yield* assert("emitted-mutable-state-migration", () => {
      NodeAssert.equal(migrated?.stateVersion, 2);
      NodeAssert.deepStrictEqual(migrated?.state, {
        epoch: 0,
        latest: null,
        outputTokenBudget: 512,
      });
      NodeAssert.deepStrictEqual(migrationReceipts, [{ to_version: 2 }]);
    });
    yield* assert("terminal-is-not-checkpoint-ready", () => {
      NodeAssert.equal(terminalReceipts.length, 0);
      NodeAssert.equal(model.requests().length, 0);
      NodeAssert.deepStrictEqual(initial.value, { result: null });
    });
    const capture = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
    yield* capture.execute(first.capture);
    const committed = yield* receipts;
    yield* capture.execute(first.capture);
    const duplicate = yield* receipts;
    yield* assert("checkpoint-commit-and-duplicate", () => {
      NodeAssert.equal(committed.length, 1);
      NodeAssert.deepStrictEqual(duplicate, committed);
      NodeAssert.equal(model.requests().length, 0);
    });
    const sink = yield* EventSink.EventSinkV2;
    yield* sink.write({
      events: [
        {
          id: EventId.make("scoring-proof-answer-edited-after-checkpoint"),
          type: "turn-item.updated",
          threadId: first.scope.threadId,
          occurredAt: now,
          payload: {
            ...first.answer,
            text: "A later edit must not replace committed scoring evidence.",
          },
        },
      ],
    });
    firstTaskId = committed[0]!.task_id;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const tasks = yield* TaskRegistry.TaskRegistry;
    const claim = yield* outbox.claimNext({
      workerId: "scoring-proof-lost-process",
      pluginTasks: tasks.available(),
    });
    yield* assert("durable-claim", () => {
      NodeAssert.equal(Option.isSome(claim) && claim.value.id, firstTaskId);
      NodeAssert.equal(Option.isSome(claim) && claim.value.attemptCount, 1);
    });
  }).pipe(Effect.provide(active()), Effect.scoped);
  yield* Console.log(
    "Emitted scoring fixture: shared host capabilities; terminal waits for real checkpoint commit; duplicate capture queues once.",
  );

  yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* outbox.reconcileAfterProcessLoss;
    const before = yield* outbox.get(firstTaskId);
    yield* absent.seed;
    const capture = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
    yield* capture.execute(absent.capture);
    const queued = yield* receipts;
    const worked = yield* worker.runOnce();
    const after = yield* outbox.get(firstTaskId);
    yield* assert("missing-handler-recovery", () => {
      NodeAssert.equal(runtime.catalog[0]?.available, false);
      NodeAssert.equal(queued.length, 2);
      NodeAssert.equal(worked, false);
      NodeAssert.deepStrictEqual(after, before);
      NodeAssert.equal(Option.isSome(after) && after.value.status, "pending");
      NodeAssert.equal(Option.isSome(after) && after.value.attemptCount, 1);
      NodeAssert.equal(model.requests().length, 0);
    });
  }).pipe(
    Effect.provide(
      Layer.fresh(
        runtimeLayer(
          filename,
          selection(true),
          async () => {
            throw new Error("The selected scoring artifact is temporarily unavailable.");
          },
          model.baseUrl,
        ),
      ),
    ),
    Effect.scoped,
  );
  yield* Console.log(
    "Emitted scoring fixture: reopened SQLite with missing artifact; admitted checkpoint triggers persist and unavailable work remains unclaimed.",
  );

  yield* Effect.gen(function* () {
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const domain = yield* DomainCommit.DomainCommit;
    const count = yield* worker.drain();
    const firstTask = yield* outbox.get(firstTaskId);
    const snapshot = yield* domain.snapshot(first.identity);
    const otherSnapshot = yield* domain.snapshot(absent.identity);
    const observations = yield* domain.readCommitted(first.identity);
    const module = yield* getRemote();
    yield* assert("generation-and-typed-commit", () => {
      NodeAssert.equal(count, 2);
      NodeAssert.ok(module.runtimeIdentity.counts().evidenceReads >= 2);
      NodeAssert.equal(Option.isSome(firstTask) && firstTask.value.status, "succeeded");
      NodeAssert.equal(Option.isSome(firstTask) && firstTask.value.attemptCount, 2);
      NodeAssert.deepStrictEqual(snapshot.state, {
        epoch: 0,
        latest: expectedResult(first),
        outputTokenBudget: 512,
      });
      NodeAssert.deepStrictEqual(otherSnapshot.state, {
        epoch: 0,
        latest: expectedResult(absent),
        outputTokenBudget: 512,
      });
      NodeAssert.equal(observations.length, 1);
      NodeAssert.equal(observations[0]?.event.localId, "scored");
      NodeAssert.equal(model.requests().length, 2);
      NodeAssert.equal(model.requests()[0]?.model, scoringModelSelection.model);
      NodeAssert.equal(
        model.requests().every((request) => request.max_completion_tokens === 512),
        true,
      );
      NodeAssert.equal(
        model.requests().some(({ messages }) => messages[0].content.includes(first.answer.text)),
        true,
      );
      NodeAssert.equal(
        model.requests().some(({ messages }) => messages[0].content.includes("A later edit")),
        false,
      );
    });
    yield* checkMcp(first);
  }).pipe(Effect.provide(active()), Effect.scoped);
  yield* Console.log(
    "Emitted scoring fixture: real HTTP GenerationPort committed typed scores; UI and registered read-only MCP tool return the same persisted result.",
  );

  yield* Effect.gen(function* () {
    yield* disabled.seed;
    const capture = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
    yield* capture.execute(disabled.capture);
    const queued = yield* receipts;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const worked = yield* worker.runOnce();
    yield* assert("disabled-trigger", () => {
      NodeAssert.equal(queued.length, 2);
      NodeAssert.equal(worked, false);
      NodeAssert.equal(model.requests().length, 2);
    });
  }).pipe(
    Effect.provide(Layer.fresh(runtimeLayer(filename, selection(false), loader, model.baseUrl))),
    Effect.scoped,
  );

  const clearing = fixture("clearing");
  const clearGate = {
    started: yield* Deferred.make<void>(),
    finish: yield* Deferred.make<void>(),
  };
  gates.set(clearing.run.id, clearGate);
  yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const domain = yield* DomainCommit.DomainCommit;
    const capture = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    yield* clearing.seed;
    yield* capture.execute(clearing.capture);
    const rows = yield* receipts;
    const taskId = rows.find((row) => row.run_id === clearing.run.id)!.task_id;
    const running = yield* worker.runOnce().pipe(Effect.forkChild);
    yield* Deferred.await(clearGate.started).pipe(Effect.timeout("10 seconds"));
    const request = {
      ...scoringIdentity,
      ...clearing.identity,
      generation: runtime.catalog[0]!.generation!,
      commandName: "clear",
      commandVersion: "1",
      commandId: CommandId.make("scoring-proof-clear"),
      requestId: "scoring-proof-clear",
      input: {},
    };
    yield* domain.execute(request, principal);
    const duplicate = yield* domain.execute({ ...request, requestId: "clear-replay" }, principal);
    yield* Deferred.succeed(clearGate.finish, undefined);
    yield* Fiber.join(running);
    const task = yield* outbox.get(taskId);
    const snapshot = yield* domain.snapshot(clearing.identity);
    const observations = yield* domain.readCommitted(clearing.identity);
    yield* assert("clear-fences-late-completion", () => {
      NodeAssert.equal(duplicate.replayed, true);
      NodeAssert.equal(Option.isSome(task) && task.value.status, "cancelled");
      NodeAssert.deepStrictEqual(snapshot.state, {
        epoch: 1,
        latest: null,
        outputTokenBudget: 512,
      });
      NodeAssert.equal(observations.length, 1);
      NodeAssert.equal(observations[0]?.event.localId, "cleared");
    });
  }).pipe(Effect.provide(active()), Effect.scoped);
  gates.delete(clearing.run.id);

  const closing = fixture("closing");
  const activationScope = yield* Scope.fork(yield* Effect.scope);
  const closeGate = {
    started: yield* Deferred.make<void>(),
    finish: yield* Deferred.make<void>(),
  };
  gates.set(closing.run.id, closeGate);
  let closingTaskId = "";
  yield* Effect.gen(function* () {
    const registry = yield* DomainRegistry.DomainRegistry;
    const tasks = yield* TaskRegistry.TaskRegistry;
    const capture = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const domain = yield* DomainCommit.DomainCommit;
    const module = yield* getRemote();
    const finalizationsBefore = module.runtimeIdentity.counts().finalizations;
    yield* closing.seed;
    yield* capture.execute(closing.capture);
    closingTaskId = (yield* receipts).find((row) => row.run_id === closing.run.id)!.task_id;
    const running = yield* worker.runOnce().pipe(Effect.forkChild);
    yield* Deferred.await(closeGate.started).pipe(Effect.timeout("10 seconds"));
    yield* Scope.close(activationScope, Exit.void);
    yield* Deferred.succeed(closeGate.finish, undefined);
    yield* Fiber.await(running);
    const task = yield* outbox.get(closingTaskId);
    const observations = yield* domain.readCommitted(closing.identity);
    yield* assert("activation-close-fences-generation", () => {
      NodeAssert.equal(module.runtimeIdentity.counts().finalizations, finalizationsBefore + 1);
      NodeAssert.equal(Option.isSome(task) && task.value.status, "pending");
      NodeAssert.equal(observations.length, 0);
      NodeAssert.equal(tasks.available().length, 0);
      NodeAssert.equal(registry.get(scoringIdentity.pluginId, scoringDomain.localId), undefined);
    });
  }).pipe(Effect.provide(active(activationScope)), Effect.scoped);
  gates.delete(closing.run.id);

  yield* Effect.gen(function* () {
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const domain = yield* DomainCommit.DomainCommit;
    const worked = yield* worker.runOnce();
    const task = yield* outbox.get(closingTaskId);
    const snapshot = yield* domain.snapshot(closing.identity);
    const state = yield* decodeScoringState(snapshot.state);
    const observations = yield* domain.readCommitted(closing.identity);
    yield* assert("closed-activation-recovery", () => {
      NodeAssert.equal(worked, true);
      NodeAssert.equal(Option.isSome(task) && task.value.status, "succeeded");
      NodeAssert.deepStrictEqual(state.latest, expectedResult(closing));
      NodeAssert.equal(observations.length, 1);
    });
  }).pipe(Effect.provide(active()), Effect.scoped);
  yield* Console.log(
    "Emitted scoring fixture: disabled scheduling, clear/duplicate receipt and in-flight activation close fence results; restored handler recovers once.",
  );
});

const command = Command.make(
  "check-feature-scoring-runtime",
  {},
  () => checkFeatureScoringRuntime,
).pipe(
  Command.withDescription(
    "Verify emitted scoring finalization, controlled generation, UI/MCP reads and durable recovery.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
