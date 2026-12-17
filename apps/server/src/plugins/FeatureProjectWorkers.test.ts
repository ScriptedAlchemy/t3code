import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts";
import {
  FeatureProjectEvidence,
  type FeatureProjectEvidenceChanges,
} from "@t3tools/plugin-api/feature-evidence";
import {
  FeatureProjectWorker,
  type FeatureProjectWorkerImplementation,
} from "@t3tools/plugin-api/feature-project-workers";
import { featureResourceDirectory } from "@t3tools/plugin-api/feature-resources";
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
import * as DateTime from "effect/DateTime";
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
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Hex from "effect/encoding/Hex";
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
const timestamp = DateTime.makeUnsafe(now);
const instanceId = ProviderInstanceId.make("worker-fixture");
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
const checkpoints = {
  declaration: { localId: "checkpoint", schemaVersion: 1, minimumReaderVersion: 1, migrations: [] },
  schema: Schema.Struct({ cursor: Schema.String }),
  migrations: [],
};
const decodeCheckpoint = Schema.decodeUnknownEffect(checkpoints.schema);
const stores = Layer.mergeAll(
  ProjectStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  OrchestrationEventStore.layer,
);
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
const appendThreadEvent = Effect.fn("ProjectWorkers.test.appendThreadEvent")(function* (
  event: OrchestrationV2DomainEvent,
) {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const stored = yield* sql.withTransaction(
    Effect.gen(function* () {
      const stored = yield* events.appendAgentEvents({ events: [event] });
      yield* projections.apply(event);
      return stored;
    }),
  );
  yield* events.publishCommitted(stored);
});
const threadPayload = (
  projectId: ProjectId,
  id: ThreadId,
  worktreePath: string,
): OrchestrationV2AppThread => ({
  id,
  projectId,
  title: id,
  createdBy: "user",
  creationSource: "web",
  providerInstanceId: instanceId,
  modelSelection: { instanceId, model: "fixture" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  branch: "topic",
  worktreePath,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
  forkedFrom: null,
  createdAt: timestamp,
  updatedAt: timestamp,
  archivedAt: null,
  deletedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
});
const createThread = (projectId: ProjectId, id: ThreadId, worktreePath: string) =>
  appendThreadEvent({
    id: EventId.make(`create:${id}`),
    threadId: id,
    occurredAt: timestamp,
    type: "thread.created",
    payload: threadPayload(projectId, id, worktreePath),
  });
const harness = Effect.fn("ProjectWorkers.test.harness")(function* (
  options: {
    subscriptionGate?: Deferred.Deferred<void>;
    beforeReconcile?: Effect.Effect<void>;
    onWorkerOutput?: (bytes: Uint8Array) => Effect.Effect<void>;
    durableRoot?: string;
  } = {},
) {
  const { subscriptionGate, beforeReconcile = Effect.void, onWorkerOutput, durableRoot } = options;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root =
    durableRoot ?? (yield* fs.makeTempDirectoryScoped({ prefix: "project-worker-test-" }));
  const persistence =
    durableRoot === undefined
      ? SqlitePersistence.layerMemory
      : SqlitePersistence.layerFromPath(path.join(root, "state.sqlite"));
  const infrastructure = yield* Layer.build(
    stores.pipe(Layer.provideMerge(persistence), Layer.fresh),
  );
  const events = Context.get(infrastructure, OrchestrationEventStore.OrchestrationEventStore);
  const streams =
    onWorkerOutput === undefined
      ? ProcessRunner.streamLayer
      : Layer.effect(
          ProcessRunner.ProcessStreams,
          Effect.map(ProcessRunner.ProcessStreams, (streams) => ({
            open: (input, owner) => streams.open(input, owner).pipe(Stream.tap(onWorkerOutput)),
          })),
        ).pipe(Layer.provide(ProcessRunner.streamLayer));
  const resources = WorkerResources.layerFromRoot(root).pipe(Layer.provide(streams));
  const selectedEvents: OrchestrationEventStore.OrchestrationEventStore["Service"] =
    subscriptionGate === undefined
      ? events
      : {
          ...events,
          streamProjectedApplicationEvents: (input) =>
            Stream.unwrap(
              Deferred.await(subscriptionGate).pipe(
                Effect.as(
                  events
                    .streamProjectedApplicationEvents(input)
                    .pipe(Stream.tap(() => beforeReconcile)),
                ),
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
  const workers = Context.get(host, Workers.FeatureProjectWorkers);
  const projectStorage = Context.get(host, ProjectStorage.FeatureProjectStorageStore).bind({
    pluginId: identity.pluginId,
    environmentId,
    collections: [collection, checkpoints],
    isCurrent: () => true,
  });
  const evidence = Context.get(host, EvidenceHost.FeatureEvidenceHost);
  const register = (worker: FeatureProjectWorkerImplementation, awaitReady?: Effect.Effect<void>) =>
    workers.register({
      ...identity,
      workers: [worker],
      projectStorage,
      services: { resolve: () => Effect.fail(new FeatureServiceError({ reason: "undeclared" })) },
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
      ...(awaitReady === undefined ? {} : { awaitReady }),
      evidence: evidence.bindProject,
    });
  return { root, infrastructure, host: workers, register };
});

describe("project worker lifetimes", () => {
  it.effect("settles pending queries when unloaded before startup", () =>
    Effect.gen(function* () {
      const fixture = yield* harness();
      yield* create(projectA, fixture.root).pipe(Effect.provide(fixture.infrastructure));
      const scope = yield* Scope.fork(yield* Effect.scope);
      const started = yield* Queue.unbounded<ProjectId>();
      const ready = yield* Deferred.make<void>();
      const query = yield* fixture
        .register(
          {
            declaration: { localId: "index", version: 1 },
            run: FeatureProjectWorker.pipe(
              Effect.tap((worker) => Queue.offer(started, worker.project.projectId)),
              Effect.andThen(Effect.never),
            ),
          },
          Deferred.await(ready),
        )
        .pipe(Scope.provide(scope));
      const read = query(projectA, null, "index", "index", null).pipe(Effect.flip);
      const pending = yield* read.pipe(Effect.forkChild({ startImmediately: true }));
      expect(pending.pollUnsafe()).toBeUndefined();
      yield* Scope.close(scope, Exit.void);
      const afterUnload = yield* read.pipe(Effect.forkChild({ startImmediately: true }));
      expect(afterUnload.pollUnsafe()).toMatchObject({ value: { reason: "unavailable" } });
      expect((yield* Fiber.join(pending)).reason).toBe("unavailable");
      expect(fixture.host.statuses()).toEqual([]);
      expect(yield* Queue.size(started)).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.live("owns project query subprocesses through cancellation, unload and a workspace move", () =>
    Effect.gen(function* () {
      const stalled = yield* Queue.unbounded<void>();
      const fixture = yield* harness({
        onWorkerOutput: (bytes) =>
          bytes.length === 1 && bytes[0] === 123 ? Queue.offer(stalled, undefined) : Effect.void,
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const digest = yield* Digest.Digest;
      const workspaceA = path.join(fixture.root, "a");
      const workspaceB = path.join(fixture.root, "b");
      const moved = path.join(fixture.root, "moved");
      const release = path.join(
        fixture.root,
        featureResourceDirectory(identity.pluginId, identity.releaseId),
      );
      for (const directory of [release, workspaceA, workspaceB, moved])
        yield* fs.makeDirectory(directory, { recursive: true });

      const script = new TextEncoder().encode(
        String.raw`import { createInterface } from "node:readline";
          let launch;
          for await (const line of createInterface({ input: process.stdin })) {
            if (!launch) { launch = JSON.parse(line); continue; }
            const { id, input } = JSON.parse(line);
            if (input === "stall") { process.stdout.write("{"); continue; }
            const value = {
              pid: process.pid, cwd: process.cwd(), projectId: launch.project.projectId,
              generation: launch.generation, input,
            };
            process.stdout.write(JSON.stringify({ id, value }) + "\n");
          }`,
      );
      yield* fs.writeFile(path.join(release, "index.mjs"), script);
      yield* create(projectA, workspaceA).pipe(Effect.provide(fixture.infrastructure));
      yield* create(projectB, workspaceB).pipe(Effect.provide(fixture.infrastructure));

      const starts = yield* Queue.unbounded<FeatureProjectWorker["Service"]>();
      const worker: FeatureProjectWorkerImplementation = {
        declaration: {
          localId: "index",
          version: 1,
          resources: [
            {
              localId: "index",
              kind: "node-worker",
              protocol: "query-v1",
              path: "index.mjs",
              sha256: Hex.encode(yield* digest.digest(Digest.sha256, script)),
              size: script.length,
              platforms: ["darwin", "linux", "win32"],
              architectures: ["arm64", "x64"],
              maxInputBytes: 4096,
              maxFrameBytes: 4096,
            },
          ],
        },
        run: FeatureProjectWorker.pipe(
          Effect.tap((worker) => Queue.offer(starts, worker)),
          Effect.andThen(Effect.never),
        ),
      };
      const parent = yield* Effect.scope;
      const open = Effect.fn("ProjectWorkers.test.open")(function* () {
        const scope = yield* Scope.fork(parent);
        const query = yield* fixture.register(worker).pipe(Scope.provide(scope));
        const decodeReply = Schema.decodeUnknownEffect(
          Schema.Struct({
            pid: Schema.Int,
            cwd: Schema.String,
            projectId: ProjectId,
            generation: Schema.String,
            input: Schema.String,
          }),
        );
        return {
          scope,
          query,
          read: (projectId: ProjectId, input: string) =>
            query(projectId, null, "index", "index", input).pipe(Effect.flatMap(decodeReply)),
        };
      });

      const first = yield* open();
      const a = yield* first.read(projectA, "first");
      const b = yield* first.read(projectB, "first");
      expect(a).toMatchObject({ projectId: projectA, cwd: yield* fs.realPath(workspaceA) });
      expect(b).toMatchObject({ projectId: projectB, cwd: yield* fs.realPath(workspaceB) });
      expect(a.pid).not.toBe(b.pid);
      expect(yield* first.read(projectA, "second")).toEqual({ ...a, input: "second" });

      const canceled = yield* first.read(projectA, "stall").pipe(Effect.forkChild);
      yield* Queue.take(stalled);
      yield* Fiber.interrupt(canceled);
      expect(Exit.hasInterrupts(yield* Fiber.await(canceled))).toBe(true);
      expect(() => process.kill(a.pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      expect(yield* first.read(projectB, "second")).toEqual({ ...b, input: "second" });
      const afterCancel = yield* first.read(projectA, "after cancel");
      expect(afterCancel).toMatchObject({ projectId: projectA, generation: a.generation });

      const inFlight = yield* first.read(projectA, "stall").pipe(Effect.result, Effect.forkChild);
      yield* Queue.take(stalled);
      yield* Scope.close(first.scope, Exit.void);
      expect(yield* Fiber.join(inFlight)).toMatchObject({ failure: { reason: "unavailable" } });
      for (const pid of [afterCancel.pid, b.pid])
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      expect(fixture.host.statuses()).toEqual([]);
      expect(
        (yield* Queue.clear(starts)).map((worker) => worker.project.projectId).toSorted(),
      ).toEqual([projectA, projectB]);

      const restarted = yield* open();
      const restartedA = yield* restarted.read(projectA, "restart");
      const restartedB = yield* restarted.read(projectB, "restart");
      expect(restartedA.generation).not.toBe(a.generation);
      expect(restartedB.generation).not.toBe(b.generation);
      expect(
        (yield* first.query(projectA, null, "index", "index", "stale").pipe(Effect.flip)).reason,
      ).toBe("unavailable");
      expect(
        (yield* Queue.clear(starts)).map((worker) => worker.project.projectId).toSorted(),
      ).toEqual([projectA, projectB]);

      yield* append({
        ...base(projectA, "move:a"),
        type: "project.meta-updated",
        payload: { projectId: projectA, workspaceRoot: moved, updatedAt: now },
      }).pipe(Effect.provide(fixture.infrastructure));
      const replacement = yield* Queue.take(starts);
      expect(replacement.project.projectId).toBe(projectA);
      expect(replacement.project.workspaceRoot).toBe(moved);
      expect(() => process.kill(restartedA.pid, 0)).toThrow(
        expect.objectContaining({ code: "ESRCH" }),
      );
      const relocated = yield* restarted.read(projectA, "moved");
      expect(relocated).toMatchObject({
        projectId: projectA,
        cwd: yield* fs.realPath(moved),
        generation: replacement.generation,
      });
      expect(yield* restarted.read(projectB, "unchanged")).toEqual({
        ...restartedB,
        input: "unchanged",
      });
      yield* Scope.close(restarted.scope, Exit.void);
      for (const pid of [relocated.pid, restartedB.pid])
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      expect(yield* Queue.size(starts)).toBe(0);
      expect(fixture.host.statuses()).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect("fences a closing generation and holds its registration until finalizers finish", () =>
    Effect.gen(function* () {
      const fixture = yield* harness();
      yield* create(projectA, fixture.root).pipe(Effect.provide(fixture.infrastructure));
      const started = yield* Deferred.make<FeatureProjectWorker["Service"]>();
      const closing = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const worker: FeatureProjectWorkerImplementation = {
        declaration: { localId: "index", version: 1 },
        run: Effect.gen(function* () {
          const context = yield* FeatureProjectWorker;
          yield* Effect.addFinalizer(() =>
            Deferred.succeed(closing, undefined).pipe(Effect.andThen(Deferred.await(finish))),
          );
          yield* Deferred.succeed(started, context);
          return yield* Effect.never;
        }),
      };
      const parent = yield* Effect.scope;
      const first = yield* Scope.fork(parent, "parallel");
      const replacement = yield* Scope.fork(parent);
      yield* fixture.register(worker).pipe(Scope.provide(first));
      const context = yield* Deferred.await(started);
      const unload = yield* Scope.close(first, Exit.void).pipe(Effect.forkChild);
      yield* Deferred.await(closing);
      const lateRead = yield* context.worktrees({}).pipe(Effect.result);
      const overlap = yield* fixture
        .register(worker)
        .pipe(Scope.provide(replacement), Effect.result);
      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(unload);
      expect(lateRead).toMatchObject({ failure: { reason: "unavailable" } });
      expect(overlap).toMatchObject({ failure: { reason: "duplicate" } });
      expect(fixture.host.statuses()).toEqual([]);
      yield* fixture.register(worker).pipe(Scope.provide(replacement));
    }).pipe(Effect.scoped, Effect.provide(platform)),
  );

  it.effect(
    "starts existing projects, catches startup creates, fences unload and preserves restart cursors and caches",
    () =>
      Effect.gen(function* () {
        const subscriptionGate = yield* Deferred.make<void>();
        const deletionGate = yield* Deferred.make<void>();
        let deleting = false;
        const fixture = yield* harness({
          subscriptionGate,
          beforeReconcile: Effect.suspend(() =>
            deleting ? Deferred.await(deletionGate) : Effect.void,
          ),
        });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* create(projectA, fixture.root).pipe(Effect.provide(fixture.infrastructure));
        const ownThread = ThreadId.make("thread-a");
        const otherThread = ThreadId.make("thread-b");
        const offlineThread = ThreadId.make("thread-offline");
        const ownWorktree = path.join(fixture.root, "thread-a");
        const otherWorktree = path.join(fixture.root, "thread-b");
        const offlineWorktree = path.join(fixture.root, "thread-offline");
        yield* createThread(projectA, ownThread, ownWorktree).pipe(
          Effect.provide(fixture.infrastructure),
        );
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
            evidence: { version: "2" },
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
          fixture.register(worker).pipe(Scope.provide(scope));
        const parentScope = yield* Effect.scope;
        const lifetime = yield* Scope.fork(parentScope);
        yield* register(lifetime);
        const first = yield* Queue.take(ready);
        expect(first.context.project.projectId).toBe(projectA);
        expect(first.cached).toBe(false);
        expect(first.replayed).toBe(false);
        expect(yield* first.context.worktrees({})).toEqual({
          items: [
            { threadId: ownThread, worktreePath: ownWorktree, branch: "topic", archived: false },
          ],
          complete: true,
        });
        yield* create(projectB, fixture.root).pipe(Effect.provide(fixture.infrastructure));
        yield* createThread(projectB, otherThread, otherWorktree).pipe(
          Effect.provide(fixture.infrastructure),
        );
        yield* Deferred.succeed(subscriptionGate, undefined);
        const second = yield* Queue.take(ready);
        expect(second.context.project.projectId).toBe(projectB);
        expect(second.context.cache.directory).not.toBe(first.context.cache.directory);
        expect((yield* second.context.worktrees({})).items.map((item) => item.threadId)).toEqual([
          otherThread,
        ]);
        expect((yield* first.context.worktrees({})).items.map((item) => item.threadId)).toEqual([
          ownThread,
        ]);
        expect((yield* first.evidence.thread(otherThread).pipe(Effect.flip)).reason).toBe(
          "invalid-scope",
        );
        deleting = true;
        yield* append({
          ...base(projectB, "delete:b"),
          type: "project.deleted",
          payload: { projectId: projectB, deletedAt: now },
        }).pipe(Effect.provide(fixture.infrastructure));
        expect((yield* second.evidence.readChanges({ limit: 1 }).pipe(Effect.flip)).reason).toBe(
          "stale",
        );
        expect(fixture.host.statuses().find((entry) => entry.projectId === projectB)).toMatchObject(
          {
            status: "stopped",
            reason: "deleted",
          },
        );
        yield* Deferred.succeed(deletionGate, undefined);
        expect(yield* Queue.take(stopped)).toBe(projectB);
        expect(Result.isFailure(yield* second.late.pipe(Effect.result))).toBe(true);
        const beforeClose = yield* first.evidence.readChanges({ limit: 1 });
        expect(beforeClose.completeness).toBe("resync-required");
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
        yield* createThread(projectA, offlineThread, offlineWorktree).pipe(
          Effect.provide(fixture.infrastructure),
        );
        const providerThreadId = ProviderThreadId.make("offline-provider-thread");
        yield* appendThreadEvent({
          id: EventId.make("offline-provider-attach"),
          threadId: offlineThread,
          occurredAt: timestamp,
          type: "provider-thread.updated",
          payload: {
            id: providerThreadId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: ownThread,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            pendingBackgroundTasks: [{ taskId: "offline-command", kind: "command", awaited: true }],
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        }).pipe(Effect.provide(fixture.infrastructure));
        const nextLifetime = yield* Scope.fork(parentScope);
        yield* register(nextLifetime);
        const restored = yield* Queue.take(ready);
        expect(restored.context.project.projectId).toBe(projectA);
        expect(restored.context.generation).not.toBe(first.context.generation);
        expect(restored.context.cache).toEqual(first.context.cache);
        expect(restored.replayed).toBe(true);
        expect(restored.cached).toBe(true);
        const resumed = yield* restored.evidence.readChanges({
          cursor: beforeClose.cursor,
          limit: 10,
        });
        expect(resumed.completeness).toBe("complete");
        expect(resumed.items).toMatchObject([
          { eventType: "thread.created", threadId: offlineThread, membership: "present" },
          {
            eventType: "execution-evidence.invalidated",
            threadId: ownThread,
            membership: "present",
          },
          { eventType: "provider-thread.updated", threadId: offlineThread, membership: "present" },
        ]);
        const owned = yield* restored.evidence.thread(ownThread);
        expect(
          (yield* owned.query({ kind: "provider-thread", activeOnly: true, limit: 10 })).items.map(
            (item) => item.id,
          ),
        ).toEqual([providerThreadId]);
        expect(yield* restored.evidence.readChanges({ cursor: resumed.cursor, limit: 10 })).toEqual(
          {
            ...resumed,
            items: [],
          },
        );
        expect((yield* restored.context.worktrees({})).items.map((item) => item.threadId)).toEqual([
          ownThread,
          offlineThread,
        ]);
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
      yield* fixture
        .register(worker)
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

  it.live(
    "resumes a persisted evidence cursor in a reopened database after offline changes and an interrupted checkpoint",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const durableRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "project-worker-restart-",
        });
        const indexed = ThreadId.make("restart-indexed");
        const moved = ThreadId.make("restart-moved");
        const adopter = ThreadId.make("restart-adopter");
        const foreign = ThreadId.make("restart-foreign");
        const provider: OrchestrationV2ProviderThread = {
          id: ProviderThreadId.make("restart-provider"),
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: instanceId,
          providerSessionId: null,
          appThreadId: indexed,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          pendingBackgroundTasks: [],
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        const request = (
          status: OrchestrationV2RuntimeRequest["status"],
        ): OrchestrationV2RuntimeRequest => ({
          id: RuntimeRequestId.make("restart-request"),
          nodeId: NodeId.make("restart-node"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status,
          responseCapability: { type: "not_resumable", reason: "fixture" },
          createdAt: timestamp,
          resolvedAt: status === "pending" ? null : timestamp,
        });
        const event = (id: string, threadId: ThreadId) => ({
          id: EventId.make(id),
          threadId,
          occurredAt: timestamp,
        });
        const say = (id: string, threadId: ThreadId, text: string): OrchestrationV2DomainEvent => ({
          ...event(id, threadId),
          type: "message.updated",
          payload: {
            id: MessageId.make(`${threadId}:message`),
            createdBy: "agent",
            creationSource: "provider",
            threadId,
            runId: null,
            nodeId: null,
            role: "assistant",
            text,
            attachments: [],
            streaming: false,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        });

        type Catchup = {
          readonly generation: string;
          readonly resynced: boolean;
          readonly emptyPages: number;
          readonly items: FeatureProjectEvidenceChanges["items"];
          readonly evidence: FeatureProjectEvidence["Service"];
          readonly context: FeatureProjectWorker["Service"];
        };
        const observed = yield* Queue.unbounded<Catchup>();
        const checkpointed = yield* Queue.unbounded<string>();

        const worker = (
          beforeCheckpoint: Effect.Effect<void>,
        ): FeatureProjectWorkerImplementation => ({
          declaration: {
            localId: "index",
            version: 1,
            evidence: { version: "2" },
            restart: { attempts: 0, delayMs: 100 },
          },
          run: Effect.gen(function* () {
            const context = yield* FeatureProjectWorker;

            if (context.project.projectId !== projectA) return yield* Effect.never;
            const evidence = yield* FeatureProjectEvidence;
            const reader = yield* FeatureProjectStorage;
            const writer = yield* FeatureProjectStorageWriter;
            const saved = yield* reader.read("checkpoint", "evidence");
            let cursor =
              saved.record === null
                ? undefined
                : (yield* decodeCheckpoint(saved.record.value).pipe(Effect.orDie)).cursor;
            const items: Array<FeatureProjectEvidenceChanges["items"][number]> = [];
            let resynced = false;
            let emptyPages = 0;
            while (true) {
              const page = yield* evidence.readChanges({
                ...(cursor === undefined ? {} : { cursor }),
                limit: 1,
              });
              cursor = page.cursor;
              if (page.completeness === "resync-required") {
                resynced = true;
                continue;
              }
              items.push(...page.items);
              if (page.completeness === "complete") break;
              if (page.items.length === 0) emptyPages += 1;
            }
            yield* Queue.offer(observed, {
              generation: context.generation,
              resynced,
              emptyPages,
              items,
              evidence,
              context,
            });
            yield* beforeCheckpoint;
            yield* writer.commit("checkpoint", {
              mutationId: `checkpoint:${context.generation}`,
              expectedRevision: saved.revision,
              changes: [{ type: "put", key: "evidence", value: { cursor } }],
            });
            yield* Queue.offer(checkpointed, context.generation);
            return yield* Effect.never;
          }),
        });
        const parent = yield* Effect.scope;

        const openHost = Effect.fn("ProjectWorkers.test.openHost")(function* () {
          const scope = yield* Scope.fork(parent);
          const fixture = yield* harness({ durableRoot }).pipe(Scope.provide(scope));
          return { scope, fixture };
        });
        const summary = (items: FeatureProjectEvidenceChanges["items"]) =>
          items.map((item) => [item.eventType, item.threadId, item.membership]);

        const first = yield* openHost();
        const inFirst = Effect.provide(first.fixture.infrastructure);
        yield* create(projectA, durableRoot).pipe(inFirst);
        yield* create(projectB, durableRoot).pipe(inFirst);
        for (const threadId of [indexed, moved, adopter])
          yield* createThread(projectA, threadId, path.join(durableRoot, threadId)).pipe(inFirst);
        yield* createThread(projectB, foreign, path.join(durableRoot, foreign)).pipe(inFirst);
        yield* appendThreadEvent(say("message-original", indexed, "Original answer.")).pipe(
          inFirst,
        );
        yield* appendThreadEvent({
          ...event("provider-owned", indexed),
          type: "provider-thread.updated",
          payload: provider,
        }).pipe(inFirst);
        yield* appendThreadEvent({
          ...event("request-pending", indexed),
          type: "runtime-request.updated",
          payload: request("pending"),
        }).pipe(inFirst);
        const online = yield* Scope.fork(first.scope);
        yield* first.fixture.register(worker(Effect.void)).pipe(Scope.provide(online));
        const indexedOnline = yield* Queue.take(observed);
        expect(indexedOnline.resynced).toBe(true);
        expect(yield* Queue.take(checkpointed)).toBe(indexedOnline.generation);
        expect(
          (yield* indexedOnline.context.worktrees({})).items.map((item) => item.threadId),
        ).toEqual([adopter, indexed, moved]);
        yield* Scope.close(online, Exit.void);

        yield* appendThreadEvent(say("message-edited", indexed, "Edited offline.")).pipe(inFirst);
        yield* appendThreadEvent({
          ...event("thread-moved", moved),
          type: "thread.metadata-updated",
          payload: threadPayload(projectB, moved, path.join(durableRoot, moved)),
        }).pipe(inFirst);
        yield* appendThreadEvent({
          ...event("provider-transferred", foreign),
          type: "provider-thread.updated",
          payload: { ...provider, appThreadId: adopter },
        }).pipe(inFirst);
        yield* appendThreadEvent(say("foreign-traffic", foreign, "Unrelated project.")).pipe(
          inFirst,
        );
        yield* appendThreadEvent({
          ...event("request-resolved", indexed),
          type: "runtime-request.updated",
          payload: request("resolved"),
        }).pipe(inFirst);
        yield* Scope.close(first.scope, Exit.void);

        const interrupted = yield* openHost();
        yield* interrupted.fixture
          .register(worker(Effect.never))
          .pipe(Scope.provide(interrupted.scope));
        const published = yield* Queue.take(observed);
        yield* Scope.close(interrupted.scope, Exit.void);
        expect(yield* Queue.size(checkpointed)).toBe(0);

        const restarted = yield* openHost();
        yield* restarted.fixture.register(worker(Effect.void)).pipe(Scope.provide(restarted.scope));
        const resumed = yield* Queue.take(observed);
        expect(yield* Queue.take(checkpointed)).toBe(resumed.generation);
        expect(resumed.resynced).toBe(false);
        expect(published.resynced).toBe(false);
        expect(resumed.items).toEqual(published.items);
        expect(resumed.emptyPages).toBeGreaterThan(0);
        expect(summary(resumed.items)).toEqual([
          ["message.updated", indexed, "present"],
          ["thread.metadata-updated", moved, "removed"],
          ["execution-evidence.invalidated", adopter, "present"],
          ["execution-evidence.invalidated", indexed, "present"],
          ["runtime-request.updated", indexed, "present"],
        ]);

        const removed = new Set(
          resumed.items.flatMap((item) =>
            item.membership === "removed" && item.threadId !== null ? [item.threadId] : [],
          ),
        );
        expect([adopter, indexed, moved].filter((threadId) => !removed.has(threadId))).toEqual(
          (yield* resumed.context.worktrees({})).items.map((item) => item.threadId),
        );
        const ownerEvidence = yield* resumed.evidence.thread(indexed);
        expect(
          (yield* ownerEvidence.query({ kind: "runtime-request", activeOnly: true, limit: 10 }))
            .items,
        ).toEqual([]);
        expect((yield* ownerEvidence.query({ kind: "provider-thread", limit: 10 })).items).toEqual(
          [],
        );
        const messages = yield* ownerEvidence.query({ kind: "message", limit: 10 });
        const message = yield* ownerEvidence.readRecord({
          kind: "message",
          id: messages.items[0]!.id,
          revision: messages.revision,
          offset: 0,
          limit: 8_192,
        });
        expect(message.json).toContain("Edited offline.");
        expect(
          (yield* (yield* resumed.evidence.thread(adopter)).query({
            kind: "provider-thread",
            limit: 10,
          })).items.map((item) => item.id),
        ).toEqual([provider.id]);
        expect((yield* resumed.evidence.thread(moved).pipe(Effect.flip)).reason).toBe(
          "invalid-scope",
        );
        yield* Scope.close(restarted.scope, Exit.void);
      }).pipe(Effect.scoped, Effect.provide(platform)),
  );
});
