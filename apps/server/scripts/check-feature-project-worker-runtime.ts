#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId, EventId, ProjectId } from "@t3tools/contracts/baseSchemas";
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
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import { layerCheckoutBytes } from "../testkit/CheckoutBytes.ts";
import * as ServerConfig from "../src/config.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../src/persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as FeatureHostLayers from "../src/plugins/FeatureHostLayers.ts";
import * as FeatureProjectWorkers from "../src/plugins/FeatureProjectWorkers.ts";
import * as FeatureRuntime from "../src/plugins/FeatureRuntime.ts";
import * as FeatureStateStore from "../src/plugins/FeatureStateStore.ts";
import { featureNodeShares } from "../src/plugins/featureShares.ts";
import { loadNodePluginArtifact } from "../src/plugins/nodeArtifact.ts";
import { serveInstalledNode } from "../src/plugins/installedNodeArtifacts.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";

class WorkerProofError extends Schema.TaggedError<
  WorkerProofError,
  { readonly brand: unique symbol }
>()("WorkerProofError", {
  stage: Schema.String,
  cause: Schema.Defect(),
}) {}
const assert = (stage: string, check: () => void) =>
  Effect.try({ try: check, catch: (cause) => new WorkerProofError({ stage, cause }) });
const environmentId = EnvironmentId.make("worker-proof-environment");
const projectId = ProjectId.make("worker-proof-project");
const dynamicProjectId = ProjectId.make("worker-proof-dynamic");

const now = DateTime.makeUnsafe("2026-12-10T00:00:00.000Z");
const iso = DateTime.formatIso(now);
const decodeRead = Schema.decodeUnknownEffect(projectIndexRead.output);
const decodeIndex = Schema.decodeUnknownEffect(ProjectIndex);
type RemoteModule = typeof import("@t3tools/plugin-thread-context/project-worker-server");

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

const storesLayer = (filename: string) =>
  Layer.mergeAll(
    ProjectStore.layer,
    ProjectionStore.layer,
    OrchestrationEventStore.layer,
    FeatureStateStore.layer,
  ).pipe(Layer.provideMerge(SqlitePersistence.layerFromPath(filename)));

export const checkFeatureProjectWorkerRuntime = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-project-worker-proof-" }),
  );
  const database = path.join(root, "statev2.sqlite");
  const workspace = path.join(root, "workspace");
  const relocated = path.join(root, "relocated");
  const neighbor = path.join(root, "neighbor");
  for (const folder of [workspace, relocated, neighbor]) {
    yield* fs.makeDirectory(folder);
    yield* fs.writeFileString(path.join(folder, "source.txt"), "first index");
  }

  const example = yield* path.fromFileUrl(
    new URL("../../../examples/plugin-thread-context/", import.meta.url),
  );
  const resourceRoot = path.join(root, "resources");
  const installed = path.join(
    resourceRoot,
    featureResourceDirectory(projectWorkerIdentity.pluginId, projectWorkerIdentity.releaseId),
  );
  yield* fs.makeDirectory(installed, { recursive: true });
  for (const resource of projectWorkerDeclaration.resources)
    yield* fs.copyFile(
      path.join(example, "resources", resource.path),
      path.join(installed, resource.path),
    );
  const artifacts = path.join(example, "dist", "project-reads");
  const nodeFiles = new Map<string, Uint8Array>();
  for (const file of yield* fs.readDirectory(artifacts, { recursive: true })) {
    const entry = path.join(artifacts, file);
    if ((yield* fs.stat(entry)).type === "File")
      nodeFiles.set("/" + file.split(path.sep).join("/"), yield* fs.readFile(entry));
  }
  const selection = yield* serveInstalledNode({
    nodeFiles,
    selection: {
      format: 1,
      plugins: [{ enabled: true, release: projectWorkerRelease("/mf-manifest.json") }],
    },
  });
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
    const stores = yield* Layer.build(
      FeatureHostLayers.layerProjects.pipe(
        Layer.provide(layerCheckoutBytes),
        Layer.provideMerge(
          Layer.mergeAll(
            storesLayer(database),
            VcsProcess.layer,
            ServerConfig.layerTest(workspace, path.join(root, "home")),
            Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(environmentId),
            }),
            Layer.succeed(
              FeatureRuntime.FeatureResourceRoots,
              new Map([[projectWorkerIdentity.pluginId, resourceRoot]]),
            ),
          ),
        ),
      ),
    );
    if (initialize) yield* createProject(projectId, workspace).pipe(Effect.provide(stores));
    return stores;
  });
  // The plugin gets its own scope, so it can unload while the host services above stay open.
  const loadPlugin = Effect.fn("ProjectWorkerProof.loadPlugin")(function* (
    stores: Effect.Success<ReturnType<typeof openHost>>,
  ) {
    const context = yield* Layer.build(FeatureRuntime.layerFromSelection(selection, loader)).pipe(
      Effect.provide(stores),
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
    const take = () => module.takeProjectWorkerProbe().pipe(Effect.timeout("30 seconds"));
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
    return { take, read };
  });
  const replaceSource = Effect.fn("ProjectWorkerProof.replaceSource")(function* (
    text: string,
    folder = workspace,
  ) {
    yield* fs.writeFileString(path.join(folder, "source.next"), text);
    yield* fs.rename(path.join(folder, "source.next"), path.join(folder, "source.txt"));
  });
  const assertExited = (stage: string, pid: number) =>
    assert(stage, () => NodeAssert.throws(() => process.kill(pid, 0), { code: "ESRCH" }));

  const before = yield* Effect.gen(function* () {
    const stores = yield* openHost(true);
    const workers = Context.get(stores, FeatureProjectWorkers.FeatureProjectWorkers);
    const projects = Context.get(stores, ProjectStore.ProjectStoreV2);
    const unloaded = yield* Effect.gen(function* () {
      const plugin = yield* loadPlugin(stores);
      const initial = yield* plugin.take();
      yield* assert("existing-project-startup", () => {
        NodeAssert.equal(initial.kind, "indexed");
        NodeAssert.equal(initial.projectId, projectId);
        NodeAssert.equal(initial.text, "first index");
        NodeAssert.equal(initial.restored, false);
        NodeAssert.equal(initial.cursorVersion, null);
        NodeAssert.equal(initial.replayed, false);
        NodeAssert.equal(initial.revision, 1);
      });
      yield* replaceSource("updated index");
      const updated = yield* plugin.take();
      const persisted = yield* plugin.read();
      yield* assert("watch-and-project-storage", () => {
        NodeAssert.equal(updated.text, "updated index");
        NodeAssert.equal(updated.version, 2);
        NodeAssert.equal(updated.replayed, false);
        NodeAssert.equal(updated.revision, 2);
        NodeAssert.equal(updated.pid, initial.pid);
        NodeAssert.equal(persisted.index.text, "updated index");
        NodeAssert.equal(persisted.index.model, "project-worker-fixture-v1\n");
        NodeAssert.equal(persisted.revision, updated.revision);
      });

      yield* assert("crash-worker", () => {
        process.kill(updated.pid, "SIGKILL");
      });
      const crashed = yield* plugin.take();
      const recovered = yield* plugin.take();
      yield* assert("worker-crash-recovery", () => {
        NodeAssert.equal(crashed.kind, "stopped");
        NodeAssert.equal(crashed.pid, updated.pid);
        NodeAssert.equal(recovered.kind, "indexed");
        NodeAssert.notEqual(recovered.pid, updated.pid);
        NodeAssert.notEqual(recovered.generation, updated.generation);
        NodeAssert.equal(recovered.cacheDirectory, updated.cacheDirectory);
        NodeAssert.equal(recovered.restored, true);
        NodeAssert.equal(recovered.cursorVersion, updated.version);
        NodeAssert.equal(recovered.version, updated.version);
        NodeAssert.equal(recovered.replayed, true);
        NodeAssert.equal(recovered.revision, updated.revision);
        const statuses = workers.statuses();
        NodeAssert.equal(statuses.length, 1);
        NodeAssert.equal(statuses[0]?.status, "running");
        NodeAssert.equal(statuses[0]?.attempt, 1);
        NodeAssert.equal(statuses[0]?.generation, recovered.generation);
      });
      yield* assertExited("crashed-process-cleanup", updated.pid);
      yield* replaceSource("index after crash");
      const resumed = yield* plugin.take();
      yield* assert("watch-after-crash", () => {
        NodeAssert.equal(resumed.kind, "indexed");
        NodeAssert.equal(resumed.pid, recovered.pid);
        NodeAssert.equal(resumed.text, "index after crash");
        NodeAssert.equal(resumed.version, updated.version + 1);
        NodeAssert.equal(resumed.replayed, false);
        NodeAssert.equal(resumed.revision, updated.revision + 1);
      });
      return { resumed, take: plugin.take };
    }).pipe(Effect.scoped);

    const { resumed } = unloaded;
    const stopped = yield* unloaded.take();
    yield* assertExited("unload-process-cleanup", resumed.pid);
    const project = yield* projects.get(projectId);
    yield* assert("host-survives-unload", () => {
      NodeAssert.equal(stopped.kind, "stopped");
      NodeAssert.equal(stopped.pid, resumed.pid);
      NodeAssert.deepEqual(workers.statuses(), []);
      NodeAssert.equal(Option.isSome(project), true);
    });

    yield* replaceSource("index while unloaded");
    const reloaded = yield* loadPlugin(stores);
    const caughtUp = yield* reloaded.take();
    const persisted = yield* reloaded.read();
    yield* assert("reload-on-running-host", () => {
      NodeAssert.equal(caughtUp.kind, "indexed");
      NodeAssert.notEqual(caughtUp.pid, resumed.pid);
      NodeAssert.notEqual(caughtUp.generation, resumed.generation);
      NodeAssert.equal(caughtUp.restored, true);
      NodeAssert.equal(caughtUp.cursorVersion, resumed.version);
      NodeAssert.equal(caughtUp.text, "index while unloaded");
      NodeAssert.equal(caughtUp.version, resumed.version + 1);
      NodeAssert.equal(caughtUp.replayed, false);
      NodeAssert.equal(caughtUp.revision, resumed.revision + 1);
      NodeAssert.equal(persisted.revision, caughtUp.revision);
      NodeAssert.equal(persisted.index.text, caughtUp.text);
    });
    return caughtUp;
  }).pipe(Effect.scoped);
  yield* assertExited("host-close-process-cleanup", before.pid);

  const after = yield* Effect.gen(function* () {
    const stores = yield* openHost(false);
    const workers = Context.get(stores, FeatureProjectWorkers.FeatureProjectWorkers);
    const plugin = yield* loadPlugin(stores);
    const restored = yield* plugin.take();
    const persisted = yield* plugin.read();
    yield* assert("database-and-cache-restart", () => {
      NodeAssert.equal(restored.restored, true);
      NodeAssert.equal(restored.cursorVersion, before.version);
      NodeAssert.equal(restored.replayed, true);
      NodeAssert.equal(restored.cacheDirectory, before.cacheDirectory);
      NodeAssert.notEqual(restored.generation, before.generation);
      NodeAssert.equal(restored.version, before.version);
      NodeAssert.equal(restored.revision, before.revision);
      NodeAssert.equal(persisted.revision, before.revision);
      NodeAssert.equal(persisted.index.text, before.text);
    });

    // Only the project's root changes: Windows cannot reliably rename a folder being watched.
    yield* changeProject({
      ...projectBase(projectId, "move:project"),
      type: "project.meta-updated",
      payload: { projectId, workspaceRoot: relocated, updatedAt: iso },
    }).pipe(Effect.provide(stores));
    const retired = yield* plugin.take();
    yield* assert("moved-project-stops-old-worker", () => {
      NodeAssert.equal(retired.kind, "stopped");
      NodeAssert.equal(retired.projectId, projectId);
      NodeAssert.equal(retired.pid, restored.pid);
      NodeAssert.equal(retired.generation, restored.generation);
    });
    yield* assertExited("moved-project-process-cleanup", restored.pid);
    const moved = yield* plugin.take();
    const oldCacheExists = yield* fs.exists(restored.cacheDirectory);
    const newCacheExists = yield* fs.exists(moved.cacheDirectory);
    yield* assert("moved-project-starts-new-worker", () => {
      NodeAssert.equal(moved.kind, "indexed");
      NodeAssert.equal(moved.projectId, projectId);
      NodeAssert.notEqual(moved.pid, restored.pid);
      NodeAssert.notEqual(moved.generation, restored.generation);
      NodeAssert.notEqual(moved.cacheDirectory, restored.cacheDirectory);
      NodeAssert.equal(oldCacheExists, false);
      NodeAssert.equal(newCacheExists, true);
      NodeAssert.equal(moved.restored, false);
      NodeAssert.equal(moved.text, "first index");
      NodeAssert.equal(moved.version, 1);
      NodeAssert.equal(moved.replayed, false);
      NodeAssert.equal(moved.revision, restored.revision + 1);
      const statuses = workers.statuses();
      NodeAssert.equal(statuses.length, 1);
      NodeAssert.equal(statuses[0]?.status, "running");
      NodeAssert.equal(statuses[0]?.generation, moved.generation);
    });
    yield* replaceSource("index after move", relocated);
    const followed = yield* plugin.take();
    yield* assert("watch-after-move", () => {
      NodeAssert.equal(followed.kind, "indexed");
      NodeAssert.equal(followed.pid, moved.pid);
      NodeAssert.equal(followed.text, "index after move");
      NodeAssert.equal(followed.version, moved.version + 1);
      NodeAssert.equal(followed.revision, moved.revision + 1);
    });

    yield* createProject(dynamicProjectId, neighbor).pipe(Effect.provide(stores));
    const dynamic = yield* plugin.take();
    yield* assert("dynamic-project-start", () => {
      NodeAssert.equal(dynamic.projectId, dynamicProjectId);
      NodeAssert.notEqual(dynamic.cacheDirectory, followed.cacheDirectory);
      NodeAssert.equal(dynamic.replayed, false);
      NodeAssert.equal(dynamic.revision, 1);
    });
    yield* changeProject({
      ...projectBase(dynamicProjectId, "delete:dynamic"),
      type: "project.deleted",
      payload: { projectId: dynamicProjectId, deletedAt: iso },
    }).pipe(Effect.provide(stores));
    const stopped = yield* plugin.take();
    yield* assert("dynamic-project-cleanup", () => {
      NodeAssert.equal(stopped.kind, "stopped");
      NodeAssert.equal(stopped.projectId, dynamicProjectId);
      NodeAssert.throws(() => process.kill(dynamic.pid, 0), { code: "ESRCH" });
    });
    return followed;
  }).pipe(Effect.scoped);
  yield* assertExited("server-stop-process-cleanup", after.pid);
  yield* Console.log(
    "Emitted project worker: existing and dynamic projects indexed; a killed worker resumed from its cursor; the plugin unloaded and reloaded while the host stayed open; CAS cursor and cache survived SQLite reopen; a moved project got a new worker and lost its old cache; crash, unload, move, deletion and server stop left no worker processes.",
  );
});

const command = Command.make(
  "check-feature-project-worker-runtime",
  {},
  () => checkFeatureProjectWorkerRuntime,
).pipe(
  Command.withDescription(
    "Verify emitted project workers, crash recovery, unload on a running host, project moves, durable index caches and process cleanup.",
  ),
);
if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, SecureRandom.layerWebCrypto),
    ),
    NodeRuntime.runMain,
  );
}
