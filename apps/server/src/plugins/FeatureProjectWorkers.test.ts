import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  PluginOperationJson,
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
  FeatureEvidence,
  FeatureEvidenceWorkspace,
  FeatureProjectEvidence,
  type FeatureProjectEvidenceChanges,
} from "@t3tools/plugin-api/feature-evidence";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import { FeatureInvocation, implementFeatureOperation } from "@t3tools/plugin-api/feature-server";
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
import effectPackageJson from "effect/package.json" with { type: "json" };

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as DomainRegistry from "./DomainRegistry.ts";
import * as DomainStore from "./DomainStore.ts";
import * as TaskRegistry from "./TaskRegistry.ts";
import * as FeatureRuntime from "./FeatureRuntime.ts";
import * as FeatureStateStore from "./FeatureStateStore.ts";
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
  TaskFolderStore.layer,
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
const create = (
  projectId: ProjectId,
  root: string,
  trackedFolders: ProjectStore.ProjectRow["trackedFolders"] = [],
) =>
  append({
    ...base(projectId, `create:${projectId}`),
    type: "project.created",
    payload: {
      projectId,
      title: projectId,
      workspaceRoot: root,
      defaultModelSelection: null,
      scripts: [],
      trackedFolders,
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
  worktreePath: string | null,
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
const createThread = (projectId: ProjectId, id: ThreadId, worktreePath: string | null) =>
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
      evidence,
    });
  return { root, infrastructure, hostContext: host, host: workers, register };
});

describe("project worker lifetimes", () => {
  it.live("maps each registered repository to a task or shared checkout across folder edits", () =>
    Effect.gen(function* () {
      const fixture = yield* harness();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const vcs = yield* VcsProcess.VcsProcess;
      const projectRoot = path.join(fixture.root, "project");
      const task = path.join(fixture.root, "task");
      const taskProjectPath = path.join(task, "project");
      const git = (cwd: string, ...args: string[]) =>
        vcs.run({
          operation: "ProjectWorkers.test.git",
          command: "git",
          cwd,
          args: ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
        });
      yield* fs.makeDirectory(projectRoot);
      yield* fs.makeDirectory(taskProjectPath, { recursive: true });
      const repositories = yield* Effect.forEach(["first", "second"], (name) =>
        Effect.gen(function* () {
          const repositoryPath = path.join(fixture.root, name);
          const worktreePath = path.join(task, name);
          yield* fs.makeDirectory(repositoryPath);
          yield* git(repositoryPath, "init", "-q", "--template=");
          yield* git(repositoryPath, "commit", "-qm", "Initial", "--allow-empty");
          yield* git(repositoryPath, "worktree", "add", "-q", "--detach", worktreePath, "HEAD");
          return { repositoryPath, worktreePath, name };
        }),
      );
      const [first, second] = repositories;
      const firstFolder = { path: first!.repositoryPath, name: first!.name };
      const secondFolder = { path: second!.repositoryPath, name: second!.name };
      const plain = { path: projectRoot, name: "Plain" };
      const sharedThread = ThreadId.make("shared");
      const taskThread = ThreadId.make("task");
      yield* Effect.gen(function* () {
        yield* create(projectA, projectRoot, [firstFolder, plain]);
        yield* createThread(projectA, sharedThread, null);
        yield* createThread(projectA, taskThread, taskProjectPath);
        const folders = yield* TaskFolderStore.TaskFolderStore;
        yield* folders.put({
          root: task,
          anchor: fixture.root,
          projectId: projectA,
          projectRoot,
          projectPath: taskProjectPath,
          projectIsWorktree: false,
          repositories,
        });
      }).pipe(Effect.provide(fixture.infrastructure));

      const started = yield* Queue.unbounded<FeatureProjectWorker["Service"]>();
      yield* fixture.register({
        declaration: { localId: "index", version: 1 },
        run: FeatureProjectWorker.pipe(
          Effect.tap((context) => Queue.offer(started, context)),
          Effect.andThen(Effect.never),
        ),
      });
      const initial = yield* Queue.take(started);
      const initialCatalog = initial.project.repositories;
      expect(initialCatalog.map(({ name }) => name)).toEqual(["first"]);
      const marker = path.join(initial.cache.directory, "marker");
      yield* fs.writeFileString(marker, "cached");

      const setFolders = (key: string, trackedFolders: ProjectStore.ProjectRow["trackedFolders"]) =>
        append({
          ...base(projectA, key),
          type: "project.meta-updated",
          payload: { projectId: projectA, trackedFolders, updatedAt: now },
        }).pipe(Effect.provide(fixture.infrastructure));
      yield* setFolders("add-second", [firstFolder, secondFolder, plain]);
      const expanded = yield* Queue.take(started);
      expect(expanded.generation).not.toBe(initial.generation);
      expect(expanded.cache).toEqual(initial.cache);
      expect(yield* fs.readFileString(marker)).toBe("cached");
      expect((yield* initial.worktrees({}).pipe(Effect.flip)).reason).toBe("unavailable");
      const catalog = expanded.project.repositories;
      expect(catalog[0]).toEqual(initialCatalog[0]);
      const shared = yield* Effect.forEach(repositories, ({ repositoryPath, name }, i) =>
        Effect.map(fs.realPath(repositoryPath), (root) => ({ id: catalog[i]?.id, name, root })),
      );
      expect(catalog).toEqual(shared);
      expect(new Set(catalog.map(({ id }) => id)).size).toBe(2);
      const sharedPage = yield* expanded.worktrees({ limit: 1 });
      expect(sharedPage).toEqual({
        complete: false,
        nextThreadId: sharedThread,
        items: [
          {
            threadId: sharedThread,
            worktreePath: null,
            branch: "topic",
            archived: false,
            repositories: catalog.map(({ id, root }) => ({ repositoryId: id, checkout: root })),
          },
        ],
      });
      const taskCheckouts = yield* Effect.forEach(repositories, ({ worktreePath }, i) =>
        Effect.map(fs.realPath(worktreePath), (checkout) => ({
          repositoryId: catalog[i]?.id,
          checkout,
        })),
      );
      const taskPage = yield* expanded.worktrees({
        afterThreadId: sharedPage.nextThreadId!,
        limit: 1,
      });
      expect(taskPage).toEqual({
        complete: true,
        items: [
          {
            threadId: taskThread,
            worktreePath: taskProjectPath,
            branch: "topic",
            archived: false,
            repositories: taskCheckouts,
          },
        ],
      });

      yield* setFolders("remove-first", [secondFolder, plain]);
      const reduced = yield* Queue.take(started);
      expect(reduced.cache).toEqual(initial.cache);
      expect(reduced.project.repositories).toEqual(catalog.slice(1));
      expect(
        (yield* reduced.worktrees({ afterThreadId: sharedThread })).items[0]?.repositories,
      ).toEqual(taskCheckouts.slice(1));
    }).pipe(Effect.provide(Layer.provideMerge(VcsProcess.layer, platform)), Effect.scoped),
  );

  it.live("binds worker reads to registered repositories and their task worktrees", () =>
    Effect.gen(function* () {
      const paused = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      let holdReply = false;
      let replies = 0;
      const fixture = yield* harness({
        onWorkerOutput: () =>
          Effect.gen(function* () {
            replies++;
            if (holdReply) {
              yield* Deferred.succeed(paused, undefined);
              yield* Deferred.await(resume);
            }
          }),
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const digest = yield* Digest.Digest;
      const vcs = yield* VcsProcess.VcsProcess;
      const main = path.join(fixture.root, "main");
      const sibling = path.join(fixture.root, "sibling");
      const unregistered = path.join(fixture.root, "unregistered");
      const task = path.join(fixture.root, "task");
      const taskMain = path.join(task, "main");
      const taskSibling = path.join(task, "sibling");
      const taskUnbound = path.join(task, "unregistered");
      const git = (cwd: string, ...args: string[]) =>
        vcs.run({
          operation: "ProjectWorkers.test.git",
          command: "git",
          cwd,
          args: ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
        });
      for (const repository of [main, sibling, unregistered]) {
        yield* fs.makeDirectory(repository);
        yield* git(repository, "init", "-q", "--template=");
        yield* git(repository, "commit", "-qm", "Initial", "--allow-empty");
      }
      yield* fs.makeDirectory(task);
      yield* git(main, "worktree", "add", "-q", "--detach", taskMain, "HEAD");
      yield* git(sibling, "worktree", "add", "-q", "--detach", taskSibling, "HEAD");
      yield* git(unregistered, "worktree", "add", "-q", "--detach", taskUnbound, "HEAD");
      const mainThread = ThreadId.make("repository-main");
      const taskThread = ThreadId.make("repository-task");
      yield* Effect.gen(function* () {
        yield* create(projectA, main, [{ path: sibling, name: "Sibling" }]);
        yield* createThread(projectA, mainThread, null);
        yield* createThread(projectA, taskThread, taskMain);
        const folders = yield* TaskFolderStore.TaskFolderStore;
        yield* folders.put({
          root: task,
          anchor: fixture.root,
          projectId: projectA,
          projectRoot: main,
          projectPath: taskMain,
          projectIsWorktree: true,
          repositories: [
            { repositoryPath: sibling, worktreePath: taskSibling, name: "Sibling" },
            { repositoryPath: unregistered, worktreePath: taskUnbound, name: "Unregistered" },
          ],
        });
      }).pipe(Effect.provide(fixture.infrastructure));
      const script = new TextEncoder().encode(`
        import { createInterface } from "node:readline";
        let launched = false;
        for await (const line of createInterface({ input: process.stdin })) {
          if (!launched) { launched = true; continue; }
          const { id, ...value } = JSON.parse(line);
          process.stdout.write(JSON.stringify({ id, value }) + "\\n");
        }
      `);
      const directory = path.join(
        fixture.root,
        featureResourceDirectory(identity.pluginId, identity.releaseId),
      );
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFile(path.join(directory, "read.mjs"), script, { mode: 0o444 });
      const worker = {
        localId: "index",
        version: 1,
        resources: [
          {
            localId: "read",
            kind: "node-worker",
            protocol: "query-v1",
            path: "read.mjs",
            sha256: Hex.encode(yield* digest.digest(Digest.sha256, script)),
            size: script.length,
            platforms: ["linux", "darwin", "win32"],
            architectures: ["x64", "arm64"],
            maxFrameBytes: 4096,
            maxInputBytes: 4096,
          },
        ],
      } satisfies FeatureProjectWorkerImplementation["declaration"];
      const operation = defineFeatureOperation({
        localId: "read",
        version: "1",
        scope: "thread",
        access: "read",
        input: Schema.Struct({
          list: Schema.optionalKey(Schema.Boolean),
          repositoryId: Schema.optionalKey(Schema.String),
        }),
        output: PluginOperationJson,
        error: Schema.Never,
      });
      const release: FeaturePluginRelease = {
        ...identity,
        format: 29,
        effectVersion: effectPackageJson.version,
        reactVersion: "19.2.4",
        evidence: { version: "3" },
        operations: [operation],
        contributions: [],
        artifacts: {
          node: { entry: "https://example.invalid/mf-manifest.json", expose: "./feature" },
        },
        projectWorkers: [worker],
        tools: [
          {
            localId: "read",
            operationId: "read",
            title: "Read repositories",
            description: "List repositories or read a repository.",
            access: "read",
          },
        ],
      };
      const started = yield* Queue.unbounded<FeatureProjectWorker["Service"]>();
      const layer = FeatureRuntime.layerFromSelectionWithDomains(
        { format: 1, plugins: [{ enabled: true, release }] },
        async () => ({
          featurePlugin: {
            ...identity,
            target: "node",
            activate: Effect.succeed([
              implementFeatureOperation(operation, (input) =>
                Effect.gen(function* () {
                  if (input.list) {
                    const evidence = yield* FeatureEvidence;
                    return yield* evidence.readWorkspaceWithRepositories!;
                  }
                  const invocation = yield* FeatureInvocation;
                  return yield* invocation.queryProjectWorker!(
                    "index",
                    "read",
                    { repositoryRoot: unregistered },
                    input.repositoryId,
                  );
                }),
              ),
            ]),
            projectWorkers: [
              {
                declaration: worker,
                run: FeatureProjectWorker.pipe(
                  Effect.tap((context) => Queue.offer(started, context)),
                  Effect.andThen(Effect.never),
                ),
              },
            ],
          },
        }),
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            DomainRegistry.layer,
            TaskRegistry.layer,
            DomainStore.layer,
            FeatureStateStore.layer,
          ),
        ),
        Layer.provide(Layer.succeedContext(fixture.hostContext)),
        Layer.provide(Layer.succeedContext(fixture.infrastructure)),
        Layer.provide(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(environmentId),
          }),
        ),
      );
      const runtime = Context.get(yield* Layer.build(layer), FeatureRuntime.FeatureRuntime);
      expect(runtime.catalog[0]?.available).toBe(true);
      const full = {
        sessionId: "full",
        scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope],
      };
      const provider = { sessionId: "provider", scopes: [AuthOrchestrationReadScope] };
      const call = (threadId: ThreadId, input: typeof operation.input.Type, principal = full) =>
        runtime
          .invokeTool(
            {
              name: runtime.tools[0]!.name,
              environmentId,
              threadId,
              requestId: "repositories",
              input,
            },
            principal,
          )
          .pipe(Effect.map(({ value }) => value));
      const readWorkspace = (threadId: ThreadId) =>
        call(threadId, { list: true }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(FeatureEvidenceWorkspace)),
        );
      const context = yield* Queue.take(started);
      const checkout = yield* fs.realPath(taskSibling);
      const mainRepositories = (yield* readWorkspace(mainThread)).repositories!;
      const taskRepositories = (yield* readWorkspace(taskThread)).repositories!;
      expect(taskRepositories.map(({ root }) => root)).toEqual([
        yield* fs.realPath(taskMain),
        checkout,
      ]);
      const taskRepository = taskRepositories[1]!;
      expect(taskRepository.id).not.toEqual(mainRepositories[1]?.id);
      const catalog = context.project.repositories;
      expect(mainRepositories.map(({ projectRepositoryId }) => projectRepositoryId)).toEqual(
        catalog.map(({ id }) => id),
      );
      expect(taskRepositories.map(({ projectRepositoryId }) => projectRepositoryId)).toEqual(
        catalog.map(({ id }) => id),
      );
      expect(
        (yield* context.worktrees({ afterThreadId: mainThread })).items[0]?.repositories,
      ).toEqual(
        taskRepositories.map(({ projectRepositoryId, root }) => ({
          repositoryId: projectRepositoryId,
          checkout: root,
        })),
      );
      expect(yield* call(taskThread, { repositoryId: taskRepository.id })).toEqual({
        input: { repositoryRoot: unregistered },
        worktreePath: taskMain,
        repositoryRoot: checkout,
      });
      expect(yield* call(taskThread, {})).toEqual({
        input: { repositoryRoot: unregistered },
        worktreePath: taskMain,
      });
      const previousReplies = replies;
      for (const repositoryId of [taskSibling, mainRepositories[1]!.id]) {
        expect((yield* call(taskThread, { repositoryId }).pipe(Effect.flip)).code).toBe(
          "unavailable",
        );
      }
      const withProviderGrant = Effect.provideService(
        McpInvocationContext.FeatureCheckoutRead,
        ({ threadId, worktreePath }) =>
          Effect.succeed(threadId === taskThread && worktreePath === taskMain),
      );
      const providerWorkspace = yield* call(taskThread, { list: true }, provider).pipe(
        withProviderGrant,
        Effect.flatMap(Schema.decodeUnknownEffect(FeatureEvidenceWorkspace)),
      );
      expect(providerWorkspace.repositories).toEqual(taskRepositories.slice(0, 1));
      expect(
        (yield* call(taskThread, { repositoryId: taskRepository.id }, provider).pipe(
          withProviderGrant,
          Effect.flip,
        )).code,
      ).toBe("unavailable");
      expect(replies).toBe(previousReplies);
      expect(
        yield* call(taskThread, { repositoryId: taskRepositories[0]!.id }, provider).pipe(
          withProviderGrant,
        ),
      ).toMatchObject({ repositoryRoot: yield* fs.realPath(taskMain) });

      const parked = path.join(task, "parked");
      yield* fs.rename(taskSibling, parked);
      expect(
        (yield* call(taskThread, { repositoryId: taskRepository.id }).pipe(Effect.flip)).code,
      ).toBe("unavailable");
      expect((yield* readWorkspace(taskThread)).repositories).toEqual(taskRepositories.slice(0, 1));
      yield* fs.rename(parked, taskSibling);

      holdReply = true;
      const pending = yield* call(taskThread, { repositoryId: taskRepository.id }).pipe(
        Effect.flip,
        Effect.forkScoped,
      );
      yield* Deferred.await(paused);
      yield* append({
        ...base(projectA, "untrack-sibling"),
        type: "project.meta-updated",
        payload: { projectId: projectA, trackedFolders: [], updatedAt: now },
      }).pipe(Effect.provide(fixture.infrastructure));
      yield* Deferred.succeed(resume, undefined);
      expect((yield* Fiber.join(pending)).code).toBe("unavailable");
      expect(
        (yield* call(taskThread, { repositoryId: taskRepository.id }).pipe(Effect.flip)).code,
      ).toBe("unavailable");
      expect((yield* readWorkspace(taskThread)).repositories).toEqual(taskRepositories.slice(0, 1));

      const single = yield* Queue.take(started);
      expect(single.project.repositories).toEqual(catalog.slice(0, 1));
      expect((yield* single.worktrees({})).items.map(({ repositories }) => repositories)).toEqual([
        [{ repositoryId: catalog[0]?.id, checkout: yield* fs.realPath(main) }],
        [{ repositoryId: catalog[0]?.id, checkout: yield* fs.realPath(taskMain) }],
      ]);
    }).pipe(Effect.provide(Layer.provideMerge(VcsProcess.layer, platform)), Effect.scoped),
  );

  it.live("reads a listed repository without a thread until its checkout is replaced", () =>
    Effect.gen(function* () {
      let hold:
        | { readonly paused: Deferred.Deferred<void>; readonly resume: Deferred.Deferred<void> }
        | undefined;
      let replies = 0;
      const fixture = yield* harness({
        onWorkerOutput: () =>
          Effect.gen(function* () {
            replies++;
            if (hold === undefined) return;
            yield* Deferred.succeed(hold.paused, undefined);
            yield* Deferred.await(hold.resume);
          }),
      });
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const digest = yield* Digest.Digest;
      const vcs = yield* VcsProcess.VcsProcess;
      const git = (cwd: string, ...args: string[]) =>
        vcs.run({
          operation: "ProjectWorkers.test.git",
          command: "git",
          cwd,
          args: ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
        });
      const folder = (name: string) => ({ path: path.join(fixture.root, name), name });
      const repository = Effect.fn("ProjectWorkers.test.repository")(function* (name: string) {
        yield* fs.makeDirectory(folder(name).path);
        yield* git(folder(name).path, "init", "-q", "--template=");
        return { folder: folder(name), root: yield* fs.realPath(folder(name).path) };
      });
      const first = yield* repository("first");
      const second = yield* repository("second");
      const third = yield* repository("third");
      const fourth = yield* repository("fourth");
      yield* git(third.folder.path, "commit", "-q", "--allow-empty", "-m", "initial");
      for (const name of ["plain", "other-plain", "pending"])
        yield* fs.makeDirectory(folder(name).path);
      const link = folder("link");
      yield* fs.symlink(third.root, link.path);
      yield* Effect.gen(function* () {
        yield* create(projectA, folder("plain").path, [
          first.folder,
          second.folder,
          folder("pending"),
        ]);
        yield* create(projectB, folder("other-plain").path, [
          second.folder,
          link,
          { ...third.folder, name: third.root },
        ]);
      }).pipe(Effect.provide(fixture.infrastructure));
      const script = new TextEncoder().encode(`
        import { readFileSync } from "node:fs";
        import { createInterface } from "node:readline";
        let launched = false;
        for await (const line of createInterface({ input: process.stdin })) {
          if (!launched) { launched = true; continue; }
          const { id, ...value } = JSON.parse(line);
          try { value.marker = readFileSync(value.repositoryRoot + "/marker", "utf8"); } catch {}
          process.stdout.write(JSON.stringify({ id, value }) + "\\n");
        }
      `);
      const directory = path.join(
        fixture.root,
        featureResourceDirectory(identity.pluginId, identity.releaseId),
      );
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFile(path.join(directory, "read.mjs"), script, { mode: 0o444 });
      const worker = {
        localId: "index",
        version: 1,
        resources: [
          {
            localId: "read",
            kind: "node-worker",
            protocol: "query-v1",
            path: "read.mjs",
            sha256: Hex.encode(yield* digest.digest(Digest.sha256, script)),
            size: script.length,
            platforms: ["linux", "darwin", "win32"],
            architectures: ["x64", "arm64"],
            maxFrameBytes: 4096,
            maxInputBytes: 4096,
          },
        ],
      } satisfies FeatureProjectWorkerImplementation["declaration"];
      const operation = defineFeatureOperation({
        localId: "read-repository",
        version: "1",
        scope: "project",
        access: "read",
        input: Schema.Struct({
          list: Schema.optionalKey(Schema.Boolean),
          repositoryId: Schema.optionalKey(Schema.NullOr(Schema.String)),
        }),
        output: PluginOperationJson,
        error: Schema.Never,
      });
      const release: FeaturePluginRelease = {
        ...identity,
        format: 29,
        effectVersion: effectPackageJson.version,
        reactVersion: "19.2.4",
        operations: [operation],
        contributions: [],
        artifacts: {
          node: { entry: "https://example.invalid/mf-manifest.json", expose: "./feature" },
        },
        projectWorkers: [worker],
      };
      const started = yield* Queue.unbounded<FeatureProjectWorker["Service"]>();
      const layer = FeatureRuntime.layerFromSelectionWithDomains(
        { format: 1, plugins: [{ enabled: true, release }] },
        async () => ({
          featurePlugin: {
            ...identity,
            target: "node",
            activate: Effect.succeed([
              implementFeatureOperation(operation, (input) =>
                Effect.gen(function* () {
                  const host = yield* FeatureServiceInvocation;
                  if (input.list)
                    return host.readProjectRepositories
                      ? yield* host.readProjectRepositories
                      : { refused: "no-listing" };
                  if (!("repositoryId" in input))
                    return host.queryProjectRoot
                      ? yield* host.queryProjectRoot("index", "read", { probe: true })
                      : { refused: "no-root-read" };
                  if (!host.queryProjectRepository) return { refused: "no-repository-read" };
                  return yield* host.queryProjectRepository(
                    "index",
                    "read",
                    { probe: true },
                    input.repositoryId as string,
                  );
                }).pipe(
                  Effect.catchTags({
                    FeatureServiceError: ({ reason }) => Effect.succeed({ refused: reason }),
                  }),
                ),
              ),
            ]),
            projectWorkers: [
              {
                declaration: worker,
                run: FeatureProjectWorker.pipe(
                  Effect.tap((context) => Queue.offer(started, context)),
                  Effect.andThen(Effect.never),
                ),
              },
            ],
          },
        }),
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            DomainRegistry.layer,
            TaskRegistry.layer,
            DomainStore.layer,
            FeatureStateStore.layer,
          ),
        ),
        Layer.provide(Layer.succeedContext(fixture.hostContext)),
        Layer.provide(Layer.succeedContext(fixture.infrastructure)),
        Layer.provide(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(environmentId),
          }),
        ),
      );
      const runtime = Context.get(yield* Layer.build(layer), FeatureRuntime.FeatureRuntime);
      expect(runtime.catalog[0]?.available).toBe(true);
      const full = {
        sessionId: "full",
        scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope],
      };
      const readOnly = { sessionId: "read-only", scopes: [AuthOrchestrationReadScope] };
      const invoke = (projectId: ProjectId, input: typeof operation.input.Type, principal = full) =>
        runtime
          .invoke(
            {
              pluginId: identity.pluginId,
              releaseId: identity.releaseId,
              generation: runtime.catalog[0]?.generation ?? "unavailable",
              operationId: operation.localId,
              operationVersion: operation.version,
              requestId: "project-repository",
              scope: { type: "project", environmentId, projectId },
              input,
            },
            principal,
          )
          .pipe(Effect.map(({ value }) => value));
      const read = (projectId: ProjectId, repositoryId: string | null = null, principal = full) =>
        invoke(projectId, { repositoryId }, principal);
      const list = Effect.fn("ProjectWorkers.test.list")(function* (projectId: ProjectId) {
        const listing = (yield* invoke(projectId, { list: true })) as ReadonlyArray<{
          readonly id: string;
          readonly name: string;
        }>;
        for (const row of listing)
          expect(row).toEqual({
            id: expect.stringMatching(/^[a-f0-9]{64}\.[a-f0-9]{64}$/),
            name: expect.any(String),
          });
        expect(JSON.stringify(listing)).not.toContain(fixture.root);
        return Object.fromEntries(listing.map(({ id, name }) => [name, id]));
      });
      const unselected = { input: { probe: true }, worktreePath: null };
      const selected = (root: string, marker?: string) => ({
        ...unselected,
        repositoryRoot: root,
        ...(marker === undefined ? {} : { marker }),
      });
      const refused = { refused: "unavailable" };
      const late = Effect.fn("ProjectWorkers.test.late")(function* <E, R>(
        projectId: ProjectId,
        repositoryId: string | undefined,
        change: Effect.Effect<unknown, E, R>,
      ) {
        const paused = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        hold = { paused, resume };
        const pending = yield* read(projectId, repositoryId).pipe(Effect.forkScoped);
        yield* Deferred.await(paused);
        yield* change;
        hold = undefined;
        yield* Deferred.succeed(resume, undefined);
        return yield* Fiber.join(pending);
      });
      const silent = Effect.fn("ProjectWorkers.test.silent")(function* <A, E, R>(
        attempt: Effect.Effect<A, E, R>,
      ) {
        const before = replies;
        const result = yield* attempt;
        expect(replies).toBe(before);
        return result;
      });

      const workers = yield* Effect.all([Queue.take(started), Queue.take(started)]);
      const catalog = workers.find(({ project }) => project.projectId === projectA)!.project
        .repositories;
      expect(catalog.map(({ name }) => name)).toEqual(["first", "second"]);
      const listedA = yield* list(projectA);
      const listedB = yield* list(projectB);
      expect(Object.keys(listedA)).toEqual(["first", "second"]);
      expect(Object.keys(listedB)).toEqual(["second", "link"]);
      expect(listedA.second).not.toBe(listedB.second);

      expect(yield* invoke(projectA, {})).toEqual(unselected);
      expect(yield* read(projectA, listedA.second)).toEqual(selected(second.root));
      expect(yield* read(projectA, listedA.first)).toEqual(selected(first.root));
      expect(yield* read(projectB, listedB.second)).toEqual(selected(second.root));
      expect(yield* read(projectB, listedB.link)).toEqual(selected(third.root));
      const threadId = ThreadId.make("shared-checkout");
      yield* createThread(projectA, threadId, null).pipe(Effect.provide(fixture.infrastructure));
      const threadRepositories = yield* Context.get(
        fixture.hostContext,
        EvidenceHost.FeatureEvidenceHost,
      ).repositories({
        scope: { environmentId, projectId: projectA, threadId },
        threadCheckoutOnly: false,
      });
      const threadRepository = threadRepositories.find(({ root }) => root === second.root)!;
      expect(threadRepository.id).not.toBe(listedA.second);
      for (const repositoryId of [
        threadRepository.id,
        catalog[1]!.id,
        listedB.second,
        second.root,
        "",
        null,
      ])
        expect(yield* silent(read(projectA, repositoryId))).toEqual(refused);
      expect(yield* silent(invoke(projectA, { list: true }, readOnly))).toEqual({
        refused: "no-listing",
      });
      expect(yield* silent(read(projectA, listedA.second, readOnly))).toEqual({
        refused: "no-repository-read",
      });

      yield* git(folder("pending").path, "init", "-q", "--template=");
      const { pending } = yield* list(projectA);
      expect(yield* read(projectA, pending)).toEqual(
        selected(yield* fs.realPath(folder("pending").path)),
      );
      expect(catalog.map(({ name }) => name)).toEqual(["first", "second"]);

      const parked = folder("parked").path;
      expect(yield* late(projectA, listedA.second, fs.rename(second.folder.path, parked))).toEqual(
        refused,
      );
      expect(Object.keys(yield* list(projectA))).toEqual(["first", "pending"]);
      yield* fs.rename(parked, second.folder.path);
      expect(yield* read(projectA, listedA.second)).toEqual(selected(second.root));

      const retire = (name: string) => fs.rename(second.folder.path, folder(name).path);
      const worktree = (target: string, branch: string) =>
        git(third.folder.path, "worktree", "add", "-q", "-b", branch, target);
      yield* worktree(folder("elsewhere").path, "elsewhere");
      const replacements = [
        [
          "a new directory",
          Effect.gen(function* () {
            yield* retire("retired");
            yield* fs.makeDirectory(second.folder.path);
            yield* git(second.folder.path, "init", "-q", "--template=");
          }),
        ],
        [
          "a new .git in the same directory",
          Effect.gen(function* () {
            yield* fs.rename(path.join(second.folder.path, ".git"), folder("retired-git").path);
            yield* git(second.folder.path, "init", "-q", "--template=");
          }),
        ],
        [
          "a linked worktree of another repository",
          retire("retired-directory").pipe(Effect.andThen(worktree(second.folder.path, "linked"))),
        ],
        [
          "another worktree of that repository in the same directory",
          fs.copyFile(
            path.join(folder("elsewhere").path, ".git"),
            path.join(second.folder.path, ".git"),
          ),
        ],
      ] as const;
      for (const [marker, replace] of replacements) {
        const stale = (yield* list(projectA)).second;
        const replaced = replace.pipe(
          Effect.andThen(fs.writeFileString(path.join(second.folder.path, "marker"), marker)),
        );
        expect(yield* late(projectA, stale, replaced)).toEqual(refused);
        expect(yield* silent(read(projectA, stale))).toEqual(refused);
        const current = (yield* list(projectA)).second;
        expect(current).not.toBe(stale);
        expect(yield* read(projectA, current)).toEqual(selected(second.root, marker));
      }
      expect(yield* silent(read(projectB, listedB.second))).toEqual(refused);

      const repoint = fs.remove(link.path).pipe(Effect.andThen(fs.symlink(fourth.root, link.path)));
      expect(yield* late(projectB, listedB.link, repoint)).toEqual(refused);
      expect(yield* silent(read(projectB, listedB.link))).toEqual(refused);
      const relinked = yield* list(projectB);
      expect(Object.keys(relinked)).toEqual(["second", "link", "Repository"]);
      expect(yield* read(projectB, relinked.link)).toEqual(selected(fourth.root));

      const current = yield* list(projectA);
      expect(
        yield* late(
          projectA,
          current.first,
          append({
            ...base(projectA, "untrack-first"),
            type: "project.meta-updated",
            payload: {
              projectId: projectA,
              trackedFolders: [second.folder, third.folder],
              updatedAt: now,
            },
          }).pipe(Effect.provide(fixture.infrastructure)),
        ),
      ).toEqual(refused);
      expect((yield* Queue.take(started)).project.repositories[0]?.id).toBe(catalog[1]!.id);
      expect(yield* silent(read(projectA, current.first))).toEqual(refused);
      const tracked = yield* list(projectA);
      expect(Object.keys(tracked)).toEqual(["second", "third"]);
      expect(tracked.second).toBe(current.second);
      expect(tracked.third).not.toBe(relinked.Repository);
      expect(yield* read(projectA, tracked.third)).toEqual(selected(third.root));
      expect(yield* invoke(projectA, {})).toEqual(unselected);
    }).pipe(Effect.provide(Layer.provideMerge(VcsProcess.layer, platform)), Effect.scoped),
  );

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
            {
              threadId: ownThread,
              worktreePath: ownWorktree,
              branch: "topic",
              archived: false,
              repositories: [],
            },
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
