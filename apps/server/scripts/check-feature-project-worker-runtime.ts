#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationReadScope,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  OrchestrationV2ExecutionNodeJson,
  OrchestrationV2ProviderThreadJson,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import {
  FeatureProjectEvidence,
  type FeatureProjectEvidenceChangesQuery,
} from "@t3tools/plugin-api/feature-evidence";
import {
  FeatureProjectStorage,
  FeatureProjectStorageWriter,
} from "@t3tools/plugin-api/feature-project-storage";
import {
  FeatureProjectWorker,
  FeatureProjectWorkerResources,
} from "@t3tools/plugin-api/feature-project-workers";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
import {
  ProjectIndex,
  ProjectIndexCheckpoint,
  projectIndexRead,
  projectWorkerDeclaration,
  projectWorkerIdentity,
  projectWorkerRelease,
} from "@t3tools/plugin-thread-context/project-worker-metadata";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import { acquireProjectWorkerArtifacts } from "../../../packages/plugin-thread-context/scripts/artifacts.ts";
import { stageSelectedFeatureResources } from "../../../scripts/lib/feature-resource-staging.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../src/persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as DomainRegistry from "../src/plugins/DomainRegistry.ts";
import * as DomainStore from "../src/plugins/DomainStore.ts";
import * as FeatureProjectStorageStore from "../src/plugins/FeatureProjectStorageStore.ts";
import * as FeatureProjectWorkers from "../src/plugins/FeatureProjectWorkers.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";
import * as FeatureWorkerResources from "../src/plugins/FeatureWorkerResources.ts";
import * as FeatureEvidenceHost from "../src/plugins/FeatureEvidenceHost.ts";
import * as TaskRegistry from "../src/plugins/TaskRegistry.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";
import * as ProcessRunner from "../src/processRunner.ts";

class WorkerProofError extends Schema.TaggedError<WorkerProofError>()("WorkerProofError", {
  stage: Schema.String,
  cause: Schema.Defect(),
}) {}
const assert = (stage: string, check: () => void) =>
  Effect.try({ try: check, catch: (cause) => new WorkerProofError({ stage, cause }) });
const environmentId = EnvironmentId.make("worker-proof-environment");
const projectId = ProjectId.make("worker-proof-project");
const dynamicProjectId = ProjectId.make("worker-proof-dynamic");
const threadId = ThreadId.make("worker-proof-user-thread");
const movedThreadId = ThreadId.make("worker-proof-user-thread-moved");
const newOwner = ThreadId.make("worker-proof-user-thread-owner");
const messageId = MessageId.make("worker-proof-message");
const requestId = RuntimeRequestId.make("worker-proof-request");
const externalProjectId = ProjectId.make("worker-proof-external-project");
const externalThreadId = ThreadId.make("worker-proof-external-thread");
const nodeId = NodeId.make("worker-proof-node");
const providerThreadId = ProviderThreadId.make("worker-proof-provider-thread");
const now = DateTime.makeUnsafe("2026-12-10T00:00:00.000Z");
const iso = DateTime.formatIso(now);
const decodeRead = Schema.decodeUnknownEffect(projectIndexRead.output);
const decodeIndex = Schema.decodeUnknownEffect(ProjectIndexCheckpoint);
const decodeNode = Schema.decodeEffect(Schema.fromJsonString(OrchestrationV2ExecutionNodeJson));
const decodeProviderThread = Schema.decodeEffect(
  Schema.fromJsonString(OrchestrationV2ProviderThreadJson),
);
const encodeSelection = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeTarget = Schema.decodeUnknownEffect(
  Schema.Struct({
    platform: Schema.Literals(["linux", "darwin", "win32"]),
    architecture: Schema.Literals(["x64", "arm64"]),
  }),
);
type RemoteModule =
  typeof import("../../../packages/plugin-thread-context/src/projectWorkerServer.ts");

const changeProject = Effect.fn("ProjectWorkerProof.changeProject")(function* (
  event: OrchestrationEventStore.UnsequencedProjectEvent,
) {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const stored = yield* sql.withTransaction(
    Effect.gen(function* () {
      const stored = yield* events.appendProjectEvent(event);
      yield* projects.apply(stored);
      return stored;
    }),
  );
  yield* events.publishCommitted([stored]);
});
const projectBase = (id: ProjectId, key: string) => ({
  eventId: EventId.make(key),
  aggregateKind: "project" as const,
  aggregateId: id,
  commandId: null,
  causationEventId: null,
  correlationId: null,
  metadata: {},
  occurredAt: iso,
});
const createProject = (id: ProjectId, workspaceRoot: string) =>
  changeProject({
    ...projectBase(id, `create:${id}`),
    type: "project.created",
    payload: {
      projectId: id,
      title: "Worker proof",
      workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: iso,
      updatedAt: iso,
    },
  });
const commitThreadEvents = Effect.fn("ProjectWorkerProof.commitThreadEvents")(function* (
  changes: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const committed = yield* sql.withTransaction(
    Effect.gen(function* () {
      const stored = yield* events.appendAgentEvents({ events: changes });
      for (const event of stored) yield* threads.apply(event.event);
      return stored;
    }),
  );
  yield* events.publishCommitted(committed);
});
const userThread = (projectId: ProjectId, threadId: ThreadId): OrchestrationV2AppThread => ({
  id: threadId,
  projectId,
  title: "Worker proof reader",
  createdBy: "user",
  creationSource: "web",
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "default" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  branch: "main",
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
});
const createUserThread = (projectId: ProjectId, threadId: ThreadId) =>
  commitThreadEvents([
    {
      id: EventId.make(threadId + ":created"),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: userThread(projectId, threadId),
    },
  ]);

const updateConversation = (status: "pending" | "resolved") =>
  commitThreadEvents([
    {
      id: EventId.make("message:" + status),
      type: "message.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: messageId,
        threadId,
        createdBy: "agent",
        creationSource: "provider",
        role: "assistant",
        runId: null,
        nodeId: null,
        attachments: [],
        streaming: false,
        createdAt: now,
        updatedAt: now,
        text: status === "pending" ? "original message" : "edited message",
      },
    },
    {
      id: EventId.make("request:" + status),
      type: "runtime-request.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: requestId,
        nodeId,
        kind: "user_input",
        status,
        providerTurnId: null,
        nativeRequestRef: null,
        responseCapability: { type: "message" },
        createdAt: now,
        resolvedAt: status === "pending" ? null : now,
      },
    },
  ]);

const updateExecution = (
  eventThreadId: ThreadId,
  nodeStatus: OrchestrationV2ExecutionNode["status"],
  providerStatus: OrchestrationV2ProviderThread["status"],
) =>
  commitThreadEvents([
    {
      id: EventId.make(nodeId + ":" + nodeStatus),
      type: "node.updated",
      threadId: eventThreadId,
      occurredAt: now,
      payload: {
        id: nodeId,
        threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: "tool_call",
        status: nodeStatus,
        countsForRun: false,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    },
    {
      id: EventId.make(providerThreadId + ":" + providerStatus),
      type: "provider-thread.updated",
      threadId: eventThreadId,
      occurredAt: now,
      payload: {
        id: providerThreadId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerSessionId: null,
        appThreadId: providerStatus === "active" ? null : newOwner,
        ownerNodeId: providerStatus === "active" ? nodeId : null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: providerStatus,
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: now,
        updatedAt: now,
      },
    },
  ]);

const readCanonicalExecution = Effect.fn("ProjectWorkerProof.readCanonicalExecution")(function* (
  initial: boolean,
) {
  const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
  const source = host.bind({
    scope: { environmentId, projectId, threadId },
    version: "3",
    isCurrent: Effect.succeed(true),
  });
  const { revision } = yield* source.readWorkspace;
  const node = yield* source.readRecord({
    kind: "node",
    id: nodeId,
    revision,
    offset: 0,
    limit: 8_192,
  });
  const owner = host.bind({
    scope: { environmentId, projectId, threadId: initial ? threadId : newOwner },
    version: "3",
    isCurrent: Effect.succeed(true),
  });
  const provider = yield* owner.readRecord({
    kind: "provider-thread",
    id: providerThreadId,
    revision: (yield* owner.readWorkspace).revision,
    offset: 0,
    limit: 8_192,
  });
  const { status: nodeStatus } = yield* decodeNode(node.json);
  const { status: providerStatus } = yield* decodeProviderThread(provider.json);
  const empty = {
    messages: [],
    nodes: [],
    subagents: [],
    runtimeRequests: [],
    providerThreads: [],
  };
  const providerThreads = [{ id: providerThreadId, status: providerStatus }];
  return [
    {
      ...empty,
      threadId,
      messages: [
        {
          id: messageId,
          sha256: initial
            ? "291bf326bfbfe221d34e09a6267b920b248b2ae7b7198fe98a21148484b6ece0"
            : "2c36b721fad5fed26d42e592ca2e030cfa17fbf6c3af7952f913e655956d8a92",
        },
      ],
      nodes: [{ id: nodeId, status: nodeStatus }],
      runtimeRequests: [{ id: requestId, status: initial ? "pending" : "resolved" }],
      providerThreads: initial ? providerThreads : [],
    },
    ...(initial ? [{ ...empty, threadId: movedThreadId }] : []),
    { ...empty, threadId: newOwner, providerThreads: initial ? [] : providerThreads },
  ];
});

const storesLayer = (filename: string) =>
  Layer.mergeAll(
    ProjectStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    OrchestrationEventStore.layer,
    DomainStore.layer,
    FeatureStateStore.layer,
  ).pipe(Layer.provideMerge(SqlitePersistence.layerFromPath(filename)), Layer.fresh);

const Baseline = Schema.fromJsonString(
  Schema.Struct({
    probe: Schema.Struct({
      cacheDirectory: Schema.String,
      generation: Schema.String,
      version: Schema.Int,
    }),
    persisted: Schema.Struct({ revision: Schema.Int, index: ProjectIndexCheckpoint }),
  }),
);

const encodeBaseline = Schema.encodeEffect(Baseline);
const decodeBaseline = Schema.decodeEffect(Baseline);
const decodePublishedIndex = Schema.decodeEffect(Schema.fromJsonString(ProjectIndex));

const runProof = Effect.fn("ProjectWorkerProof.run")(function* (root: string, seed: boolean) {
  const artifact = yield* acquireProjectWorkerArtifacts(0);
  const release = projectWorkerRelease(artifact.entry);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseline = path.join(root, "before.json");
  const database = path.join(root, "statev2.sqlite");
  const resourceRoot = path.join(root, "resources");
  const workspace = path.join(root, "workspace");
  const movedWorkspace = path.join(root, "moved-workspace");
  if (seed) {
    const sourceRoot = path.join(root, "source-resources");
    const installed = path.join(
      sourceRoot,
      featureResourceDirectory(release.pluginId, release.releaseId),
    );
    const fixtureResources = yield* path.fromFileUrl(
      new URL("../../../packages/plugin-thread-context/resources/", import.meta.url),
    );
    yield* fs.makeDirectory(workspace);
    yield* fs.makeDirectory(movedWorkspace);
    yield* fs.makeDirectory(installed, { recursive: true });
    yield* fs.writeFileString(path.join(workspace, "source.txt"), "first index");
    yield* fs.writeFileString(path.join(movedWorkspace, "source.txt"), "moved index");
    for (const resource of projectWorkerDeclaration.resources)
      yield* fs.copyFile(
        path.join(fixtureResources, resource.path),
        path.join(installed, resource.path),
      );
    const target = yield* decodeTarget({
      platform: yield* HostProcess.Platform,
      architecture: yield* HostProcess.Architecture,
    });
    const selection = yield* encodeSelection({ format: 1, plugins: [{ enabled: true, release }] });
    yield* stageSelectedFeatureResources(resourceRoot, target.platform, target.architecture).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              T3CODE_FEATURE_PLUGINS: selection,
              T3CODE_PLUGIN_RESOURCE_ROOT: sourceRoot,
            },
          }),
        ),
      ),
    );
  }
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
      Effect.mapError((cause) => new WorkerProofError({ stage: "artifact", cause })),
    );
  const openHost = Effect.fn("ProjectWorkerProof.openHost")(function* (
    initialize: boolean,
    pauseBeforeCommit?: Deferred.Deferred<string | undefined>,
  ) {
    const stores = yield* Layer.build(storesLayer(database));
    if (initialize) yield* createProject(projectId, workspace).pipe(Effect.provide(stores));
    const environment = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    });
    const evidenceLayer = FeatureEvidenceHost.layer.pipe(
      Layer.provide(Layer.succeedContext(stores)),
      Layer.provide(environment),
    );
    const waiting = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    let emptyPages = 0;
    const evidence = Layer.effect(
      FeatureEvidenceHost.FeatureEvidenceHost,
      Effect.map(FeatureEvidenceHost.FeatureEvidenceHost, (host) => ({
        ...host,
        bindProject: (input) => {
          const worker = host.bindProject(input);
          if (input.projectId !== projectId) return worker;
          return {
            ...worker,
            readChanges: Effect.fn("ProjectWorkerProof.readChanges")(function* (
              query: FeatureProjectEvidenceChangesQuery,
            ) {
              const page = yield* worker.readChanges({ ...query, limit: 1 });
              if (page.completeness === "more" && page.items.length === 0) emptyPages++;
              if (pauseBeforeCommit) {
                yield* Deferred.succeed(pauseBeforeCommit, query.cursor);
                return yield* Effect.never;
              }
              return page;
            }),
            awaitChange: Effect.fn("ProjectWorkerProof.awaitChange")(
              function* (cursor: string) {
                if (initialize) {
                  yield* Deferred.succeed(waiting, undefined);
                  yield* Deferred.await(resume);
                }
                yield* worker.awaitChange(cursor);
              },
              Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
            ),
          };
        },
      })),
    ).pipe(Layer.provide(evidenceLayer));
    const infrastructure = Layer.mergeAll(
      Layer.succeedContext(stores),
      DomainRegistry.layer,
      TaskRegistry.layer,
      FeatureProjectStorageStore.layer.pipe(Layer.provide(Layer.succeedContext(stores))),
      evidence,
      FeatureProjectWorkers.layerFromCacheRoot(path.join(root, "cache")).pipe(
        Layer.provide(Layer.succeedContext(stores)),
        Layer.provide(
          FeatureWorkerResources.layerFromRoot(resourceRoot).pipe(
            Layer.provide(ProcessRunner.streamLayer),
          ),
        ),
        Layer.provide(environment),
      ),
      environment,
    );
    const context = yield* Layer.build(
      FeatureRuntime.layerFromSelectionWithDomains(
        { format: 1, plugins: [{ enabled: true, release }] },
        loader,
      ).pipe(Layer.provideMerge(infrastructure)),
    );
    const runtime = Context.get(context, FeatureRuntime.FeatureRuntime);
    const module = yield* getRemote();
    yield* assert("identity", () => {
      NodeAssert.equal(runtime.catalog[0]?.available, true);
      NodeAssert.equal(module.runtimeIdentity.FeatureProjectWorker, FeatureProjectWorker);
      NodeAssert.equal(
        module.runtimeIdentity.FeatureProjectWorkerResources,
        FeatureProjectWorkerResources,
      );
      NodeAssert.equal(module.runtimeIdentity.FeatureProjectStorage, FeatureProjectStorage);
      NodeAssert.equal(
        module.runtimeIdentity.FeatureProjectStorageWriter,
        FeatureProjectStorageWriter,
      );
      NodeAssert.equal(module.runtimeIdentity.streamRunForEach, Stream.runForEach);
      NodeAssert.equal(module.runtimeIdentity.FeatureProjectEvidence, FeatureProjectEvidence);
    });
    const take = Effect.fn("ProjectWorkerProof.take")(function* (
      expectedProject: ProjectId | undefined,
    ) {
      while (true) {
        const probe = yield* module.takeProjectWorkerProbe();
        if (expectedProject === undefined || probe.projectId === expectedProject) return probe;
      }
    }, Effect.timeout("10 seconds"));
    const read = Effect.fn("ProjectWorkerProof.read")(function* () {
      const result = yield* runtime.invoke(
        {
          ...projectWorkerIdentity,
          generation: runtime.catalog[0]!.generation!,
          operationId: projectIndexRead.localId,
          operationVersion: "1",
          requestId: "project-worker-read",
          scope: { type: "project", environmentId, projectId },
          input: {},
        },
        { sessionId: "worker-proof-reader", scopes: [AuthOrchestrationReadScope] },
      );
      const page = yield* decodeRead(result.value);
      const record = yield* Effect.fromNullishOr(page.record).pipe(
        Effect.mapError((cause) => new WorkerProofError({ stage: "cursor", cause })),
      );
      return { revision: page.revision, index: yield* decodeIndex(record.value) };
    });
    const fresh = readCanonicalExecution(initialize).pipe(Effect.provide(context));
    return {
      stores,
      take,
      read,
      fresh,
      waiting,
      resume,
      interrupted,
      emptyPages: () => emptyPages,
    };
  });

  if (seed) {
    const before = yield* Effect.gen(function* () {
      const host = yield* openHost(true);
      const initial = yield* host.take(projectId);
      yield* assert("existing-project-startup", () => {
        NodeAssert.equal(initial.kind, "indexed");
        NodeAssert.equal(initial.projectId, projectId);
        NodeAssert.equal(initial.text, "first index");
        NodeAssert.equal(initial.restored, false);
        NodeAssert.equal(initial.worktrees, 0);
        NodeAssert.equal(initial.evidenceRebuilt, true);
      });
      const initialCursor = yield* host.read();
      yield* assert("zero-thread-project-read", () => {
        NodeAssert.equal(initialCursor.revision, initial.revision);
        NodeAssert.equal(initialCursor.index.text, "first index");
        NodeAssert.equal(initialCursor.index.version, 1);
      });
      yield* Deferred.await(host.waiting).pipe(Effect.timeout("10 seconds"));
      yield* Effect.gen(function* () {
        for (const id of [threadId, movedThreadId, newOwner])
          yield* createUserThread(projectId, id);
        yield* updateExecution(threadId, "running", "active");
        yield* updateConversation("pending");
      }).pipe(Effect.provide(host.stores));
      yield* Deferred.succeed(host.resume, undefined);
      const woke = yield* host.take(projectId);
      yield* assert("coalesced-commits-between-read-and-wait", () => {
        NodeAssert.equal(woke.version, initial.version);
        NodeAssert.equal(woke.revision, initial.revision + 1);
        NodeAssert.deepEqual(woke.changedThreads, [threadId, movedThreadId, newOwner]);
      });
      yield* fs.writeFileString(path.join(workspace, "source.next"), "updated index");
      yield* fs.rename(path.join(workspace, "source.next"), path.join(workspace, "source.txt"));
      const updated = yield* host.take(projectId);
      const persisted = yield* host.read();
      const fresh = yield* host.fresh;
      yield* assert("watch-and-project-storage", () => {
        NodeAssert.equal(updated.text, "updated index");
        NodeAssert.equal(updated.version, 2);
        NodeAssert.equal(updated.worktrees, 3);
        NodeAssert.deepEqual(updated.canonicalThreads, [threadId, movedThreadId, newOwner]);
        NodeAssert.deepEqual(updated.changedThreads, []);
        NodeAssert.equal(persisted.index.text, "updated index");
        NodeAssert.equal(persisted.index.model, "project-worker-fixture-v1\n");
        NodeAssert.equal(persisted.revision, updated.revision);
        NodeAssert.equal(updated.evidenceRebuilt, false);
        NodeAssert.equal(persisted.index.evidence?.generation, 2);
        NodeAssert.deepEqual(persisted.index.evidence?.threads, fresh);
        NodeAssert.equal(persisted.index.evidence?.threads[0]?.nodes[0]?.status, "running");
        NodeAssert.equal(
          persisted.index.evidence?.threads[0]?.providerThreads[0]?.status,
          "active",
        );
      });
      return { probe: updated, persisted, interrupted: host.interrupted };
    }).pipe(Effect.scoped);
    yield* Deferred.await(before.interrupted).pipe(Effect.timeout("10 seconds"));
    yield* assert("unload-process-cleanup", () =>
      NodeAssert.throws(() => process.kill(before.probe.pid, 0)),
    );

    yield* fs.writeFileString(baseline, yield* encodeBaseline(before));
    return;
  }

  const before = yield* decodeBaseline(yield* fs.readFileString(baseline));
  yield* fs.writeFileString(path.join(workspace, "source.txt"), "offline index");
  yield* Effect.gen(function* () {
    yield* createProject(externalProjectId, workspace);
    yield* createUserThread(externalProjectId, externalThreadId);
    yield* updateConversation("resolved");
    yield* commitThreadEvents([
      {
        id: EventId.make("move:thread"),
        type: "thread.metadata-updated",
        threadId: movedThreadId,
        occurredAt: now,
        payload: userThread(externalProjectId, movedThreadId),
      },
    ]);
    yield* updateExecution(externalThreadId, "completed", "idle");
  }).pipe(Effect.provide(storesLayer(database)), Effect.scoped);

  yield* Effect.gen(function* () {
    const paused = yield* Deferred.make<string | undefined>();
    const host = yield* openHost(false, paused);
    const resumeCursor = yield* Deferred.await(paused).pipe(Effect.timeout("10 seconds"));
    const persisted = yield* host.read();
    const published = yield* decodePublishedIndex(
      yield* fs.readFileString(path.join(before.probe.cacheDirectory, "index.json")),
    );
    yield* assert("interrupted-refresh-keeps-the-previous-checkpoint", () => {
      NodeAssert.equal(published.version, before.probe.version + 1);
      NodeAssert.equal(published.text, "offline index");
      NodeAssert.ok(resumeCursor);
      NodeAssert.equal(resumeCursor, before.persisted.index.evidence?.cursor);
      NodeAssert.deepEqual(persisted, before.persisted);
    });
  }).pipe(Effect.scoped);

  const after = yield* Effect.gen(function* () {
    const host = yield* openHost(false);
    const restored = yield* host.take(projectId);
    const persisted = yield* host.read();
    const fresh = yield* host.fresh;
    yield* assert("offline-execution-evidence-resume", () => {
      NodeAssert.equal(restored.restored, true);
      NodeAssert.equal(restored.cacheDirectory, before.probe.cacheDirectory);
      NodeAssert.notEqual(restored.generation, before.probe.generation);
      NodeAssert.equal(restored.version, before.probe.version + 1);
      NodeAssert.ok(host.emptyPages() > 0);
      NodeAssert.equal(restored.evidenceRebuilt, false);
      NodeAssert.deepEqual(restored.changedThreads, [threadId, movedThreadId, newOwner]);
      NodeAssert.deepEqual(restored.canonicalThreads, [threadId, newOwner]);
      NodeAssert.equal(persisted.revision, before.persisted.revision + 1);
      NodeAssert.equal(restored.revision, persisted.revision);
      NodeAssert.equal(persisted.index.text, "offline index");
      NodeAssert.notEqual(
        persisted.index.evidence?.cursor,
        before.persisted.index.evidence?.cursor,
      );
      NodeAssert.equal(persisted.index.evidence?.generation, 3);
      NodeAssert.deepEqual(persisted.index.evidence?.threads, fresh);
      NodeAssert.equal(persisted.index.evidence?.threads[0]?.nodes[0]?.status, "completed");
      NodeAssert.equal(persisted.index.evidence?.threads[1]?.providerThreads[0]?.status, "idle");
    });
    return { probe: restored, persisted };
  }).pipe(Effect.scoped);

  yield* Effect.gen(function* () {
    const host = yield* openHost(false);
    const restored = yield* host.take(projectId);
    const persisted = yield* host.read();
    yield* assert("reopening-a-committed-checkpoint", () => {
      NodeAssert.equal(restored.evidenceRebuilt, false);
      NodeAssert.deepEqual(restored.changedThreads, []);
      NodeAssert.deepEqual(persisted, after.persisted);
    });
  }).pipe(Effect.scoped);

  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE orchestration_v2_projection_metadata
      SET last_sequence = (SELECT MAX(sequence) FROM orchestration_events)
      WHERE projection_name = 'execution-evidence-covered-after'`;
  }).pipe(Effect.provide(storesLayer(database)), Effect.scoped);
  const coverage = yield* Effect.gen(function* () {
    const host = yield* openHost(false);
    const rebuild = yield* host.take(projectId);
    const persisted = yield* host.read();
    yield* assert("changed-coverage-clean-rebuild-matches-resume", () => {
      NodeAssert.equal(rebuild.evidenceRebuilt, true);
      NodeAssert.equal(persisted.revision, after.persisted.revision + 1);
      NodeAssert.equal(persisted.index.evidence?.generation, 4);
      NodeAssert.deepEqual(
        persisted.index.evidence?.threads,
        after.persisted.index.evidence?.threads,
      );
    });
    return persisted;
  }).pipe(Effect.scoped);

  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    yield* updateExecution(externalThreadId, "failed", "error");
    const through = yield* events.latestApplicationSequence;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`DELETE FROM orchestration_events WHERE sequence <= ${through}`;
        yield* sql`INSERT OR REPLACE INTO orchestration_v2_projection_metadata
        (projection_name, schema_version, last_sequence, updated_at)
        VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 1, ${through}, ${iso})`;
      }),
    );
  }).pipe(Effect.provide(storesLayer(database)), Effect.scoped);

  const last = yield* Effect.gen(function* () {
    const host = yield* openHost(false);
    const rebuilt = yield* host.take(projectId);
    const persisted = yield* host.read();
    const fresh = yield* host.fresh;
    yield* assert("pruned-evidence-cursor-rebuild", () => {
      NodeAssert.equal(rebuilt.evidenceRebuilt, true);
      NodeAssert.equal(persisted.revision, coverage.revision + 1);
      NodeAssert.equal(persisted.index.evidence?.generation, 5);
      NodeAssert.deepEqual(persisted.index.evidence?.threads, fresh);
      NodeAssert.equal(persisted.index.evidence?.threads[0]?.nodes[0]?.status, "failed");
      NodeAssert.equal(persisted.index.evidence?.threads[1]?.providerThreads[0]?.status, "error");
    });

    yield* changeProject({
      ...projectBase(projectId, "move:project"),
      type: "project.meta-updated",
      payload: { projectId, workspaceRoot: movedWorkspace, updatedAt: iso },
    }).pipe(Effect.provide(host.stores));
    const movedStop = yield* host.take(projectId);
    const moved = yield* host.take(projectId);
    const movedPersisted = yield* host.read();
    const movedFresh = yield* host.fresh;
    yield* assert("workspace-root-rebuild", () => {
      NodeAssert.equal(movedStop.kind, "stopped");
      NodeAssert.throws(() => process.kill(rebuilt.pid, 0));
      NodeAssert.equal(moved.restored, false);
      NodeAssert.equal(moved.evidenceRebuilt, true);
      NodeAssert.notEqual(moved.cacheDirectory, rebuilt.cacheDirectory);
      NodeAssert.equal(movedPersisted.index.text, "moved index");
      NodeAssert.equal(movedPersisted.index.evidence?.generation, 6);
      NodeAssert.deepEqual(movedPersisted.index.evidence?.threads, movedFresh);
    });

    yield* createProject(dynamicProjectId, workspace).pipe(Effect.provide(host.stores));
    const dynamic = yield* host.take(dynamicProjectId);
    yield* assert("dynamic-project-start", () => {
      NodeAssert.equal(dynamic.projectId, dynamicProjectId);
      NodeAssert.notEqual(dynamic.cacheDirectory, moved.cacheDirectory);
    });
    yield* changeProject({
      ...projectBase(dynamicProjectId, "delete:dynamic"),
      type: "project.deleted",
      payload: { projectId: dynamicProjectId, deletedAt: iso },
    }).pipe(Effect.provide(host.stores));
    const stopped = yield* host.take(dynamicProjectId);
    yield* assert("dynamic-project-cleanup", () => {
      NodeAssert.equal(stopped.kind, "stopped");
      NodeAssert.equal(stopped.projectId, dynamicProjectId);
      NodeAssert.throws(() => process.kill(dynamic.pid, 0));
    });
    return moved;
  }).pipe(Effect.scoped);
  yield* assert("server-stop-process-cleanup", () =>
    NodeAssert.throws(() => process.kill(last.pid, 0)),
  );
  yield* Effect.gen(function* () {
    const host = yield* openHost(false);
    const pair = Effect.gen(function* () {
      const first = yield* host.take(undefined);
      const second = yield* host.take(undefined);
      return first.projectId === projectId
        ? { idle: first, active: second }
        : { idle: second, active: first };
    });
    const ready = yield* pair;
    const unrelated = ThreadId.make("worker-proof-unrelated");
    yield* createUserThread(externalProjectId, unrelated).pipe(Effect.provide(host.stores));
    const active = yield* host.take(undefined);
    const idleIndex = yield* host.read();
    yield* assert("targeted-project-wake", () => {
      NodeAssert.equal(ready.idle.projectId, projectId);
      NodeAssert.equal(ready.active.projectId, externalProjectId);
      NodeAssert.equal(active.projectId, externalProjectId);
      NodeAssert.deepEqual(active.changedThreads, [unrelated]);
      NodeAssert.equal(active.revision, ready.active.revision + 1);
      NodeAssert.equal(idleIndex.revision, ready.idle.revision);
    });

    const local = ThreadId.make("worker-proof-local");
    yield* createUserThread(projectId, local).pipe(Effect.provide(host.stores));
    const resumed = yield* host.take(undefined);
    yield* assert("idle-project-resumes-on-own-change", () => {
      NodeAssert.equal(resumed.projectId, projectId);
      NodeAssert.deepEqual(resumed.changedThreads, [local]);
      NodeAssert.equal(resumed.revision, ready.idle.revision + 1);
    });
    yield* Console.log("Each project advanced once on its own thread change.");
  }).pipe(Effect.scoped);
  yield* Console.log(
    "The emitted project worker resumed across host processes, matched a clean rebuild after offline changes, rebuilt on coverage, pruning and root changes, and closed owned processes.",
  );
});

export const checkFeatureProjectWorkerRuntime = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-project-worker-proof-" });
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const executable = yield* HostProcess.ExecutablePath;
  const script = yield* path.fromFileUrl(new URL(import.meta.url));
  const child = yield* spawner.spawn(
    ChildProcess.make(executable, [script, "seed", "--root", root], {
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
      forceKillAfter: "5 seconds",
    }),
  );
  const exitCode = yield* child.exitCode;
  yield* assert("separate-host-process", () => {
    NodeAssert.notEqual(child.pid, process.pid);
    NodeAssert.equal(exitCode, 0);
  });
  yield* runProof(root, false);
});

const command = Command.make(
  "check-feature-project-worker-runtime",
  {},
  () => checkFeatureProjectWorkerRuntime,
).pipe(
  Command.withSubcommands([
    Command.make("seed", { root: Flag.String("root") }, ({ root }) => runProof(root, true)),
  ]),
  Command.withDescription(
    "Verify emitted project workers, durable index caches and owned process cleanup.",
  ),
);
if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, SecureRandom.layerWebCrypto),
    ),
    NodeRuntime.runMain,
  );
}
