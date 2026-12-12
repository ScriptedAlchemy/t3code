import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, EventId, ProjectId } from "@t3tools/contracts";
import { FeatureProjectEvidence } from "@t3tools/plugin-api/feature-evidence";
import {
  FeatureProjectWorker,
  type FeatureProjectWorkerImplementation,
} from "@t3tools/plugin-api/feature-project-workers";
import {
  FeatureProjectStorage,
  FeatureProjectStorageWriter,
  type FeatureProjectStorageError,
} from "@t3tools/plugin-api/feature-project-storage";
import {
  FeatureServiceInvocation,
  FeatureServiceError,
} from "@t3tools/plugin-api/feature-services";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectStorage from "./FeatureProjectStorageStore.ts";
import * as Workers from "./FeatureProjectWorkers.ts";
import * as WorkerResources from "./FeatureWorkerResources.ts";
import * as EvidenceHost from "./FeatureEvidenceHost.ts";

const environmentId = EnvironmentId.make("worker-environment");
const identity = { pluginId: "test/project-worker", releaseId: "v1", hostApiVersion: "1" };
const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const now = "2026-12-10T00:00:00.000Z";
const collection = {
  declaration: { localId: "progress", schemaVersion: 1, minimumReaderVersion: 1, migrations: [] },
  schema: Schema.Struct({ root: Schema.String }),
  migrations: [],
};
const platform = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layerDigest,
  SecureRandom.layerWebCrypto,
);
const stores = Layer.mergeAll(
  ProjectStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  OrchestrationEventStore.layer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const append = Effect.fn("ProjectWorkers.test.append")(function* (
  change: Parameters<
    OrchestrationEventStore.OrchestrationEventStore["Service"]["appendProjectEvent"]
  >[0],
) {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const event = yield* sql.withTransaction(
    Effect.gen(function* () {
      const event = yield* events.appendProjectEvent(change);
      yield* projects.apply(event);
      return event;
    }),
  );
  yield* events.publishCommitted([event]);
});
const base = (projectId: ProjectId, key: string) => ({
  eventId: EventId.make(key),
  aggregateKind: "project" as const,
  aggregateId: projectId,
  occurredAt: now,
  commandId: null,
  causationEventId: null,
  correlationId: null,
  metadata: {},
});
const create = (projectId: ProjectId, root: string) =>
  append({
    ...base(projectId, `create:${projectId}`),
    type: "project.created",
    payload: {
      projectId,
      title: projectId,
      workspaceRoot: root,
      defaultModelSelection: null,
      scripts: [],
      createdAt: now,
      updatedAt: now,
    },
  });
const harness = Effect.fn("ProjectWorkers.test.harness")(function* (
  subscriptionGate?: Deferred.Deferred<void>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "project-worker-test-" });
  const infrastructure = yield* Layer.build(stores.pipe(Layer.fresh));
  const events = Context.get(infrastructure, OrchestrationEventStore.OrchestrationEventStore);
  const resources = WorkerResources.layerFromRoot(undefined).pipe(
    Layer.provide(ProcessRunner.streamLayer),
  );
  const selectedEvents: OrchestrationEventStore.OrchestrationEventStore["Service"] =
    subscriptionGate === undefined
      ? events
      : {
          ...events,
          streamProjectedApplicationEvents: (input) =>
            Stream.unwrap(
              Deferred.await(subscriptionGate).pipe(
                Effect.as(events.streamProjectedApplicationEvents(input)),
              ),
            ),
        };
  const host = yield* Layer.build(
    Layer.mergeAll(
      Workers.layerFromCacheRoot(path.join(root, "cache")),
      ProjectStorage.layer,
      EvidenceHost.layer,
    ).pipe(
      Layer.provide(
        Layer.succeedContext(
          Context.add(
            infrastructure,
            OrchestrationEventStore.OrchestrationEventStore,
            selectedEvents,
          ),
        ),
      ),
      Layer.provide(resources),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
    ),
  );
  return {
    root,
    infrastructure,
    host: Context.get(host, Workers.FeatureProjectWorkers),
    storage: Context.get(host, ProjectStorage.FeatureProjectStorageStore),
    evidence: Context.get(host, EvidenceHost.FeatureEvidenceHost),
  };
});

describe("project worker lifetimes", () => {
  it.live(
    "starts existing projects, catches startup creates, fences unload and preserves restart cursors and caches",
    () =>
      Effect.gen(function* () {
        const subscriptionGate = yield* Deferred.make<void>();
        const fixture = yield* harness(subscriptionGate);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* create(projectA, fixture.root).pipe(Effect.provide(fixture.infrastructure));
        const binding = fixture.storage.bind({
          pluginId: identity.pluginId,
          environmentId,
          collections: [collection],
          isCurrent: () => true,
        });
        type Ready = {
          context: FeatureProjectWorker["Service"];
          evidence: FeatureProjectEvidence["Service"];
          replayed: boolean;
          cached: boolean;
          late: Effect.Effect<unknown, FeatureProjectStorageError>;
        };
        const ready = yield* Queue.bounded<Ready>(16);
        const stopped = yield* Queue.bounded<ProjectId>(16);
        const worker: FeatureProjectWorkerImplementation = {
          declaration: {
            localId: "index",
            version: 1,
            evidence: { version: "1" },
            restart: { attempts: 0, delayMs: 100 },
          },
          run: Effect.gen(function* () {
            const context = yield* FeatureProjectWorker;
            const evidence = yield* FeatureProjectEvidence;
            yield* evidence.readChanges({ limit: 1 });
            const reader = yield* FeatureProjectStorage;
            const writer = yield* FeatureProjectStorageWriter;
            const invocation = yield* Effect.context<FeatureServiceInvocation>();
            const page = yield* reader.list("progress", {});
            const receipt = yield* writer.commit("progress", {
              mutationId: `${context.cache.revision}:initial`,
              expectedRevision: page.revision,
              changes: [
                { type: "put", key: "cursor", value: { root: context.project.workspaceRoot } },
              ],
            });
            const cached = yield* fs.exists(path.join(context.cache.directory, "cursor"));
            if (!cached)
              yield* fs.writeFileString(
                path.join(context.cache.directory, "cursor"),
                "durable index bytes",
              );
            const late = writer
              .commit("progress", {
                mutationId: "late",
                expectedRevision: receipt.revision,
                changes: [{ type: "put", key: "late", value: { root: "stale" } }],
              })
              .pipe(Effect.provide(invocation));
            yield* Effect.addFinalizer(() => Queue.offer(stopped, context.project.projectId));
            yield* Queue.offer(ready, {
              context,
              evidence,
              replayed: receipt.replayed,
              cached,
              late,
            });
            return yield* Effect.never;
          }),
        };
        const register = (scope: Scope.Closeable) =>
          fixture.host
            .register({
              ...identity,
              workers: [worker],
              projectStorage: binding,
              services: {
                resolve: () => Effect.fail(new FeatureServiceError({ reason: "undeclared" })),
              },
              state: {
                snapshot: {
                  pluginId: identity.pluginId,
                  namespace: "worker",
                  schemaVersion: 1,
                  minimumReaderVersion: 1,
                  value: null,
                },
              },
              isCurrent: () => true,
              evidence: fixture.evidence.bindProject,
            })
            .pipe(Scope.provide(scope));
        const parentScope = yield* Effect.scope;
        const lifetime = yield* Scope.fork(parentScope);
        yield* register(lifetime);
        const first = yield* Queue.take(ready);
        expect(first.context.project.projectId).toBe(projectA);
        expect(first.cached).toBe(false);
        expect(first.replayed).toBe(false);
        expect(yield* first.context.worktrees({})).toEqual({ items: [], complete: true });
        yield* create(projectB, fixture.root).pipe(Effect.provide(fixture.infrastructure));
        yield* Deferred.succeed(subscriptionGate, undefined);
        const second = yield* Queue.take(ready);
        expect(second.context.project.projectId).toBe(projectB);
        expect(second.context.cache.directory).not.toBe(first.context.cache.directory);
        yield* append({
          ...base(projectB, "delete:b"),
          type: "project.deleted",
          payload: { projectId: projectB, deletedAt: now },
        }).pipe(Effect.provide(fixture.infrastructure));
        expect(yield* Queue.take(stopped)).toBe(projectB);
        expect(Result.isFailure(yield* second.late.pipe(Effect.result))).toBe(true);
        const beforeClose = yield* first.evidence.readChanges({ limit: 1 });
        const idle = yield* first.evidence
          .awaitChange(beforeClose.cursor)
          .pipe(Effect.result, Effect.forkChild);
        yield* Scope.close(lifetime, Exit.void);
        const stoppedWait = yield* Fiber.join(idle);
        expect(Result.isFailure(stoppedWait) && stoppedWait.failure.reason).toBe("stale");
        expect(yield* Queue.take(stopped)).toBe(projectA);
        expect(Result.isFailure(yield* first.late.pipe(Effect.result))).toBe(true);
        expect(Result.isFailure(yield* first.context.worktrees({}).pipe(Effect.result))).toBe(true);
        expect((yield* first.evidence.readChanges({ limit: 1 }).pipe(Effect.flip)).reason).toBe(
          "stale",
        );
        const nextLifetime = yield* Scope.fork(parentScope);
        yield* register(nextLifetime);
        const restored = yield* Queue.take(ready);
        expect(restored.context.project.projectId).toBe(projectA);
        expect(restored.context.generation).not.toBe(first.context.generation);
        expect(restored.context.cache).toEqual(first.context.cache);
        expect(restored.replayed).toBe(true);
        expect(restored.cached).toBe(true);
        const changedRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "project-worker-new-root-",
        });
        yield* append({
          ...base(projectA, "move:a"),
          type: "project.meta-updated",
          payload: { projectId: projectA, workspaceRoot: changedRoot, updatedAt: now },
        }).pipe(Effect.provide(fixture.infrastructure));
        expect(yield* Queue.take(stopped)).toBe(projectA);
        const moved = yield* Queue.take(ready);
        expect(moved.context.project.workspaceRoot).toBe(changedRoot);
        expect(moved.context.cache.revision).not.toBe(restored.context.cache.revision);
        expect(moved.cached).toBe(false);
        expect(yield* fs.exists(restored.context.cache.directory)).toBe(false);
        expect(yield* fs.exists(second.context.cache.directory)).toBe(false);
        expect(Result.isFailure(yield* restored.late.pipe(Effect.result))).toBe(true);
        yield* Scope.close(nextLifetime, Exit.void);
        expect(fixture.host.statuses()).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(platform)),
  );
  it.live("bounds failure retries, releases each attempt and reports the terminal failure", () =>
    Effect.gen(function* () {
      const fixture = yield* harness();
      yield* create(projectA, fixture.root).pipe(Effect.provide(fixture.infrastructure));
      const binding = fixture.storage.bind({
        pluginId: identity.pluginId,
        environmentId,
        collections: [collection],
        isCurrent: () => true,
      });
      const attempts = yield* Queue.bounded<number>(8);
      const terminal = yield* Deferred.make<void>();
      let reported = 0;
      const logger = Logger.make((options) => {
        if (
          !Array.isArray(options.message) ||
          !options.message.includes("Feature project worker stopped")
        )
          return;
        reported += 1;
        if (reported === 3) Deferred.doneUnsafe(terminal, Effect.void);
      });
      let count = 0;
      let released = 0;
      const worker: FeatureProjectWorkerImplementation = {
        declaration: { localId: "failing", version: 1, restart: { attempts: 2, delayMs: 100 } },
        run: Effect.acquireUseRelease(
          Effect.sync(() => ++count),
          () => Effect.fail(new FeatureServiceError({ reason: "unavailable" })),
          (attempt) =>
            Effect.sync(() => {
              released += 1;
            }).pipe(Effect.andThen(Queue.offer(attempts, attempt))),
        ),
      };
      yield* fixture.host
        .register({
          ...identity,
          workers: [worker],
          projectStorage: binding,
          services: {
            resolve: () => Effect.fail(new FeatureServiceError({ reason: "undeclared" })),
          },
          state: {
            snapshot: {
              pluginId: identity.pluginId,
              namespace: "worker",
              schemaVersion: 1,
              minimumReaderVersion: 1,
              value: null,
            },
          },
          isCurrent: () => true,
        })
        .pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
      expect(yield* Queue.take(attempts)).toBe(1);
      expect(yield* Queue.take(attempts)).toBe(2);
      expect(yield* Queue.take(attempts)).toBe(3);
      yield* Deferred.await(terminal);
      expect(released).toBe(3);
      expect(count).toBe(3);
      expect(fixture.host.statuses()).toMatchObject([
        { workerId: "failing", attempt: 2, status: "failed", reason: "failure" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );
});
