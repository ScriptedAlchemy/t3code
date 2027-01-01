#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { PluginOperationResult } from "@t3tools/contracts/plugins";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { FeatureTaskContext } from "@t3tools/plugin-api/feature-domain";
import { FeatureGeneration } from "@t3tools/plugin-api/feature-generation";
import type { FeaturePluginSelection } from "@t3tools/plugin-api/feature-release";
import { FeatureInvocation } from "@t3tools/plugin-api/feature-server";
import {
  ScoringState,
  scoringDomain,
  scoringIdentity,
  scoringModelSelection,
} from "@t3tools/plugin-thread-context/scoring-metadata";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- This artifact proof only calls the server registered through McpHttpServer's checked feature toolkit below.
import * as McpServer from "effect/ai/McpServer";
import * as Command from "effect/cli/Command";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SqlClient from "effect/sql/SqlClient";

import { acquireThreadContextArtifacts } from "../../../examples/plugin-thread-context/scripts/artifacts.ts";
import {
  acquireScoringModel,
  scoringFixtureApiKey,
  scoringFixtureReply,
} from "../../../examples/plugin-thread-context/scripts/scoring-model.ts";
import { featurePluginSmokeSelection } from "../../../scripts/feature-plugin-smoke-selection.ts";
import { readFeatureScoringSmokeEvidence } from "../../../scripts/lib/featureScoringSmokeEvidence.ts";
import { seedFeatureScoringSmoke } from "./seed-feature-scoring-smoke.ts";
import * as ServerConfig from "../src/config.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as McpHttpServer from "../src/mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../src/mcp/McpInvocationContext.ts";
import * as CheckpointCaptureService from "../src/orchestration-v2/CheckpointCaptureService.ts";
import * as CheckpointService from "../src/orchestration-v2/CheckpointService.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../src/orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../src/orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../src/orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ContextCoordinator from "../src/plugins/ContextCoordinator.ts";
import * as DomainCommit from "../src/plugins/DomainCommit.ts";
import * as FeatureHostLayers from "../src/plugins/FeatureHostLayers.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";
import * as NativeInputAccess from "../src/plugins/NativeInputAccess.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as FeatureProviders from "../src/textGeneration/FeatureProviders.ts";
import * as TextGenerators from "../src/textGeneration/TextGenerators.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";

class ScoringProofError extends Schema.TaggedError<
  ScoringProofError,
  { readonly brand: unique symbol }
>()("ScoringProofError", { stage: Schema.String, cause: Schema.Defect() }) {}

const assert = <A>(stage: string, check: () => A) =>
  Effect.try({ try: check, catch: (cause) => new ScoringProofError({ stage, cause }) });
const decodeMcpResult = Schema.decodeUnknownEffect(Schema.fromJsonString(PluginOperationResult));
const decodeScoringState = Schema.decodeUnknownEffect(ScoringState);

const environmentId = EnvironmentId.make("scoring-proof-environment");
const projectId = ProjectId.make("scoring-proof-project");
const providerInstanceId = ProviderInstanceId.make("codex");
const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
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

// Only Git capture is replaced. The real capture service commits through EventSink and SQLite.
const gitCapture = Layer.mock(CheckpointService.CheckpointServiceV2)({
  repositoryScopes: () => Effect.succeed([]),
  capturesSoFar: () => Effect.succeed(0),
  hitSizeLimit: () => Effect.succeed(false),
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

/** The server's feature host on one SQLite file, with a configured HTTP generator only. */
function runtimeLayer(
  filename: string,
  selection: FeaturePluginSelection,
  baseUrl: string,
  options: { loader?: FeatureRuntime.FeatureRemoteLoader; baseDir?: string; modelUse?: boolean },
) {
  const settings = ServerSettings.layerTest({
    textGenerators: {
      [scoringModelSelection.instanceId]: {
        kind: "openaiCompatible",
        baseUrl,
        apiKey: scoringFixtureApiKey,
        enabled: true,
      },
    },
    // Plugin model use is off until the user turns it on.
    ...(options.modelUse !== false && {
      pluginGeneration: { [scoringIdentity.pluginId]: { enabled: true } },
    }),
  });
  const generators = TextGenerators.layer.pipe(
    Layer.provide(settings),
    Layer.provide(FetchHttpClient.layer),
  );
  // Provider sessions are out of scope: the fixture may only reach its configured generator.
  const noProviders = Layer.mock(FeatureProviders.FeatureProviders)({});
  const host = EffectWorker.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        EffectOutbox.layer,
        ContextCoordinator.layer,
        // Built-in provider work must never run in this proof.
        Layer.mock(EffectWorker.OrchestrationEffectExecutorV2)({}),
        FeatureHostLayers.layerTasks.pipe(
          Layer.provideMerge(RuntimeLayer.layerEventSink),
          Layer.provide(Layer.mergeAll(noProviders, generators, settings)),
        ),
      ),
    ),
    Layer.provideMerge(FeatureHostLayers.layerProjects),
    Layer.provideMerge(FeatureHostLayers.layerEvents),
    Layer.provide(NativeInputAccess.layerTest(undefined)),
  );
  const features = FeatureRuntime.layerFromSelection(selection, options.loader).pipe(
    Layer.provideMerge(host),
  );
  const capture = CheckpointCaptureService.layer.pipe(
    Layer.provide(Layer.mergeAll(gitCapture, IdAllocator.layer, ThreadCommandExecutor.layer)),
  );
  return capture.pipe(
    Layer.provideMerge(features),
    Layer.provideMerge(
      Layer.mergeAll(FeatureStateStore.layer, ProjectStore.layer, ProjectionStore.layer),
    ),
    Layer.provide(
      options.baseDir
        ? ServerEnvironment.layerIdentity
        : Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(environmentId),
          }),
    ),
    Layer.provide(SecureRandom.layerWebCrypto),
    Layer.provide(
      ServerConfig.layerTest("/fixture", options.baseDir ?? { prefix: "scoring-proof-" }),
    ),
    Layer.provide(VcsProcess.layer),
    Layer.provideMerge(SqlitePersistence.layerFromPath(filename)),
    Layer.provide(NodeCrypto.layer),
  );
}

const receipts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ task_id: string; run_id: string }>`
    SELECT task_id, run_id FROM plugin_finalization_receipts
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

const mcpClient = McpSchema.McpServerClient.of({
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
});

/** The UI RPC read and the registered read-only MCP tool must return one persisted result. */
const checkUiAndMcp = Effect.fn("ScoringProof.checkUiAndMcp")(function* (target: Fixture) {
  const runtime = yield* FeatureRuntime.FeatureRuntime;
  const commits = yield* DomainCommit.DomainCommit;
  const ui = yield* read(target, "scoring-ui-result");
  const before = yield* commits.snapshot(target.identity);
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
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
    Effect.provide(
      McpHttpServer.layerFeatureToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(FeatureRuntime.FeatureRuntime, runtime),
            SecureRandom.layerWebCrypto,
            // Peer reads need linked environments, which this proof never configures.
            Layer.mock(ThreadManagement.ThreadManagementService)({}),
          ),
        ),
      ),
    ),
  );
  const text = yield* Effect.fromNullishOr(
    response.content.find((content) => content.type === "text"),
  ).pipe(Effect.mapError((cause) => new ScoringProofError({ stage: "mcp-response", cause })));
  const mcp = yield* decodeMcpResult(text.text);
  const after = yield* commits.snapshot(target.identity);
  yield* assert("ui-and-mcp", () => {
    NodeAssert.notEqual(response.isError, true);
    NodeAssert.deepStrictEqual(ui.value, { result: expectedResult(target) });
    NodeAssert.deepStrictEqual(mcp.value, ui.value);
    NodeAssert.deepStrictEqual(after, before);
  });
});

const checkPackagedScoring = Effect.fn("ScoringProof.packaged")(function* (
  selection: FeaturePluginSelection,
  scoringEntry: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-launch-" });
  const baseDir = path.join(home, "t3");
  const filename = path.join(baseDir, "userdata/statev2.sqlite");
  const fixture = yield* path.fromFileUrl(
    new URL("../../../scripts/fixtures/desktop-launch/statev2.sqlite", import.meta.url),
  );
  yield* fs.makeDirectory(path.dirname(filename), { recursive: true });
  yield* fs.copyFile(fixture, filename);
  const seed = yield* seedFeatureScoringSmoke(filename, scoringEntry);
  const model = yield* acquireScoringModel(0);
  yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const count = yield* worker.drain();
    const active = (pluginId: string) =>
      assert("packaged-activation", () => {
        const plugin = runtime.catalog.find((entry) => entry.pluginId === pluginId);
        NodeAssert.ok(plugin?.available && plugin.generation, `${pluginId} must be active`);
        return {
          pluginId,
          releaseId: plugin.releaseId,
          hostApiVersion: plugin.hostApiVersion,
          generation: plugin.generation,
        };
      });
    const context = yield* active("t3/thread-context");
    const scoring = yield* active(scoringIdentity.pluginId);
    const durable = yield* assert("packaged-checkpoint-recovery", () => {
      NodeAssert.equal(count, 1);
      const requests = model.requests();
      NodeAssert.equal(requests.length, 1);
      const prompt = requests[0]!.messages[0].content;
      NodeAssert.ok(prompt.includes(seed.checkpointId));
      NodeAssert.ok(prompt.includes(seed.resultText));
      return readFeatureScoringSmokeEvidence(filename, seed);
    });
    const scope = {
      environmentId: EnvironmentId.make(seed.environmentId),
      projectId: ProjectId.make(seed.projectId),
      threadId: ThreadId.make(seed.threadId),
    };
    const invoke = (plugin: typeof context, operationId: string) =>
      runtime.invoke(
        {
          ...plugin,
          operationId,
          operationVersion: "1",
          requestId: `packaged-${operationId}`,
          scope,
          input: {},
        },
        { ...principal, scopes: [AuthOrchestrationReadScope] },
      );
    const score = yield* invoke(scoring, "result");
    const thread = yield* invoke(context, "thread-context");
    yield* assert("packaged-readback", () => {
      NodeAssert.deepStrictEqual(score.value, { result: durable.completion.receipt.value });
      NodeAssert.partialDeepStrictEqual(thread.value, {
        ...scope,
        threadTitle: "Release launch check",
      });
    });
  }).pipe(Effect.provide(runtimeLayer(filename, selection, model.baseUrl, { baseDir })));
  yield* Console.log(
    `Both packaged plugins served reads. One request scored ${scoringFixtureReply.score}/100 with trigger and completion receipts, a scored event and a notice.`,
  );
}, Effect.scoped);

type RemoteModule = typeof import("../../../examples/plugin-thread-context/src/scoringServer.ts");
type Gate = { started: Deferred.Deferred<void>; finish: Deferred.Deferred<void> };

const checkFeatureScoringRuntime = Effect.gen(function* () {
  const artifact = yield* acquireThreadContextArtifacts(0);
  const packaged = featurePluginSmokeSelection(artifact.entry, { scoring: true });
  const { release } = yield* Effect.fromNullishOr(
    packaged.plugins.find(({ release }) => release.pluginId === scoringIdentity.pluginId),
  );
  yield* checkPackagedScoring(packaged, release.artifacts.node.entry);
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
  const loader: FeatureRuntime.FeatureRemoteLoader = async (selected) => {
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
  const session = (enabled: boolean, load = loader, modelUse = true) =>
    Layer.fresh(
      runtimeLayer(filename, selection(enabled), model.baseUrl, { loader: load, modelUse }),
    );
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
      NodeAssert.equal(module.runtimeIdentity.effectGen, Effect.gen);
      NodeAssert.equal(module.runtimeIdentity.contextService, Context.Service);
    });
    yield* seedProject;
    yield* first.seed;
    const terminalReceipts = yield* receipts;
    const initial = yield* read(first, "scoring-before-checkpoint");
    yield* assert("terminal-is-not-checkpoint-ready", () => {
      NodeAssert.equal(terminalReceipts.length, 0);
      NodeAssert.equal(model.requests().length, 0);
      NodeAssert.deepStrictEqual(initial.value, { result: null });
    });
    const capture = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
    yield* capture.execute(first.capture);
    const committed = yield* receipts;
    yield* capture.execute(first.capture);
    yield* assert("checkpoint-commit-and-duplicate", () => {
      NodeAssert.equal(committed.length, 1);
      NodeAssert.equal(model.requests().length, 0);
    });
    NodeAssert.deepStrictEqual(yield* receipts, committed);
    // Evidence is frozen at the checkpoint: a later edit must not reach the model.
    const sink = yield* EventSink.EventSinkV2;
    yield* sink.write({
      events: [
        {
          id: EventId.make("scoring-proof-answer-edited-after-checkpoint"),
          type: "turn-item.updated",
          threadId: first.scope.threadId,
          occurredAt: now,
          payload: { ...first.answer, text: "A later edit must not replace committed evidence." },
        },
      ],
    });
    firstTaskId = committed[0]!.task_id;
  }).pipe(Effect.provide(session(true)), Effect.scoped);
  yield* Console.log(
    "Emitted scoring fixture: host singletons shared; terminal waits for the committed checkpoint; duplicate capture queues once.",
  );

  yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* absent.seed;
    const capture = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
    yield* capture.execute(absent.capture);
    const queued = yield* receipts;
    const worked = yield* worker.runOnce();
    const task = yield* outbox.get(firstTaskId);
    yield* assert("missing-artifact-keeps-work-queued", () => {
      NodeAssert.equal(runtime.catalog[0]?.available, false);
      NodeAssert.equal(queued.length, 2);
      NodeAssert.equal(worked, false);
      NodeAssert.equal(Option.isSome(task) && task.value.status, "pending");
      NodeAssert.equal(model.requests().length, 0);
    });
  }).pipe(
    Effect.provide(
      session(true, async () => {
        throw new Error("The selected scoring artifact is temporarily unavailable.");
      }),
    ),
    Effect.scoped,
  );
  yield* Console.log(
    "Emitted scoring fixture: after restart without the artifact, checkpoint triggers persist and no unverified code runs.",
  );

  yield* Effect.gen(function* () {
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const commits = yield* DomainCommit.DomainCommit;
    const count = yield* worker.drain();
    const firstTask = yield* outbox.get(firstTaskId);
    const snapshot = yield* commits.snapshot(first.identity);
    const otherSnapshot = yield* commits.snapshot(absent.identity);
    const observations = yield* commits.readCommitted(first.identity);
    const requests = model.requests();
    yield* assert("limited-generation-and-durable-score", () => {
      NodeAssert.equal(count, 2);
      NodeAssert.equal(Option.isSome(firstTask) && firstTask.value.status, "succeeded");
      NodeAssert.deepStrictEqual(snapshot.state, { epoch: 0, latest: expectedResult(first) });
      NodeAssert.deepStrictEqual(otherSnapshot.state, { epoch: 0, latest: expectedResult(absent) });
      NodeAssert.deepStrictEqual(
        observations.map(({ event }) => event.localId),
        ["scored"],
      );
      NodeAssert.equal(requests.length, 2);
      NodeAssert.ok(requests.every(({ model }) => model === scoringModelSelection.model));
      NodeAssert.ok(
        requests.some(({ messages }) => messages[0].content.includes(first.answer.text)),
      );
      NodeAssert.ok(!requests.some(({ messages }) => messages[0].content.includes("A later edit")));
    });
    yield* checkUiAndMcp(first);
  }).pipe(Effect.provide(session(true)), Effect.scoped);
  yield* Console.log(
    "Emitted scoring fixture: the configured HTTP generator scored committed evidence; UI and MCP read the same persisted result.",
  );

  yield* Effect.gen(function* () {
    yield* disabled.seed;
    const capture = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
    yield* capture.execute(disabled.capture);
    const queued = yield* receipts;
    yield* assert("disabled-queues-nothing", () => {
      NodeAssert.equal(queued.length, 2);
      NodeAssert.equal(model.requests().length, 2);
    });
  }).pipe(Effect.provide(session(false)), Effect.scoped);

  const refused = fixture("refused");
  let refusedTaskId = "";
  yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    yield* refused.seed;
    const capture = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
    yield* capture.execute(refused.capture);
    refusedTaskId = (yield* receipts).find((row) => row.run_id === refused.run.id)!.task_id;
    const count = yield* worker.drain();
    const task = yield* outbox.get(refusedTaskId);
    const result = yield* read(refused, "scoring-refused");
    yield* assert("model-use-off-ends-the-task-once", () => {
      NodeAssert.equal(runtime.catalog[0]?.usesModels, true);
      NodeAssert.equal(count, 1);
      NodeAssert.ok(Option.isSome(task));
      NodeAssert.equal(task.value.status, "failed");
      NodeAssert.equal(task.value.attemptCount, 1);
      NodeAssert.equal(model.requests().length, 2);
      NodeAssert.deepStrictEqual(result.value, { result: null });
    });
  }).pipe(Effect.provide(session(true, loader, false)), Effect.scoped);

  yield* Effect.gen(function* () {
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const sql = yield* SqlClient.SqlClient;
    const count = yield* worker.drain();
    const reservations = yield* sql`SELECT 1 FROM t3_feature_provider_dispatches
      WHERE task_id = ${refusedTaskId}`;
    yield* assert("refused-task-stays-ended", () => {
      NodeAssert.equal(count, 0);
      NodeAssert.equal(reservations.length, 0);
      NodeAssert.equal(model.requests().length, 2);
    });
  }).pipe(Effect.provide(session(true)), Effect.scoped);
  yield* Console.log(
    "Emitted scoring fixture: with plugin model use off, the task ends after one attempt without a request, and stays ended after a restart with model use on.",
  );

  const clearing = fixture("clearing");
  const gate = { started: yield* Deferred.make<void>(), finish: yield* Deferred.make<void>() };
  gates.set(clearing.run.id, gate);
  yield* Effect.gen(function* () {
    const runtime = yield* FeatureRuntime.FeatureRuntime;
    const commits = yield* DomainCommit.DomainCommit;
    const capture = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    yield* clearing.seed;
    yield* capture.execute(clearing.capture);
    const taskId = (yield* receipts).find((row) => row.run_id === clearing.run.id)!.task_id;
    const running = yield* worker.runOnce().pipe(Effect.forkChild);
    yield* Deferred.await(gate.started).pipe(Effect.timeout("10 seconds"));
    const request = {
      ...scoringIdentity,
      domainId: scoringDomain.localId,
      scope: clearing.scope,
      generation: runtime.catalog[0]!.generation!,
      commandName: "clear",
      commandVersion: "1",
      commandId: CommandId.make("scoring-proof-clear"),
      requestId: "scoring-proof-clear",
      input: {},
    };
    yield* commits.execute(request, principal);
    const replay = yield* commits.execute({ ...request, requestId: "clear-replay" }, principal);
    yield* Deferred.succeed(gate.finish, undefined);
    yield* Fiber.join(running);
    const task = yield* outbox.get(taskId);
    const state = yield* decodeScoringState((yield* commits.snapshot(clearing.identity)).state);
    const observations = yield* commits.readCommitted(clearing.identity);
    yield* assert("clear-fences-pending-generation", () => {
      NodeAssert.equal(replay.replayed, true);
      NodeAssert.equal(Option.isSome(task) && task.value.status, "cancelled");
      NodeAssert.deepStrictEqual(state, { epoch: 1, latest: null });
      NodeAssert.deepStrictEqual(
        observations.map(({ event }) => event.localId),
        ["cleared"],
      );
    });
    const cleared = yield* read(clearing, "scoring-after-clear");
    yield* assert("clear-reads-empty", () => {
      NodeAssert.deepStrictEqual(cleared.value, { result: null });
    });
  }).pipe(Effect.provide(session(true)), Effect.scoped);
  gates.delete(clearing.run.id);
  yield* Console.log(
    "Emitted scoring fixture: disable queues nothing; Clear during a pending model call cancels the task and no late score lands.",
  );
});

const command = Command.make(
  "check-feature-scoring-runtime",
  {},
  () => checkFeatureScoringRuntime,
).pipe(
  Command.withDescription(
    "Verify emitted checkpoint scoring, limited configured generation, durable results, UI/MCP reads and Clear.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
