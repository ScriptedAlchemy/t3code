#!/usr/bin/env node

import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationReadScope, EnvironmentId, EventId, ProjectId } from "@t3tools/contracts";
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
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../src/config.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../src/persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as FeatureHostLayers from "../src/plugins/FeatureHostLayers.ts";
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
  const neighbor = path.join(root, "neighbor");
  for (const folder of [workspace, neighbor]) {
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
    return { stores, take, read };
  });

  const before = yield* Effect.gen(function* () {
    const host = yield* openHost(true);
    const initial = yield* host.take();
    yield* assert("existing-project-startup", () => {
      NodeAssert.equal(initial.kind, "indexed");
      NodeAssert.equal(initial.projectId, projectId);
      NodeAssert.equal(initial.text, "first index");
      NodeAssert.equal(initial.restored, false);
      NodeAssert.equal(initial.cursorVersion, null);
      NodeAssert.equal(initial.replayed, false);
      NodeAssert.equal(initial.revision, 1);
    });
    yield* fs.writeFileString(path.join(workspace, "source.next"), "updated index");
    yield* fs.rename(path.join(workspace, "source.next"), path.join(workspace, "source.txt"));
    const updated = yield* host.take();
    const persisted = yield* host.read();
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
    return updated;
  }).pipe(Effect.scoped);
  yield* assert("unload-process-cleanup", () =>
    NodeAssert.throws(() => process.kill(before.pid, 0), { code: "ESRCH" }),
  );

  const after = yield* Effect.gen(function* () {
    const host = yield* openHost(false);
    const restored = yield* host.take();
    const persisted = yield* host.read();
    yield* assert("database-and-cache-restart", () => {
      NodeAssert.equal(restored.restored, true);
      NodeAssert.equal(restored.cursorVersion, before.version);
      NodeAssert.equal(restored.replayed, true);
      NodeAssert.equal(restored.cacheDirectory, before.cacheDirectory);
      NodeAssert.notEqual(restored.generation, before.generation);
      NodeAssert.equal(restored.version, before.version);
      NodeAssert.equal(restored.revision, before.revision);
      NodeAssert.equal(persisted.revision, before.revision);
      NodeAssert.equal(persisted.index.text, "updated index");
    });
    yield* createProject(dynamicProjectId, neighbor).pipe(Effect.provide(host.stores));
    const dynamic = yield* host.take();
    yield* assert("dynamic-project-start", () => {
      NodeAssert.equal(dynamic.projectId, dynamicProjectId);
      NodeAssert.notEqual(dynamic.cacheDirectory, restored.cacheDirectory);
      NodeAssert.equal(dynamic.replayed, false);
      NodeAssert.equal(dynamic.revision, 1);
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
      NodeAssert.throws(() => process.kill(dynamic.pid, 0), { code: "ESRCH" });
    });
    return restored;
  }).pipe(Effect.scoped);
  yield* assert("server-stop-process-cleanup", () =>
    NodeAssert.throws(() => process.kill(after.pid, 0), { code: "ESRCH" }),
  );
  yield* Console.log(
    "Emitted project worker: existing and dynamic projects indexed; CAS cursor and cache survived SQLite reopen; unload, deletion and server stop terminated owned children.",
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
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, SecureRandom.layerWebCrypto),
    ),
    NodeRuntime.runMain,
  );
}
