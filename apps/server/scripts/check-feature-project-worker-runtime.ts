#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthOrchestrationReadScope,
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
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
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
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
const now = DateTime.makeUnsafe("2026-12-10T00:00:00.000Z");
const iso = DateTime.formatIso(now);
const decodeRead = Schema.decodeUnknownEffect(projectIndexRead.output);
const decodeIndex = Schema.decodeUnknownEffect(ProjectIndex);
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
const createUserThread = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const thread: OrchestrationV2AppThread = {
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
  };
  const committed = yield* sql.withTransaction(
    Effect.gen(function* () {
      const stored = yield* events.appendAgentEvents({
        events: [
          {
            id: EventId.make("worker-proof-thread-created"),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: thread,
          },
        ],
      });
      for (const event of stored) yield* threads.apply(event.event);
      return stored;
    }),
  );
  yield* events.publishCommitted(committed);
});

const storesLayer = (filename: string) =>
  Layer.mergeAll(
    ProjectStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    OrchestrationEventStore.layer,
    DomainStore.layer,
    FeatureStateStore.layer,
  ).pipe(Layer.provideMerge(SqlitePersistence.layerFromPath(filename)), Layer.fresh);

export const checkFeatureProjectWorkerRuntime = Effect.gen(function* () {
  const artifact = yield* acquireProjectWorkerArtifacts(0);
  const release = projectWorkerRelease(artifact.entry);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-project-worker-proof-" });
  const database = path.join(root, "statev2.sqlite");
  const resourceRoot = path.join(root, "resources");
  const sourceRoot = path.join(root, "source-resources");
  const installed = path.join(
    sourceRoot,
    featureResourceDirectory(release.pluginId, release.releaseId),
  );
  const fixtureResources = yield* path.fromFileUrl(
    new URL("../../../packages/plugin-thread-context/resources/", import.meta.url),
  );
  const workspace = path.join(root, "workspace");
  yield* fs.makeDirectory(workspace);
  yield* fs.makeDirectory(installed, { recursive: true });
  yield* fs.writeFileString(path.join(workspace, "source.txt"), "first index");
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
  const openHost = Effect.fn("ProjectWorkerProof.openHost")(function* (initialize: boolean) {
    const stores = yield* Layer.build(storesLayer(database));
    if (initialize) yield* createProject(projectId, workspace).pipe(Effect.provide(stores));
    const infrastructure = Layer.mergeAll(
      Layer.succeedContext(stores),
      DomainRegistry.layer,
      TaskRegistry.layer,
      FeatureProjectStorageStore.layer.pipe(Layer.provide(Layer.succeedContext(stores))),
      FeatureEvidenceHost.layer.pipe(
        Layer.provide(Layer.succeedContext(stores)),
        Layer.provide(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(environmentId),
          }),
        ),
      ),
      FeatureProjectWorkers.layerFromCacheRoot(path.join(root, "cache")).pipe(
        Layer.provide(Layer.succeedContext(stores)),
        Layer.provide(
          FeatureWorkerResources.layerFromRoot(resourceRoot).pipe(
            Layer.provide(ProcessRunner.streamLayer),
          ),
        ),
        Layer.provide(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(environmentId),
          }),
        ),
      ),
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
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
    });
    const take = () => module.takeProjectWorkerProbe().pipe(Effect.timeout("10 seconds"));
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
    return { stores, module, take, read };
  });

  const before = yield* Effect.gen(function* () {
    const host = yield* openHost(true);
    const initial = yield* host.take();
    yield* assert("existing-project-startup", () => {
      NodeAssert.equal(initial.kind, "indexed");
      NodeAssert.equal(initial.projectId, projectId);
      NodeAssert.equal(initial.text, "first index");
      NodeAssert.equal(initial.restored, false);
      NodeAssert.equal(initial.worktrees, 0);
    });
    const initialCursor = yield* host.read();
    yield* assert("zero-thread-project-read", () => {
      NodeAssert.equal(initialCursor.revision, initial.revision);
      NodeAssert.equal(initialCursor.index.text, "first index");
      NodeAssert.equal(initialCursor.index.version, 1);
    });
    yield* createUserThread.pipe(Effect.provide(host.stores));
    yield* fs.writeFileString(path.join(workspace, "source.next"), "updated index");
    yield* fs.rename(path.join(workspace, "source.next"), path.join(workspace, "source.txt"));
    const updated = yield* host.take();
    const persisted = yield* host.read();
    yield* assert("watch-and-project-storage", () => {
      NodeAssert.equal(updated.text, "updated index");
      NodeAssert.equal(updated.version, 2);
      NodeAssert.equal(updated.worktrees, 1);
      NodeAssert.deepEqual(updated.canonicalThreads, [threadId]);
      NodeAssert.deepEqual(updated.changedThreads, [threadId]);
      NodeAssert.equal(persisted.index.text, "updated index");
      NodeAssert.equal(persisted.index.model, "project-worker-fixture-v1\n");
      NodeAssert.equal(persisted.revision, updated.revision);
    });
    return updated;
  }).pipe(Effect.scoped);
  yield* assert("unload-process-cleanup", () =>
    NodeAssert.throws(() => process.kill(before.pid, 0)),
  );

  const after = yield* Effect.gen(function* () {
    const host = yield* openHost(false);
    const restored = yield* host.take();
    const persisted = yield* host.read();
    yield* assert("database-and-cache-restart", () => {
      NodeAssert.equal(restored.restored, true);
      NodeAssert.equal(restored.cacheDirectory, before.cacheDirectory);
      NodeAssert.notEqual(restored.generation, before.generation);
      NodeAssert.equal(restored.version, before.version);
      NodeAssert.equal(restored.revision, before.revision);
      NodeAssert.equal(persisted.revision, before.revision);
      NodeAssert.equal(persisted.index.text, "updated index");
    });
    yield* createProject(dynamicProjectId, workspace).pipe(Effect.provide(host.stores));
    const dynamic = yield* host.take();
    yield* assert("dynamic-project-start", () => {
      NodeAssert.equal(dynamic.projectId, dynamicProjectId);
      NodeAssert.notEqual(dynamic.cacheDirectory, restored.cacheDirectory);
    });
    yield* changeProject({
      ...projectBase(dynamicProjectId, "delete:dynamic"),
      type: "project.deleted",
      payload: { projectId: dynamicProjectId, deletedAt: iso },
    }).pipe(Effect.provide(host.stores));
    const stopped = yield* host.take();
    yield* assert("dynamic-project-cleanup", () => {
      NodeAssert.equal(stopped.kind, "stopped");
      NodeAssert.equal(stopped.projectId, dynamicProjectId);
      NodeAssert.throws(() => process.kill(dynamic.pid, 0));
    });
    return restored;
  }).pipe(Effect.scoped);
  yield* assert("server-stop-process-cleanup", () =>
    NodeAssert.throws(() => process.kill(after.pid, 0)),
  );
  yield* Console.log(
    "Emitted project worker: existing and dynamic projects indexed; the index was read with no thread in scope; CAS cursor and cache survived SQLite reopen; unload, deletion and server stop terminated owned children.",
  );
});

const command = Command.make(
  "check-feature-project-worker-runtime",
  {},
  () => checkFeatureProjectWorkerRuntime,
).pipe(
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
