import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  EnvironmentId,
  EventId,
  PluginOperationJson,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { FeatureEvidence } from "@t3tools/plugin-api/feature-evidence";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import {
  defineFeatureDomainCommand,
  defineFeatureTask,
  validateFeatureDomainImplementation,
} from "@t3tools/plugin-api/feature-domain";
import {
  FEATURE_PLUGIN_API_VERSION,
  decodeFeaturePluginSelection,
} from "@t3tools/plugin-api/feature-release";
import {
  FeatureInvocation,
  implementFeatureOperation,
  FeatureDomainReadError,
} from "@t3tools/plugin-api/feature-server";
import { FeatureServiceInvocation } from "@t3tools/plugin-api/feature-services";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import effectPackageJson from "effect/package.json" with { type: "json" };

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as FeatureEvidenceHost from "./FeatureEvidenceHost.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DomainCommit from "./DomainCommit.ts";
import * as DomainRegistry from "./DomainRegistry.ts";
import * as DomainStore from "./DomainStore.ts";
import * as TaskRegistry from "./TaskRegistry.ts";
import { registerFeatureContributions } from "./FeatureContributions.ts";
import { FeatureCheckoutIdentity } from "./FeatureCheckoutIdentity.ts";
import {
  FeatureProjectRepositories,
  FeatureProjectRepositoryError,
} from "./FeatureProjectRepositories.ts";
import { unavailableProjectStorage } from "./FeatureProjectStorageStore.ts";
import { compileFeatureOperations, makeFeatureDispatch } from "./FeatureRuntime.ts";
import { compileFeatureTools } from "./FeatureToolDispatch.ts";

const environmentId = EnvironmentId.make("environment:tools");
const projectId = ProjectId.make("project:tools");
const threadId = ThreadId.make("thread:tools");
const now = DateTime.makeUnsafe("2026-11-01T00:00:00.000Z");
const reader = { sessionId: "session:read", scopes: [AuthOrchestrationReadScope] };
const files = { ...reader, scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope] };
const operator = { sessionId: "session:operate", scopes: [AuthOrchestrationOperateScope] };
const generation = "generation-1";
const child = makeThread(ThreadId.make("thread:child"), now, {
  projectId,
  worktreePath: "/child",
  lineage: { parentThreadId: threadId, relationshipToParent: "subagent", rootThreadId: threadId },
});
const unrelated = makeThread(ThreadId.make("thread:unrelated"), now, { projectId });
const task = {
  localId: "record",
  version: 1,
  lane: "maintenance",
  recovery: "replay-safe",
  maxAttempts: 1,
  timeoutMs: 5000,
  retryDelayMs: 0,
} as const;
const declaration = {
  localId: "ledger",
  stateVersion: 1,
  commands: [{ localId: "save", version: "1" }],
  tasks: [task],
  events: [{ localId: "saved", version: 1 }],
};
const domain = validateFeatureDomainImplementation(
  {
    declaration,
    initialState: 0,
    state: Schema.Int,
    events: [{ localId: "saved", version: 1, payload: Schema.Int }],
    tasks: [
      defineFeatureTask({
        ...task,
        payload: Schema.Int,
        error: Schema.Never,
        run: () => Effect.die("No task executor in this fixture"),
      }),
    ],
    commands: [
      defineFeatureDomainCommand({
        localId: "save",
        version: "1",
        input: Schema.Struct({ queue: Schema.Boolean }),
        output: Schema.Int,
        error: Schema.Never,
        decide: ({ command }) =>
          Result.succeed({
            state: 1,
            events: [{ localId: "saved", version: 1, payload: 1 }],
            intents: [],
            jobs: command.queue
              ? [{ localId: "record", version: 1, key: "one", serializationKey: "one", payload: 1 }]
              : [],
            result: 1,
          }),
      }),
    ],
  },
  declaration,
);
const read = defineFeatureOperation({
  localId: "inspect",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({ action: Schema.String, threadId: ThreadId, toolId: Schema.String }),
  output: PluginOperationJson,
  error: Schema.String,
});
const tool = {
  title: "Inspect",
  description: "Read one thread.",
  operationId: read.localId,
  access: "read",
};
const command = {
  title: "Save",
  description: "Record a value.",
  access: "command",
  domainId: "ledger",
  commandId: "save",
  commandVersion: "1",
};
const release = decodeFeaturePluginSelection({
  format: 1,
  plugins: [
    {
      enabled: true,
      release: {
        format: 29,
        pluginId: "example/tools",
        releaseId: "tools-v1",
        hostApiVersion: FEATURE_PLUGIN_API_VERSION,
        effectVersion: effectPackageJson.version,
        reactVersion: "19.2.4",
        artifacts: {
          node: {
            entry: "https://plugins.example.test/tools/node/mf-manifest.json",
            expose: "./feature",
          },
        },
        contributions: [],
        evidence: { version: "3" },
        domains: [declaration],
        operations: [
          { localId: read.localId, version: read.version, scope: read.scope, access: read.access },
        ],
        tools: [
          { ...tool, localId: "local" },
          { ...tool, localId: "child", descendantRead: true },
          { ...tool, localId: "paired", linkedEnvironments: true },
          { ...tool, localId: "preview", resultMedia: "preview-observation" },
          { ...command, localId: "save", effects: "data" },
          { ...command, localId: "queue", effects: "host" },
        ],
      },
    },
  ],
}).plugins[0]!.release;

const stores = Layer.mergeAll(
  DomainStore.layer,
  OrchestrationEventStore.layer,
  EffectOutbox.layer,
  CommandReceiptStore.layer,
  EventStore.layer,
  ProjectStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ThreadViewers.layer,
  TurnItemPositionStore.layer,
);
const services = Layer.merge(DomainCommit.layer, FeatureEvidenceHost.layer).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      EventSink.layerFromStoresWithDomains.pipe(Layer.provideMerge(stores)),
      DomainRegistry.layer,
      TaskRegistry.layer,
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
      Layer.succeed(FeatureCheckoutIdentity, {
        capture: (path) => Effect.succeed({ path, root: path, key: path }),
        verify: () => Effect.void,
      }),
      Layer.succeed(FeatureProjectRepositories, {
        projectInventory: () =>
          Effect.succeed({ repositories: [], checkouts: () => Effect.succeed(new Map()) }),
        projectRepositories: () => Effect.succeed([]),
        hasUnreadableRepository: () => Effect.succeed(false),
        projectWorktrees: () => Effect.succeed({ worktrees: [], truncated: false, partial: false }),
        threadRepositories: () => Effect.succeed([]),
      }),
    ),
  ),
);
const layer = services.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

// Exercise registration and dispatch with a controlled activation lifetime.
const setup = Effect.fn("test.featureTools")(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const commandId = CommandId.make("create:tools");
  const at = DateTime.formatIso(now);
  yield* sink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.create",
    acceptedAt: now,
    event: {
      eventId: EventId.make("created:project"),
      aggregateKind: "project",
      aggregateId: projectId,
      commandId,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      occurredAt: at,
      type: "project.created",
      payload: {
        projectId,
        title: "Tools",
        workspaceRoot: "/project",
        defaultModelSelection: null,
        scripts: [],
        createdAt: at,
        updatedAt: at,
      },
    },
  });
  for (const thread of [makeThread(threadId, now, { projectId }), child, unrelated])
    yield* sink.write({ events: [threadCreatedEvent("created:" + thread.id, thread)] });

  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_subagents
    (subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status, updated_at, payload_json)
    VALUES ('task:child', ${threadId}, 'node:parent', 'fixture', ${child.id}, 'app_owned', 'running', ${at}, '{}')`;
  const scope = yield* Scope.fork(yield* Effect.scope);
  const host = yield* FeatureEvidenceHost.FeatureEvidenceHost;
  const bindEvidence = (
    scope: FeatureInvocation["Service"]["scope"],
    isCurrent: Effect.Effect<boolean>,
  ) => host.bind({ scope, version: "3", isCurrent });
  const state = {
    current: true,
    invocations: [] as FeatureInvocation["Service"][],
    workers: [] as Array<string | null>,
    repositoryReads: 0,
    duringRepositoryRead: Effect.void as Effect.Effect<void>,
    during: Effect.void as Effect.Effect<void>,
    duringWorker: Effect.void as Effect.Effect<void>,
    afterScopeRead: Effect.void as Effect.Effect<void>,
  };
  const afterScopeRead = <A, E>(read: Effect.Effect<A, E>) =>
    Effect.tap(read, () => {
      const hook = state.afterScopeRead;
      state.afterScopeRead = Effect.void;
      return hook;
    });
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const isCurrent = () => state.current && scope.state._tag !== "Closed";
  const operations = compileFeatureOperations(
    [
      implementFeatureOperation(read, (input) =>
        Effect.gen(function* () {
          const invocation = yield* FeatureInvocation;
          state.invocations.push(invocation);
          const service = yield* FeatureServiceInvocation;
          expect(service.scope).toMatchObject(invocation.scope);
          expect(Option.isNone(yield* Effect.serviceOption(SqlClient.SqlClient))).toBe(true);
          const unavailable = () => new FeatureDomainReadError({ reason: "unavailable" });
          if (input.action === "activity") {
            const evidence = yield* FeatureEvidence;
            const { revision, workspaceRoot, cwd } = yield* evidence.readWorkspace;
            const page = yield* evidence.query({ kind: "message", revision, limit: 100 });
            const denied = yield* Effect.flip(
              evidence.readRecord({
                kind: "message",
                revision,
                id: "message",
                offset: 0,
                limit: 10,
              }),
            );
            const domain = yield* Effect.flip(invocation.readDomainSnapshot("ledger"));
            return {
              count: page.items.length,
              workspaceRoot,
              cwd,
              record: denied.reason,
              domain: domain.reason,
              checkout: evidence.readCheckoutIdentity
                ? (yield* Effect.flip(evidence.readCheckoutIdentity(revision))).reason
                : "unavailable",
            };
          }
          if (input.action === "links") {
            if (!invocation.readDelegationLinks) return yield* unavailable();
            const result = yield* invocation.readDelegationLinks;
            return { links: result.links.map((link) => ({ ...link })), partial: result.partial };
          }
          if (input.action === "expand" || input.action === "metadata") {
            if (!invocation.readDescendantTool) return yield* unavailable();
            return yield* invocation.readDescendantTool({
              ...input,
              input: { ...input, action: input.action === "metadata" ? "inspect" : "worker" },
            });
          }
          if (input.action === "peer") {
            if (!invocation.readPeer || !invocation.listPeers) return yield* unavailable();
            yield* invocation.listPeers();
            return yield* invocation.readPeer({
              environmentId: "other",
              threadId: input.threadId,
              toolId: input.toolId,
              input: { ...input, action: "inspect" },
            });
          }
          if (input.action === "repositories" || input.action === "repository-worker") {
            const evidence = yield* FeatureEvidence;
            const workspace = yield* evidence.readWorkspaceWithRepositories ?? unavailable();
            const repository = workspace.repositories?.[0];
            if (repository === undefined) return yield* unavailable();
            if (input.action === "repositories")
              return { id: repository.id, name: repository.name };
            if (!invocation.queryProjectWorker) return yield* unavailable();
            return yield* invocation
              .queryProjectWorker("worker", "inspect", {}, repository.id)
              .pipe(Effect.mapError(unavailable));
          }
          if (input.action === "worker") {
            if (!invocation.queryProjectWorker) return yield* unavailable();
            return yield* invocation.queryProjectWorker("worker", "inspect", {}).pipe(
              Effect.mapError(unavailable),
              Effect.tap(() => state.during),
            );
          }
          yield* state.during;
          if (input.action === "error") return yield* Effect.fail("private");
          return invocation.scope.threadId;
        }),
      ),
    ],
    release,
  );
  const tools = compileFeatureTools(release, generation, operations, [domain], isCurrent);
  const contributions = yield* registerFeatureContributions({
    release,
    generation,
    plugin: { domains: [domain] },
    isCurrent,
    isOpen: isCurrent,
    services: { resolve: () => Effect.succeed({ status: "absent" }) },
    projectStorage: unavailableProjectStorage,
    queryWorker: undefined,
    bindEvidence,
  }).pipe(Scope.provide(scope));
  const runtime = yield* makeFeatureDispatch(
    new Map([
      [
        release.pluginId,
        {
          releaseId: release.releaseId,
          generation,
          scope,
          operations,
          ...contributions,
          bindEvidence,
          queryWorker: (_project, path, _worker, _resource, _input, repositoryRoot) =>
            Effect.gen(function* () {
              state.workers.push(path);
              yield* state.duringWorker;
              return repositoryRoot ?? path ?? "/project";
            }),
        },
      ],
    ]),
    () => !state.current,
    tools,
  ).pipe(
    Effect.provideService(ProjectStore.ProjectStoreV2, {
      ...projects,
      get: (id, options) => afterScopeRead(projects.get(id, options)),
    }),
    Effect.provideService(ProjectionStore.ProjectionStoreV2, {
      ...threads,
      findThread: (id) => afterScopeRead(threads.findThread(id)),
    }),
    Effect.provideService(FeatureProjectRepositories, {
      ...(yield* FeatureProjectRepositories),
      threadRepositories: ({ scope, repositoryId }) =>
        Effect.gen(function* () {
          state.repositoryReads++;
          if (scope.projectId !== projectId || scope.threadId !== threadId)
            return yield* new FeatureProjectRepositoryError({ reason: "unavailable" });
          yield* state.duringRepositoryRead;
          return repositoryId === undefined || repositoryId === "repository-id"
            ? [
                {
                  id: "repository-id",
                  projectRepositoryId: "project-repo",
                  name: "lib",
                  root: "/project/lib",
                },
              ]
            : [];
        }),
    }),
  );
  const request = (name: string, action = "inspect", toolId = "child") => ({
    name: tools.find((entry) => entry.declaration.localId === name)!.name,
    environmentId,
    threadId,
    requestId: "request:tools",
    input: { action, threadId: child.id, toolId },
  });
  const save = (name: string, queue = true) => ({
    ...request(name),
    input: { queue },
    commandId: CommandId.make("save:one"),
    expectedRevision: 0,
  });
  return { runtime, request, save, state, operations };
});

describe("feature tool dispatch", () => {
  it.effect(
    "pins declared codecs to the active release and refuses invalid calls before entry",
    () =>
      Effect.gen(function* () {
        const { runtime, request, state, operations } = yield* setup();
        expect(runtime.tools.map((t) => t.declaration.localId)).toEqual([
          "local",
          "child",
          "paired",
          "preview",
          "save",
          "queue",
        ]);
        expect(runtime.tools[0]!.name).toMatch(/^t3_plugin_[a-f0-9]{16}_local$/);
        expect(() =>
          compileFeatureTools(release, generation, operations, [], () => true),
        ).toThrow();
        expect(() =>
          compileFeatureTools(release, generation, operations, [domain], () => true, runtime.tools),
        ).toThrow();
        const call = request("local");
        for (const [args, code] of [
          [{ ...call, input: {} }, "invalid-input"],
          [{ ...call, environmentId: EnvironmentId.make("elsewhere") }, "invalid-scope"],
          [{ ...call, projectId: ProjectId.make("other") }, "invalid-scope"],
          [{ ...call, threadId: child.id, requireProjectRoot: true }, "invalid-scope"],
          [request("save"), "forbidden"],
          [{ ...call, name: "missing" }, "unavailable"],
          [{ ...call, peer: { mode: "incoming" } }, "forbidden"],
          [request("preview"), "unavailable"],
        ] as const)
          expect(yield* Effect.flip(runtime.invokeTool(args, files))).toMatchObject({ code });
        expect(yield* Effect.flip(runtime.invokeTool(call, operator))).toMatchObject({
          code: "forbidden",
        });
        expect(state.invocations).toHaveLength(0);
        expect((yield* runtime.invokeTool(call, reader)).value).toBe(threadId);
        expect(state.invocations[0]?.queryProjectWorker).toBeUndefined();
        state.current = false;
        expect(yield* Effect.flip(runtime.invokeTool(call, files))).toMatchObject({
          code: "unavailable",
        });
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("lists and queries a scoped repository only on explicit, authorized reads", () =>
    Effect.gen(function* () {
      const { runtime, request, state } = yield* setup();
      const list = request("local", "repositories");
      expect((yield* runtime.invokeTool(request("local", "worker"), files)).value).toBe("/project");
      expect(state.repositoryReads).toBe(0);
      expect(yield* Effect.flip(runtime.invokeTool(list, reader))).toMatchObject({
        code: "unavailable",
      });
      expect(
        yield* Effect.flip(
          runtime.invokeTool({ ...list, projectId: ProjectId.make("foreign") }, files),
        ),
      ).toMatchObject({ code: "invalid-scope" });
      expect(state.repositoryReads).toBe(0);
      expect((yield* runtime.invokeTool(list, files)).value).toEqual({
        id: "repository-id",
        name: "lib",
      });
      expect(state.repositoryReads).toBe(1);
      expect((yield* runtime.invokeTool(request("local", "repository-worker"), files)).value).toBe(
        "/project/lib",
      );
      expect(state.workers).toEqual([null, null]);
      expect(state.repositoryReads).toBe(4);
      const sql = yield* SqlClient.SqlClient;
      state.duringRepositoryRead = sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.worktreePath', '/replacement') WHERE thread_id = ${threadId}`.pipe(
        Effect.orDie,
        Effect.asVoid,
      );
      expect(yield* Effect.flip(runtime.invokeTool(list, files))).toMatchObject({
        code: "unavailable",
      });
      state.current = false;
      expect(yield* Effect.flip(runtime.invokeTool(list, files))).toMatchObject({
        code: "unavailable",
      });
      expect(state.repositoryReads).toBe(5);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("validates delivery against one snapshot of the project and thread", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "feature-tools-scope-" });
      const database = SqlitePersistence.layerFromPath(path.join(root, "state.sqlite")).pipe(
        Layer.provide(NodeServices.layer),
      );
      yield* Effect.gen(function* () {
        const { runtime, request, state } = yield* setup();
        const sql = yield* SqlClient.SqlClient;
        const moveThread = (worktreePath: string | null) =>
          sql`UPDATE orchestration_v2_projection_threads
            SET payload_json = json_set(payload_json, '$.worktreePath', ${worktreePath})
            WHERE thread_id = ${threadId}`;
        const moveProject = (workspaceRoot: string) =>
          sql`UPDATE projection_projects SET workspace_root = ${workspaceRoot}
            WHERE project_id = ${projectId}`;
        // Commit as a separate writer, outside the handler and any read transaction.
        const outside = yield* Effect.context<SqlClient.SqlClient>();
        const commit = (...writes: ReadonlyArray<ReturnType<typeof moveProject>>) =>
          Effect.all(writes).pipe(
            Effect.orDie,
            Effect.asVoid,
            Effect.updateContext((_: Context.Context<never>) => outside),
          );
        // The admitted checkout is /project with no worktree. Each schedule restores the admitted
        // row that the second final read sees, while the other row has already moved, so the
        // project and thread never identify /project together during the final check.
        for (const [handled, betweenReads] of [
          [commit(moveThread("/worktree")), commit(moveProject("/moved"), moveThread(null))],
          [commit(moveProject("/moved")), commit(moveProject("/project"), moveThread("/worktree"))],
        ] as const) {
          state.during = Effect.andThen(
            handled,
            Effect.sync(() => {
              state.afterScopeRead = betweenReads;
            }),
          );
          expect(yield* Effect.flip(runtime.invokeTool(request("local"), reader))).toMatchObject({
            code: "invalid-scope",
          });
          state.during = Effect.void;
          state.afterScopeRead = Effect.void;
          yield* commit(moveProject("/project"), moveThread(null));
          expect((yield* runtime.invokeTool(request("local"), reader)).value).toBe(threadId);
        }
      }).pipe(Effect.provide(services.pipe(Layer.provideMerge(database))));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "admits one local hop through stored lineage and confines the worker to the child's checkout",
    () =>
      Effect.gen(function* () {
        const { runtime, request, state } = yield* setup();
        const call = request("local", "expand");
        for (const input of [
          { ...call.input, threadId: unrelated.id },
          { ...call.input, threadId },
          { ...call.input, toolId: "local" },
          { ...call.input, toolId: "save" },
        ])
          expect(yield* Effect.flip(runtime.invokeTool({ ...call, input }, files))).toMatchObject({
            code: "unavailable",
          });
        expect(yield* Effect.flip(runtime.invokeTool(call, reader))).toMatchObject({
          code: "unavailable",
        });
        expect(state.workers).toEqual([]);
        expect((yield* runtime.invokeTool(call, files)).value).toBe("/child");
        const nested = state.invocations.at(-1)!;
        expect(nested.scope.threadId).toBe(child.id);
        expect(nested.readDescendantTool).toBeUndefined();
        expect(nested.readDelegationLinks).toBeUndefined();
        expect(nested.readPeer).toBeUndefined();
        expect(nested.listPeers).toBeUndefined();
        expect(
          yield* Effect.flip(nested.queryProjectWorker!("worker", "inspect", {})),
        ).toMatchObject({ reason: "unavailable" });
        const parent = state.invocations.at(-2)!;
        expect(
          yield* parent.readDescendantTool!({ ...call.input, input: {} }).pipe(
            Effect.provideService(FeatureInvocation, parent),
            Effect.flip,
          ),
        ).toMatchObject({ reason: "unavailable" });
        expect(state.workers).toEqual(["/child"]);
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect(
    "limits delegation discovery and metadata to paired local tasks for the active invocation",
    () =>
      Effect.gen(function* () {
        const { runtime, request, state } = yield* setup();
        const sql = yield* SqlClient.SqlClient;
        expect((yield* runtime.invokeTool(request("local", "links"), reader)).value).toEqual({
          links: [{ threadId: child.id, parentThreadId: threadId, depth: 1 }],
          partial: false,
        });
        const invocation = state.invocations[0]!;
        expect(
          yield* invocation.readDelegationLinks!.pipe(
            Effect.provideService(FeatureInvocation, invocation),
            Effect.flip,
          ),
        ).toMatchObject({ reason: "unavailable" });
        const call = request("local", "metadata");
        expect((yield* runtime.invokeTool(call, reader)).value).toBe(child.id);
        expect(state.invocations.at(-1)?.queryProjectWorker).toBeUndefined();
        expect(state.invocations.at(-1)?.readDelegationLinks).toBeUndefined();
        state.during =
          sql`DELETE FROM orchestration_v2_projection_subagents WHERE child_thread_id = ${child.id}`.pipe(
            Effect.orDie,
            Effect.asVoid,
          );
        expect(yield* Effect.flip(runtime.invokeTool(call, reader))).toMatchObject({
          code: "unavailable",
        });
        expect((yield* runtime.invokeTool(request("local", "links"), reader)).value).toEqual({
          links: [],
          partial: false,
        });
        expect(yield* Effect.flip(runtime.invokeTool(call, reader))).toMatchObject({
          code: "unavailable",
        });
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect.each(["worker", "expand"])(
    "withholds %s data when file access is revoked after the worker returns",
    (action) =>
      Effect.gen(function* () {
        const { runtime, request, state } = yield* setup();
        const caller = { ...files, scopes: [...files.scopes] };
        state.during = Effect.sync(() => {
          caller.scopes.splice(caller.scopes.indexOf(AuthFilesystemReadScope), 1);
        });
        expect(
          yield* Effect.flip(runtime.invokeTool(request("local", action), caller)),
        ).toMatchObject({
          code: "unavailable",
        });
        expect(state.workers).toHaveLength(1);
        expect(caller.scopes).not.toContain(AuthFilesystemReadScope);
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect.each(["archive", "task", "filesystem"] as const)(
    "withholds a worker reply after a change to %s",
    (change) =>
      Effect.gen(function* () {
        const { runtime, request, state } = yield* setup();
        const threads = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const caller = { ...files, scopes: [...files.scopes] };
        state.duringWorker =
          change === "task"
            ? sql`DELETE FROM orchestration_v2_projection_subagents WHERE child_thread_id = ${child.id}`.pipe(
                Effect.orDie,
                Effect.asVoid,
              )
            : change === "filesystem"
              ? Effect.sync(() => {
                  caller.scopes.splice(caller.scopes.indexOf(AuthFilesystemReadScope), 1);
                })
              : threads
                  .apply({
                    type: "thread.archived",
                    threadId: child.id,
                    id: EventId.make("archived:child"),
                    occurredAt: now,
                    payload: { ...child, archivedAt: now },
                  })
                  .pipe(Effect.orDie);
        expect(
          yield* Effect.flip(runtime.invokeTool(request("local", "expand"), caller)),
        ).toMatchObject({ code: "unavailable" });
        expect(state.workers).toEqual(["/child"]);
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect(
    "blocks a second hop and filesystem access on incoming calls, and expires outgoing callbacks",
    () =>
      Effect.gen(function* () {
        const { runtime, request, state } = yield* setup();
        const incoming = { ...request("paired"), peer: { mode: "incoming" as const } };
        expect((yield* runtime.invokeTool(incoming, files)).value).toBe(threadId);
        const remote = state.invocations[0]!;
        for (const capability of [
          "queryProjectWorker",
          "checkout",
          "readPeer",
          "listPeers",
          "readDescendantTool",
          "readDelegationLinks",
        ] as const)
          expect(remote[capability]).toBeUndefined();
        expect(
          (yield* runtime.invokeTool(
            { ...request("paired", "activity"), peer: incoming.peer },
            files,
          )).value,
        ).toEqual({
          count: 0,
          workspaceRoot: "",
          cwd: "",
          record: "unavailable",
          domain: "unavailable",
          checkout: "unavailable",
        });
        let calls = 0;
        const peer = {
          mode: "outgoing" as const,
          projectId,
          reads: {
            listPeers: () => Effect.succeed([{ environmentId: "other", label: "Other" }]),
            readPeer: () =>
              Effect.sync(() => {
                calls++;
                return "bounded";
              }),
          },
        };
        expect(
          yield* Effect.flip(
            runtime.invokeTool({ ...request("local", "peer", "local"), peer }, reader),
          ),
        ).toMatchObject({ code: "unavailable" });
        expect(
          (yield* runtime.invokeTool({ ...request("local", "peer", "paired"), peer }, reader))
            .value,
        ).toBe("bounded");
        const parent = state.invocations.at(-1)!;
        expect(
          yield* parent.readPeer!({
            environmentId: "other",
            threadId,
            toolId: "paired",
            input: {},
          }).pipe(Effect.provideService(FeatureInvocation, parent), Effect.flip),
        ).toMatchObject({ reason: "unavailable" });
        expect(calls).toBe(1);
        const caller = { ...reader, scopes: [...reader.scopes] };
        const revoke = {
          ...peer,
          reads: {
            ...peer.reads,
            readPeer: () =>
              Effect.sync(() => {
                caller.scopes.length = 0;
                return "private";
              }),
          },
        };
        expect(
          yield* Effect.flip(
            runtime.invokeTool({ ...request("local", "peer", "paired"), peer: revoke }, caller),
          ),
        ).toMatchObject({ code: "unavailable" });
        expect(caller.scopes).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect.each(["session", "read", "activation"] as const)(
    "withholds success and plugin errors after revoking %s",
    (change) =>
      Effect.gen(function* () {
        const { runtime, request, state } = yield* setup();
        for (const action of ["inspect", "error"]) {
          state.current = true;
          const principal = { ...reader, scopes: [...reader.scopes] };
          state.during = Effect.sync(() => {
            if (change === "read") principal.scopes.length = 0;
            if (change === "activation") state.current = false;
            if (change === "session") principal.sessionId = "replaced";
          });
          const error = yield* Effect.flip(runtime.invokeTool(request("local", action), principal));
          expect(error).toMatchObject({ code: "unavailable" });
          expect(error.pluginError).toBeUndefined();
        }
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("interrupts the worker when the caller cancels its nested read", () =>
    Effect.gen(function* () {
      const { runtime, request, state } = yield* setup();
      const entered = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      state.duringWorker = Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
      );
      const pending = yield* runtime
        .invokeTool(request("local", "expand"), files)
        .pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(pending);
      expect(yield* Deferred.isDone(stopped)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect(
    "routes declared commands through the domain commit and keeps host tasks out of data-only calls",
    () =>
      Effect.gen(function* () {
        const { runtime, save } = yield* setup();
        const sql = yield* SqlClient.SqlClient;
        const rows = sql`SELECT effect_id FROM orchestration_v2_effect_outbox`;
        expect(yield* Effect.flip(runtime.invokeCommandTool(save("queue"), reader))).toMatchObject({
          code: "forbidden",
        });
        expect(
          yield* Effect.flip(runtime.invokeCommandTool(save("local"), operator)),
        ).toMatchObject({ code: "forbidden" });
        const peerCommand = { ...save("queue"), peer: { mode: "incoming" } };
        expect(yield* Effect.flip(runtime.invokeCommandTool(peerCommand, operator))).toMatchObject({
          code: "forbidden",
        });
        expect(yield* Effect.flip(runtime.invokeCommandTool(save("save"), operator))).toMatchObject(
          { code: "forbidden" },
        );
        expect(yield* rows).toHaveLength(0);
        const request = save("queue");
        expect(yield* runtime.invokeCommandTool(request, operator)).toMatchObject({
          commandId: request.commandId,
          revision: 1,
          replayed: false,
        });
        expect(yield* runtime.invokeCommandTool(request, operator)).toMatchObject({
          commandId: request.commandId,
          revision: 1,
          replayed: true,
        });
        expect(
          yield* Effect.flip(
            runtime.invokeCommandTool(request, { ...operator, sessionId: "another" }),
          ),
        ).toMatchObject({ code: "conflict" });
        expect(yield* rows).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
