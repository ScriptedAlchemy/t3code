import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "effect-rstest";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  EventId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { PluginCommandError, PluginOperationJson } from "@t3tools/contracts/plugins";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { FeatureResourceError } from "@t3tools/plugin-api/feature-resources";
import { FeatureEvidence } from "@t3tools/plugin-api/feature-evidence";
import { defineFeatureOperation } from "@t3tools/plugin-api/feature";
import {
  defineFeatureDomainCommand,
  defineFeatureTask,
  implementFeatureProjectCommand,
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
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";
import effectPackageJson from "effect/package.json" with { type: "json" };

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import { liveThreadShell, liveThreadsLayer } from "../mcp/McpToolAccess.testkit.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { ProjectWorkersError } from "./FeatureProjectWorkers.ts";
import * as FeatureEvidenceHost from "./FeatureEvidenceHost.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { stableId } from "./canonicalIdentity.ts";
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
import {
  compileFeatureOperations,
  FeatureRuntime,
  layerEmpty,
  makeFeatureDispatch,
} from "./FeatureRuntime.ts";
import { compileFeatureTools } from "./FeatureToolDispatch.ts";

const environmentId = EnvironmentId.make("environment:tools");
const projectId = ProjectId.make("project:tools");
const threadId = ThreadId.make("thread:tools");
const now = DateTime.makeUnsafe("2026-11-01T00:00:00.000Z");
const reader = { sessionId: "session:read", scopes: [AuthOrchestrationReadScope] };
const files = { ...reader, scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope] };
const operator = { sessionId: "session:operate", scopes: [AuthOrchestrationOperateScope] };
const generation = "generation-1";
/** What the host erased from delivered context. `setup` clears it. */
const erased: Array<readonly [projectId: string, pluginId: string, sourceId: string]> = [];
/** The caller session each `save` decision saw, in order. `setup` clears it. */
const decisions: Array<string | undefined> = [];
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
  commands: [
    { localId: "save", version: "1" },
    { localId: "note", version: "1", scope: "project" as const },
    { localId: "forget", version: "1" },
  ],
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
        decide: ({ command, principal, allocatedIds }) => {
          decisions.push(principal?.sessionId);
          // Like a real plugin's, the job's key differs per command.
          const key = allocatedIds[0]!;
          return Result.succeed({
            state: 1,
            events: [{ localId: "saved", version: 1, payload: 1 }],
            intents: [],
            jobs: command.queue
              ? [{ localId: "record", version: 1, key, serializationKey: key, payload: 1 }]
              : [],
            result: 1,
          });
        },
      }),
      implementFeatureProjectCommand(
        {
          localId: "note",
          version: "1",
          scope: "project",
          input: Schema.Struct({ note: Schema.String }),
          output: Schema.String,
          error: Schema.Never,
        },
        ({ principal, scope }) => {
          decisions.push(principal.sessionId);
          return Result.succeed({ result: scope.projectId });
        },
      ),
      defineFeatureDomainCommand({
        localId: "forget",
        version: "1",
        input: Schema.Struct({ notify: Schema.Boolean }),
        output: Schema.Int,
        error: Schema.Never,
        decide: ({ command, snapshot }) => {
          decisions.push("forget");
          return Result.succeed({
            state: snapshot.state,
            events: [],
            intents: [
              { type: "context-source.erase", sourceId: "fact/1" },
              ...(command.notify ? [{ type: "notice.publish" as const, text: "Forgotten" }] : []),
            ],
            jobs: [],
            result: 1,
          });
        },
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
const readEverywhere = defineFeatureOperation({
  localId: "everywhere",
  version: "1",
  scope: "environment",
  access: "read",
  input: Schema.Struct({}),
  output: Schema.Json,
  error: Schema.Never,
});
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
          { localId: "everywhere", version: "1", scope: "environment", access: "read" },
        ],
        tools: [
          { ...tool, localId: "local" },
          { ...tool, localId: "everywhere", operationId: "everywhere" },
          { ...tool, localId: "child", descendantRead: true },
          { ...tool, localId: "paired", linkedEnvironments: true },
          { ...tool, localId: "preview", resultMedia: "preview-observation" },
          { ...command, localId: "save", effects: "data" },
          { ...command, localId: "queue", effects: "host" },
          { ...command, localId: "note", commandId: "note", effects: "data" },
          { ...command, localId: "forget", commandId: "forget", effects: "data" },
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
      EventSink.layerFromStoresWithDomains.pipe(
        Layer.provide(
          Layer.succeed(EventSink.FeatureCommitHooks, {
            eraseProjectSource: ({ projectId }, pluginId, sourceId) =>
              Effect.sync(() => void erased.push([projectId, pluginId, sourceId])),
          }),
        ),
        Layer.provideMerge(stores),
      ),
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
          Effect.succeed({
            repositories: [],
            checkouts: () => Effect.succeed(new Map()),
            verify: Effect.void,
            checkoutIds: [],
          }),
        checkoutExclusions: () => ({
          read: () => Effect.succeed({ state: "unavailable" }),
          verify: Effect.void,
        }),
        workspaceAccess: () => Effect.die("unexpected workspace grant"),
        projectRepositories: () => Effect.succeed([]),
        isPlainFolder: () => Effect.succeed(true),
        projectFolder: () =>
          Effect.succeed({ files: [], repositories: [], truncated: false, partial: false }),
        readableFolders: () => Effect.succeed({ folders: new Map(), complete: true }),
        projectWorktrees: () => Effect.succeed({ worktrees: [], truncated: false, partial: false }),
        threadRepositories: () => Effect.succeed([]),
        ownsThreadCheckout: () => Effect.succeed(true),
        refusedFolders: () => Effect.succeed([]),
      }),
    ),
  ),
);
const layer = services.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

// Exercise registration and dispatch with a controlled activation lifetime.
const setup = Effect.fn("test.featureTools")(function* () {
  decisions.length = 0;
  erased.length = 0;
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
    duringWorker: Effect.void as Effect.Effect<void, ProjectWorkersError>,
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
      implementFeatureOperation(readEverywhere, () =>
        FeatureServiceInvocation.useSync(({ scope }) => scope),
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
          "everywhere",
          "child",
          "paired",
          "preview",
          "save",
          "queue",
          "note",
          "forget",
        ]);
        expect(runtime.tools[0]!.name).toBe("t3_p_example__tools_local");
        expect(() =>
          compileFeatureTools(release, generation, operations, [], () => true),
        ).toThrow();
        expect(() =>
          compileFeatureTools(release, generation, operations, [domain], () => true, runtime.tools),
        ).toThrow();
        if (release.format !== 29 || !release.tools)
          throw new Error("Expected a release with tools");
        const first = release.tools[0];
        const compilePair = (pluginId: string, secondName: string) =>
          compileFeatureTools(
            {
              ...release,
              pluginId,
              tools: [
                { ...first, localId: "read-note" },
                { ...first, localId: secondName },
              ],
            },
            generation,
            operations,
            [domain],
            () => true,
          );
        expect(() => compilePair(release.pluginId, "read_note")).toThrow(/conflicts/);
        const longest = compilePair("tracedecay/workspace", "compare-thread-activity")[1]!;
        expect(("mcp__t3-code__" + longest.name).length).toBe(64);
        const shortened = compilePair("anotherteam/workspace", "compare-thread-activity")[1]!;
        expect(("mcp__t3-code__" + shortened.name).length).toBeLessThanOrEqual(64);
        expect(shortened.name).toMatch(/^t3_p_[\w-]+_compare-thread-activity$/);
        expect(() =>
          compilePair("anotherteam/workspace/very-long-plugin-name", "read_note"),
        ).toThrow(/conflicts/);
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

  it.effect("keeps the output limit when a plugin translates a worker error", () =>
    Effect.gen(function* () {
      const { runtime, request, state } = yield* setup();
      const call = request("local", "worker");
      for (const code of ["output-limit", "process"] as const) {
        state.duringWorker = Effect.fail(
          new ProjectWorkersError({
            reason: "unavailable",
            cause: new FeatureResourceError({ code }),
          }),
        );
        const error = yield* Effect.flip(runtime.invokeTool(call, files));
        expect(error.resultTooLarge === true).toBe(code === "output-limit");
      }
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
            listPeers: () =>
              Effect.succeed([
                {
                  environmentId: "other",
                  label: "Other",
                  status: "reachable" as const,
                  access: "read-only" as const,
                },
              ]),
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

  const pluginOff = "the plugin turns off";
  it.effect.each([
    [pluginOff, "saved", undefined],
    [pluginOff, "unknown", { code: "cancelled", retryable: true }],
    ["the session is replaced", "saved", { code: "unavailable", retryable: false }],
    ["the permission is revoked", "saved", { code: "forbidden", retryable: false }],
    ["the thread is archived", "saved", { code: "invalid-scope", retryable: false }],
    ["the thread moves checkout", "saved", { code: "invalid-scope", retryable: false }],
    ["the project moves", "saved", { code: "invalid-scope", retryable: false }],
    ["the project is archived", "saved", { code: "invalid-scope", retryable: false }],
    [`${pluginOff} and the session is replaced`, "saved", { code: "unavailable" }],
    [`${pluginOff} and the permission is revoked`, "unknown", { code: "forbidden" }],
    [`${pluginOff} and the project moves`, "unknown", { code: "invalid-scope" }],
  ] as const)("while a command tool runs, %s (%s)", ([change, outcome, refusal]) =>
    Effect.gen(function* () {
      const { runtime, save, state } = yield* setup();
      const commits = yield* DomainCommit.DomainCommit;
      const sink = yield* EventSink.EventSinkV2;
      const principal = { ...operator, scopes: [...operator.scopes] };
      const updateProject = (patch: { archivedAt: string } | { workspaceRoot: string }) => {
        const commandId = CommandId.make("change:project");
        const at = DateTime.formatIso(now);
        return sink.commitProjectCommand({
          commandId,
          projectId,
          commandType: "project.meta.update",
          acceptedAt: now,
          event: {
            eventId: EventId.make("change:project"),
            aggregateKind: "project",
            aggregateId: projectId,
            commandId,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            occurredAt: at,
            type: "project.meta-updated",
            payload: { projectId, updatedAt: at, ...patch },
          },
        });
      };
      const updateThread = (patch: { archivedAt: DateTime.Utc } | { worktreePath: string }) =>
        sink.write({
          events: [
            {
              id: EventId.make("change:thread"),
              type: "thread.metadata-updated",
              threadId,
              occurredAt: now,
              payload: { ...makeThread(threadId, now, { projectId }), ...patch },
            },
          ],
        });
      const apply = Effect.gen(function* () {
        if (change.includes(pluginOff)) state.current = false;
        if (change.includes("session is replaced")) principal.sessionId = "replaced";
        if (change.includes("permission is revoked")) principal.scopes.length = 0;
        if (change.includes("thread is archived")) yield* updateThread({ archivedAt: now });
        if (change.includes("moves checkout")) yield* updateThread({ worktreePath: "/moved" });
        if (change.includes("project moves")) yield* updateProject({ workspaceRoot: "/moved" });
        if (change.includes("project is archived"))
          yield* updateProject({ archivedAt: DateTime.formatIso(now) });
      }).pipe(Effect.orDie);
      const request = save("queue");
      const answer = yield* Effect.result(
        runtime.invokeCommandTool(request, principal).pipe(
          Effect.provideService(DomainCommit.DomainCommit, {
            ...commits,
            execute: (input, caller, options) =>
              commits.execute(input, caller, options).pipe(
                Effect.tap(() => apply),
                Effect.filterOrFail(
                  () => outcome === "saved",
                  () =>
                    new PluginCommandError({
                      requestId: input.requestId,
                      commandId: input.commandId,
                      code: "cancelled",
                      retryable: true,
                    }),
                ),
              ),
          }),
        ),
      );
      if (refusal === undefined)
        expect(answer).toMatchObject({
          _tag: "Success",
          success: { commandId: request.commandId, revision: 1, value: 1, replayed: false },
        });
      else
        expect(answer).toMatchObject({
          _tag: "Failure",
          failure: { commandId: request.commandId, ...refusal },
        });
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "feature-command-tools-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "feature-command-tools-test", version: "1" },
  },
  getClient: Effect.die("Unexpected client request"),
});
const agent: McpInvocationContext.McpInvocationScope = {
  environmentId,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "client:agent",
  thread: undefined,
  client: { sessionId: "client:agent", label: "Agent", access: "full-access" },
};
const callerWith = (
  access: "read-only" | "approval-required" | "full-access",
  sessionId = "client:agent",
): McpInvocationContext.McpInvocationScope => ({
  ...agent,
  client: { ...agent.client!, access, sessionId },
});

// Serves the fixture's command tools through the real MCP access wrappers. The access check reads
// the same projection EventSink reads under its commit lock.
const serveCommandTools = Effect.fn("test.serveCommandTools")(function* () {
  const { runtime, state } = yield* setup();
  const commits = yield* DomainCommit.DomainCommit;
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const empty = yield* FeatureRuntime.pipe(Effect.provide(layerEmpty));
  const hooks = {
    afterAccessCheck: Effect.void as Effect.Effect<void>,
    /** Runs once the command has its outcome, before the tool answers. */
    afterCommand: Effect.void as Effect.Effect<void>,
    providerInstanceId: ProviderInstanceId.make("codex"),
  };
  const context = yield* Layer.build(
    McpHttpServer.layerFeatureToolkit.pipe(
      Layer.provide(Layer.succeed(FeatureRuntime, { ...empty, ...runtime })),
      Layer.provide(
        Layer.succeed(DomainCommit.DomainCommit, {
          ...commits,
          execute: (input, principal, options) =>
            commits
              .execute(input, principal, options)
              .pipe(Effect.ensuring(Effect.suspend(() => hooks.afterCommand))),
        }),
      ),
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(SecureRandom.layerWebCrypto),
      Layer.updateService(ThreadManagement.ThreadManagementService, (threads) => ({
        ...threads,
        getThreadShell: (id: ThreadId) =>
          projection.findThread(id).pipe(
            Effect.orDie,
            Effect.map((thread) => ({
              ...liveThreadShell(id, {
                runtimeMode: thread!.runtimeMode,
                interactionMode: thread!.interactionMode,
              }),
              projectId: thread!.projectId,
              providerInstanceId: hooks.providerInstanceId,
            })),
            Effect.tap(() => {
              const hook = hooks.afterAccessCheck;
              hooks.afterAccessCheck = Effect.void;
              return hook;
            }),
          ),
      })),
      Layer.provide(liveThreadsLayer),
    ),
  );
  const server = Context.get(context, McpServer.McpServer);
  const nameOf = (localId: "save" | "queue" | "note" | "forget" | "everywhere") =>
    runtime.tools.find((tool) => tool.declaration.localId === localId)!.name;
  const textOf = (result: McpSchema.CallToolResult) =>
    result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  const callTool = (
    localId: "save" | "queue" | "note" | "forget" | "everywhere",
    args: Record<string, unknown>,
    scope: McpInvocationContext.McpInvocationScope,
  ) =>
    server.callTool({ name: nameOf(localId), arguments: args }).pipe(
      Effect.map((result): Record<string, unknown> => JSON.parse(textOf(result))),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
      Effect.catch((error) => Effect.succeed({ protocolError: error.message })),
    );
  /** Calls a command tool and returns its JSON result or failure, or the protocol error. */
  const call = (
    localId: "save" | "queue",
    args: {
      readonly commandId?: string;
      readonly input?: { readonly queue: boolean };
      readonly threadId?: ThreadId;
    } = {},
    scope = agent,
  ) =>
    callTool(
      localId,
      {
        threadId: args.threadId ?? threadId,
        commandId: args.commandId ?? "remember",
        input: args.input ?? { queue: localId === "queue" },
      },
      scope,
    );
  const note = (project: string | undefined, scope = agent) =>
    callTool(
      "note",
      {
        ...(project !== undefined && { projectId: project }),
        commandId: "note",
        input: { note: "Shared" },
      },
      scope,
    );
  const visible = (scope: McpInvocationContext.McpInvocationScope) =>
    Effect.sync(() =>
      server.tools
        .filter(({ annotations }) => {
          const enabled = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
          return enabled === undefined || enabled(mcpClient.initializePayload);
        })
        .map(({ tool }) => tool.name),
    ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));
  const count = (table: "orchestration_v2_effect_outbox" | "plugin_domain_commands") =>
    sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM ${sql(table)}`.pipe(
      Effect.map((rows) => rows[0]!.n),
    );
  const revisionOf = (target: ThreadId) =>
    commits
      .snapshot({
        pluginId: release.pluginId,
        domainId: "ledger",
        scope: { environmentId, projectId, threadId: target },
      })
      .pipe(Effect.map((snapshot) => snapshot.revision));
  const revision = revisionOf(threadId);
  const setRuntimeMode = (mode: RuntimeMode) =>
    sql`UPDATE orchestration_v2_projection_threads
      SET runtime_mode = ${mode}, payload_json = json_set(payload_json, '$.runtimeMode', ${mode})
      WHERE thread_id = ${threadId}`.pipe(Effect.orDie, Effect.asVoid);
  /** The ID a caller's command is stored under, which receipts saved by earlier versions share. */
  const derivedId = (
    caller: readonly ["mcp" | "mcp-thread", string],
    localId: "save" | "queue",
    commandId: string,
  ) =>
    CommandId.make(
      stableId(...caller, nameOf(localId), localId === "save" ? "data" : "host", commandId),
    );
  /** Sends a command as `plugins.command` does for a signed-in UI session. */
  const callFromUi = (commandId: string) =>
    commits
      .execute(
        {
          pluginId: release.pluginId,
          releaseId: release.releaseId,
          generation,
          domainId: "ledger",
          commandName: "save",
          commandVersion: "1",
          requestId: "ui-request",
          commandId: CommandId.make(commandId),
          scope: { environmentId, projectId, threadId },
          input: { queue: false },
        },
        { sessionId: "ui-session", scopes: [AuthOrchestrationOperateScope] },
      )
      .pipe(Effect.match({ onFailure: ({ code }) => ({ code }), onSuccess: (result) => result }));
  const setInteractionMode = (mode: "default" | "plan") =>
    sql`UPDATE orchestration_v2_projection_threads
      SET interaction_mode = ${mode}, payload_json = json_set(payload_json, '$.interactionMode', ${mode})
      WHERE thread_id = ${threadId}`.pipe(Effect.orDie, Effect.asVoid);
  return {
    call,
    callTool,
    setInteractionMode,
    note,
    callFromUi,
    derivedId,
    visible,
    nameOf,
    count,
    revision,
    revisionOf,
    setRuntimeMode,
    hooks,
    state,
  };
});

describe("feature command tools over MCP", () => {
  it.effect("refuses read-only and capability-less callers before the decision", () =>
    Effect.gen(function* () {
      const { call, revision } = yield* serveCommandTools();
      expect(yield* call("save", {}, callerWith("read-only"))).toMatchObject({
        code: "capability_denied",
      });
      expect(yield* call("save", {}, { ...agent, capabilities: new Set() })).toMatchObject({
        code: "capability_denied",
      });
      expect(decisions).toEqual([]);
      expect(yield* revision).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("neither shows nor runs a command tool for a linked caller", () =>
    Effect.gen(function* () {
      const { call, visible, nameOf, revision } = yield* serveCommandTools();
      const linked = { ...agent, client: { ...agent.client!, linked: true } };
      expect(yield* visible(agent)).toEqual(expect.arrayContaining([nameOf("save")]));
      expect(yield* visible(linked)).not.toContain(nameOf("save"));
      expect(yield* visible(linked)).not.toContain(nameOf("queue"));
      expect(yield* call("save", {}, linked)).toHaveProperty("protocolError");
      expect(yield* call("queue", {}, linked)).toHaveProperty("protocolError");
      expect(decisions).toEqual([]);
      expect(yield* revision).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("requires the broadest access for a host-effect command before its decision", () =>
    Effect.gen(function* () {
      const { call, count, setRuntimeMode } = yield* serveCommandTools();
      // The thread is within this caller's modes, so only the host-effect rule can refuse it.
      yield* setRuntimeMode("approval-required");
      const limited = callerWith("approval-required");
      expect(yield* call("queue", {}, limited)).toMatchObject({ code: "capability_denied" });
      expect(decisions).toEqual([]);
      expect(yield* count("orchestration_v2_effect_outbox")).toBe(0);
      expect(yield* call("save", {}, limited)).toMatchObject({ revision: 1, replayed: false });
      expect(decisions).toEqual(["client:agent"]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("passes the caller's MCP session to the domain decision", () =>
    Effect.gen(function* () {
      const { call } = yield* serveCommandTools();
      yield* call("save", { commandId: "one" });
      yield* call("save", { commandId: "two" }, callerWith("full-access", "client:other"));
      expect(decisions).toEqual(["client:agent", "client:other"]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("replays a retried commandId from the same caller without deciding again", () =>
    Effect.gen(function* () {
      const { call, revision } = yield* serveCommandTools();
      expect(yield* call("save")).toMatchObject({
        commandId: "remember",
        revision: 1,
        replayed: false,
      });
      expect(yield* call("save")).toMatchObject({
        commandId: "remember",
        revision: 1,
        replayed: true,
      });
      expect(decisions).toHaveLength(1);
      expect(yield* revision).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("keeps one outbox row when a host-effect command is retried", () =>
    Effect.gen(function* () {
      const { call, count } = yield* serveCommandTools();
      expect(yield* call("queue")).toMatchObject({ revision: 1, replayed: false });
      expect(yield* count("orchestration_v2_effect_outbox")).toBe(1);
      expect(yield* call("queue")).toMatchObject({ revision: 1, replayed: true });
      expect(yield* count("orchestration_v2_effect_outbox")).toBe(1);
      expect(decisions).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("refuses the same commandId with different input as a conflict", () =>
    Effect.gen(function* () {
      const { call, revision } = yield* serveCommandTools();
      yield* call("save");
      expect(yield* call("save", { input: { queue: true } })).toMatchObject({
        commandId: "remember",
        code: "command-conflict",
      });
      expect(decisions).toHaveLength(1);
      expect(yield* revision).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("gives another caller's identical commandId its own command", () =>
    Effect.gen(function* () {
      const { call } = yield* serveCommandTools();
      yield* call("save");
      expect(yield* call("save", {}, callerWith("full-access", "client:other"))).toMatchObject({
        commandId: "remember",
        revision: 2,
        replayed: false,
      });
      expect(decisions).toEqual(["client:agent", "client:other"]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect(
    "refuses under the commit lock when the thread's mode rises after the access check",
    () =>
      Effect.gen(function* () {
        const { call, count, revision, setRuntimeMode, hooks } = yield* serveCommandTools();
        yield* setRuntimeMode("approval-required");
        hooks.afterAccessCheck = setRuntimeMode("full-access");
        expect(yield* call("save", {}, callerWith("approval-required"))).toMatchObject({
          code: "runtime_mode_escalation_denied",
        });
        // The access check passed and the decision ran; the commit refused it.
        expect(decisions).toEqual(["client:agent"]);
        expect(yield* count("plugin_domain_commands")).toBe(0);
        expect(yield* revision).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("refuses a call to a disabled release before any decision", () =>
    Effect.gen(function* () {
      const { call, visible, nameOf, count, state } = yield* serveCommandTools();
      state.current = false;
      expect(yield* visible(agent)).not.toContain(nameOf("save"));
      expect(yield* call("save")).toHaveProperty("protocolError");
      expect(decisions).toEqual([]);
      expect(yield* count("plugin_domain_commands")).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});

const makeRegistry = McpSessionRegistry.__testing.make().pipe(
  Effect.provideService(
    HttpServer.HttpServer,
    HttpServer.HttpServer.of({
      address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
      serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
    }),
  ),
  Effect.provideService(
    ServerEnvironment.ServerEnvironment,
    ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(environmentId),
      getDescriptor: Effect.die("unused"),
    }),
  ),
  Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/**
 * Issues a thread's credential as a provider start does and returns the scope `/mcp` resolves
 * for it, with the same session currency check as `McpHttpServer`.
 */
const threadAgent = (
  registry: Effect.Success<typeof makeRegistry>,
  caller = threadId,
  providerInstanceId = ProviderInstanceId.make("codex"),
  subagent = false,
) =>
  Effect.gen(function* () {
    const { config } = yield* registry.issue({ threadId: caller, providerInstanceId, subagent });
    const token = config.authorizationHeader.replace(/^Bearer /, "");
    const scope = (yield* registry.resolve(token))!;
    const isSessionCurrent = registry
      .resolve(token)
      .pipe(
        Effect.map(
          (current) =>
            current?.thread.providerSessionId === scope.thread.providerSessionId &&
            current.thread.threadId === scope.thread.threadId,
        ),
      );
    return { ...scope, isSessionCurrent } satisfies McpInvocationContext.McpInvocationScope;
  });

it.effect("reads the environment for any local agent and no linked one", () =>
  Effect.gen(function* () {
    const { callTool, visible, nameOf } = yield* serveCommandTools();
    const linked = { ...agent, client: { ...agent.client!, linked: true } };
    const value = { type: "environment", environmentId };
    for (const caller of [callerWith("read-only"), yield* threadAgent(yield* makeRegistry)])
      expect(yield* callTool("everywhere", { input: {} }, caller)).toMatchObject({ value });
    expect(yield* visible(linked)).not.toContain(nameOf("everywhere"));
    expect(yield* callTool("everywhere", { input: {} }, linked)).toHaveProperty("protocolError");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("holds a project command to its caller's project, access and plugin", () =>
  Effect.gen(function* () {
    const { note, visible, nameOf, state } = yield* serveCommandTools();
    const inThread = yield* threadAgent(yield* makeRegistry);
    const linked = { ...agent, client: { ...agent.client!, linked: true } };
    expect(yield* note(projectId, callerWith("read-only"))).toMatchObject({
      code: "capability_denied",
    });
    expect(yield* note(undefined)).toMatchObject({ code: "invalid_request" });
    expect(yield* note("project:missing")).toMatchObject({ code: "invalid-scope" });
    expect(yield* note("project:other", inThread)).toMatchObject({ code: "capability_denied" });
    expect(yield* visible(linked)).not.toContain(nameOf("note"));
    expect(yield* note(projectId, linked)).toHaveProperty("protocolError");
    state.current = false;
    expect(yield* note(projectId)).toHaveProperty("protocolError");
    expect(decisions).toEqual([]);

    state.current = true;
    const saved = { value: projectId, revision: 0, replayed: false };
    expect(yield* note(projectId)).toMatchObject(saved);
    expect(yield* note(projectId)).toMatchObject({ ...saved, replayed: true });
    expect(yield* note(undefined, inThread)).toMatchObject(saved);
    expect(decisions).toEqual(["client:agent", `thread:${threadId}`]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

describe("a command that changes only its plugin's data", () => {
  it.effect.each([
    ["approval-required", "default"],
    ["approval-required", "plan"],
    ["auto-accept-edits", "default"],
    ["full-access", "default"],
  ] as const)("runs for the agent of a %s/%s thread", ([runtimeMode, interactionMode]) =>
    Effect.gen(function* () {
      const { call, callTool, setRuntimeMode, setInteractionMode } = yield* serveCommandTools();
      const inThread = yield* threadAgent(yield* makeRegistry);
      yield* setRuntimeMode(runtimeMode);
      yield* setInteractionMode(interactionMode);
      const forget = { commandId: "forget", input: { notify: false } };
      expect(yield* callTool("forget", forget, inThread)).toMatchObject({
        value: 1,
        replayed: false,
      });
      // The erasure is always this plugin's and this project's: a plan names only the source.
      expect(erased).toEqual([[projectId, release.pluginId, "fact/1"]]);
      // Host effects keep needing the broadest access.
      const queued = yield* call("queue", {}, inThread);
      if (runtimeMode === "full-access") expect(queued).toMatchObject({ replayed: false });
      else expect(queued).toMatchObject({ code: "capability_denied" });
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect(
    "is refused other effects, another project, read-only access and a stopped plugin",
    () =>
      Effect.gen(function* () {
        const { callTool, state } = yield* serveCommandTools();
        const inThread = yield* threadAgent(yield* makeRegistry);
        const sink = yield* EventSink.EventSinkV2;
        const elsewhere = makeThread(ThreadId.make("thread:elsewhere"), now, {
          projectId: ProjectId.make("project:elsewhere"),
        });
        yield* sink.write({ events: [threadCreatedEvent("created:elsewhere", elsewhere)] });
        const forget = { commandId: "forget", input: { notify: false } };
        expect(
          yield* callTool("forget", { commandId: "notify", input: { notify: true } }, inThread),
        ).toMatchObject({ code: "forbidden" });
        expect(
          yield* callTool("forget", { ...forget, threadId: elsewhere.id }, inThread),
        ).toMatchObject({ code: "invalid-scope" });
        expect(
          yield* callTool("forget", { ...forget, threadId }, callerWith("read-only")),
        ).toMatchObject({ code: "capability_denied" });
        state.current = false;
        expect(yield* callTool("forget", forget, inThread)).toHaveProperty("protocolError");
        expect(erased).toEqual([]);
        // Only the first call reached the plugin.
        expect(decisions).toEqual(["forget"]);
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});

describe("feature command answers after the caller's session ends", () => {
  it.effect.each([
    ["client", "stays signed in", "on"],
    ["client", "stays signed in", "off"],
    ["client", "is signed out", "on"],
    ["client", "is signed out", "off"],
    ["thread", "keeps its credential", "on"],
    ["thread", "keeps its credential", "off"],
    ["thread", "has its credential revoked", "on"],
    ["thread", "has its credential revoked", "off"],
  ] as const)("a %s that %s during a command, with the plugin %s", ([kind, change, plugin]) =>
    Effect.gen(function* () {
      const { call, revision, hooks, state } = yield* serveCommandTools();
      const registry = yield* makeRegistry;
      let signedIn = true;
      const caller =
        kind === "thread"
          ? yield* threadAgent(registry)
          : { ...agent, isSessionCurrent: Effect.sync(() => signedIn) };
      const ends = change === "is signed out" || change === "has its credential revoked";
      hooks.afterCommand = Effect.gen(function* () {
        if (plugin === "off") state.current = false;
        if (change === "is signed out") signedIn = false;
        if (change === "has its credential revoked") yield* registry.revokeThread(threadId);
      });
      const answers = [
        yield* call("save", {}, caller),
        // A plugin error, here a changed input, is an answer too.
        ...(plugin === "on" && !ends
          ? [yield* call("save", { input: { queue: true } }, caller)]
          : []),
      ];
      expect(decisions).toHaveLength(1);
      if (ends) {
        expect(answers[0]).toMatchObject({ code: "capability_denied" });
        expect(answers[0]).not.toHaveProperty("revision");
        expect(answers[0]).not.toHaveProperty("value");
      } else {
        expect(answers[0]).toMatchObject({ commandId: "remember", revision: 1, replayed: false });
        if (answers.length > 1) expect(answers[1]).toMatchObject({ code: "command-conflict" });
      }
      // The command is saved either way. The same thread gets the answer from its next session.
      hooks.afterCommand = Effect.void;
      state.current = true;
      expect(yield* revision).toBe(1);
      signedIn = true;
      const next = kind === "thread" ? yield* threadAgent(registry) : caller;
      expect(yield* call("save", {}, next)).toMatchObject({ revision: 1, replayed: true });
      expect(decisions).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect.each([
    ["client", "on"],
    ["client", "off"],
    ["thread", "on"],
    ["thread", "off"],
  ] as const)(
    "a %s whose session ends during a command is not told its error, with the plugin %s",
    ([kind, plugin]) =>
      Effect.gen(function* () {
        const { call, hooks, state } = yield* serveCommandTools();
        const registry = yield* makeRegistry;
        let signedIn = true;
        const caller =
          kind === "thread"
            ? yield* threadAgent(registry)
            : { ...agent, isSessionCurrent: Effect.sync(() => signedIn) };
        // The same command ID with another input is a conflict.
        const conflicting = { input: { queue: true } };
        yield* call("save", {}, caller);
        hooks.afterCommand = Effect.gen(function* () {
          if (plugin === "off") state.current = false;
          if (kind === "thread") yield* registry.revokeThread(threadId);
          else signedIn = false;
        });
        const answer = yield* call("save", conflicting, caller);
        expect(answer).toMatchObject({ code: "capability_denied" });
        expect(JSON.stringify(answer)).not.toContain("command-conflict");
        // A current session is told, so there was an error to hide.
        hooks.afterCommand = Effect.void;
        state.current = true;
        signedIn = true;
        const next = kind === "thread" ? yield* threadAgent(registry) : caller;
        expect(yield* call("save", conflicting, next)).toMatchObject({ code: "command-conflict" });
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});

describe("feature command retries from a T3 thread", () => {
  it.effect("replays a thread agent's retry after its credential is reissued", () =>
    Effect.gen(function* () {
      const { call, count, revision, hooks } = yield* serveCommandTools();
      const registry = yield* makeRegistry;
      const first = yield* threadAgent(registry);
      expect(yield* call("queue", { commandId: "deploy" }, first)).toMatchObject({
        revision: 1,
        replayed: false,
      });
      expect(yield* call("save", { commandId: "note" }, first)).toMatchObject({
        revision: 2,
        replayed: false,
      });
      // A provider restart revokes the thread's credential and issues a new session.
      yield* registry.revokeThread(threadId);
      const restarted = yield* threadAgent(registry);
      expect(restarted.thread.providerSessionId).not.toBe(first.thread.providerSessionId);
      expect(yield* call("queue", { commandId: "deploy" }, first)).toMatchObject({
        code: "capability_denied",
      });
      expect(yield* call("queue", { commandId: "deploy" }, restarted)).toMatchObject({
        revision: 1,
        replayed: true,
      });
      expect(yield* call("save", { commandId: "note" }, restarted)).toMatchObject({
        revision: 2,
        replayed: true,
      });
      expect(
        yield* call("save", { commandId: "note", input: { queue: true } }, restarted),
      ).toMatchObject({ code: "command-conflict" });
      // Switching the thread's provider issues another session for the same thread.
      yield* registry.revokeThread(threadId);
      hooks.providerInstanceId = ProviderInstanceId.make("claude");
      const switched = yield* threadAgent(registry, threadId, hooks.providerInstanceId);
      expect(yield* call("queue", { commandId: "deploy" }, switched)).toMatchObject({
        revision: 1,
        replayed: true,
      });
      expect(decisions).toEqual([`thread:${threadId}`, `thread:${threadId}`]);
      expect(yield* count("orchestration_v2_effect_outbox")).toBe(1);
      expect(yield* revision).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("does not queue a second job for a pre-upgrade session receipt", () =>
    Effect.gen(function* () {
      const { call, count, revision } = yield* serveCommandTools();
      const registry = yield* makeRegistry;
      const old = yield* threadAgent(registry);
      // The old dispatcher used the same key for a thread and a client with this session ID.
      const legacy = callerWith("full-access", old.thread.providerSessionId);
      const command = { commandId: "deploy" };
      const client = callerWith("full-access", "client:standalone");
      expect(yield* call("queue", command, legacy)).toMatchObject({ revision: 1 });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE plugin_domain_commands SET receipt_json = json_remove(receipt_json, '$.callerVersion')`;
      expect(yield* call("save", { commandId: "shared" }, client)).toMatchObject({ revision: 2 });
      yield* registry.revokeThread(threadId);
      const restarted = yield* threadAgent(registry);
      expect(yield* call("queue", command, restarted)).toMatchObject({ code: "command-conflict" });
      expect(yield* count("orchestration_v2_effect_outbox")).toBe(1);
      expect(yield* revision).toBe(2);
      expect(yield* call("save", { commandId: "shared" }, restarted)).toMatchObject({
        revision: 3,
      });
      expect(yield* call("queue", { commandId: "new" }, restarted)).toMatchObject({ revision: 4 });
      expect(yield* call("queue", { commandId: "new" }, restarted)).toMatchObject({
        replayed: true,
      });
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("checks access again before replaying a thread agent's retry", () =>
    Effect.gen(function* () {
      const { call, setRuntimeMode } = yield* serveCommandTools();
      const registry = yield* makeRegistry;
      const agent = yield* threadAgent(registry);
      yield* call("queue", { commandId: "deploy" }, agent);
      yield* setRuntimeMode("approval-required");
      expect(yield* call("queue", { commandId: "deploy" }, agent)).toMatchObject({
        code: "capability_denied",
      });
      yield* setRuntimeMode("full-access");
      yield* registry.revokeThread(threadId);
      expect(yield* call("queue", { commandId: "deploy" }, agent)).toMatchObject({
        code: "capability_denied",
      });
      expect(decisions).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("gives overlapping provider sessions on one thread one command", () =>
    Effect.gen(function* () {
      const { call, count, revision } = yield* serveCommandTools();
      const registry = yield* makeRegistry;
      // A replacement session is issued before the old one is revoked.
      const outgoing = yield* threadAgent(registry);
      const incoming = yield* threadAgent(registry);
      const results = yield* Effect.forEach(
        [outgoing, incoming],
        (scope) => call("queue", { commandId: "deploy" }, scope),
        { concurrency: "unbounded" },
      );
      expect(results).toHaveLength(2);
      expect(results).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ revision: 1, replayed: false }),
          expect.objectContaining({ revision: 1, replayed: true }),
        ]),
      );
      expect(yield* count("plugin_domain_commands")).toBe(1);
      expect(yield* count("orchestration_v2_effect_outbox")).toBe(1);
      expect(yield* revision).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("keeps a thread agent's commands apart from every other caller", () =>
    Effect.gen(function* () {
      const { call, revision, revisionOf } = yield* serveCommandTools();
      const registry = yield* makeRegistry;
      const owner = yield* threadAgent(registry);
      const subagent = yield* threadAgent(registry, child.id, undefined, true);
      const other = yield* threadAgent(registry, unrelated.id);
      // Clients whose session ID reads like the owner's thread ID or identity are other callers.
      const lookalike = callerWith("full-access", `thread:${threadId}`);
      const rawLookalike = callerWith("full-access", threadId);
      const linked = { ...lookalike, client: { ...lookalike.client!, linked: true } };
      expect(yield* call("save", { commandId: "note" }, owner)).toMatchObject({ revision: 1 });
      for (const [scope, next] of [
        [subagent, 2],
        [other, 3],
        [lookalike, 4],
        [rawLookalike, 5],
      ] as const)
        expect(yield* call("save", { commandId: "note" }, scope)).toMatchObject({
          revision: next,
          replayed: false,
        });
      expect(yield* call("save", { commandId: "note" }, linked)).toHaveProperty("protocolError");
      expect(yield* call("save", { commandId: "note" }, owner)).toMatchObject({
        revision: 1,
        replayed: true,
      });
      // The owner's command on another thread belongs to the owner, not to that thread's agent.
      const elsewhere = { commandId: "elsewhere", threadId: unrelated.id };
      expect(yield* call("save", elsewhere, owner)).toMatchObject({ revision: 1, replayed: false });
      expect(yield* call("save", elsewhere, other)).toMatchObject({ revision: 2, replayed: false });
      expect(yield* call("save", elsewhere, owner)).toMatchObject({ revision: 1, replayed: true });
      expect(decisions).toEqual([
        `thread:${threadId}`,
        `thread:${child.id}`,
        `thread:${unrelated.id}`,
        `thread:${threadId}`,
        threadId,
        `thread:${threadId}`,
        `thread:${unrelated.id}`,
      ]);
      expect(yield* revision).toBe(5);
      expect(yield* revisionOf(unrelated.id)).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("refuses a UI command that takes an ID derived for an agent or MCP client", () =>
    Effect.gen(function* () {
      const { call, callFromUi, derivedId, count } = yield* serveCommandTools();
      const owner = yield* threadAgent(yield* makeRegistry);
      const threadCommand = derivedId(["mcp-thread", threadId], "save", "guess");
      for (const taken of [
        threadCommand,
        ` ${threadCommand} `,
        derivedId(["mcp", "client:agent"], "save", "guess"),
      ])
        expect(yield* callFromUi(taken)).toEqual({ code: "command-conflict" });
      expect(yield* count("plugin_domain_commands")).toBe(0);
      expect(yield* call("save", { commandId: "guess" }, owner)).toMatchObject({
        revision: 1,
        replayed: false,
      });
      expect(yield* call("save", { commandId: "guess" }, agent)).toMatchObject({
        revision: 2,
        replayed: false,
      });
      // The refusal is the same once the agent has used the ID.
      expect(yield* callFromUi(threadCommand)).toEqual({ code: "command-conflict" });
      const ordinary = "0b9c2f1e-5d0a-4f7e-9a51-3f1d2c4b6a78";
      expect(yield* callFromUi(ordinary)).toMatchObject({ revision: 3, replayed: false });
      expect(yield* callFromUi(ordinary)).toMatchObject({ revision: 3, replayed: true });
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("stores each command under its caller, tool and effect class", () =>
    Effect.gen(function* () {
      const { call, derivedId } = yield* serveCommandTools();
      const sql = yield* SqlClient.SqlClient;
      const owner = yield* threadAgent(yield* makeRegistry);
      const client = agent.client!;
      for (const localId of ["save", "queue"] as const) {
        yield* call(localId, { commandId: "note" }, owner);
        // A credential that names both a client and a thread acts as the client.
        yield* call(localId, { commandId: "note" }, { ...owner, client });
      }
      const rows = yield* sql<{ readonly id: string }>`
        SELECT command_id AS id FROM plugin_domain_commands ORDER BY rowid`;
      // Changing any part would rerun retries of commands that are already saved.
      expect(rows.map((row) => row.id)).toEqual(
        (["save", "queue"] as const).flatMap((localId) => [
          derivedId(["mcp-thread", threadId], localId, "note"),
          derivedId(["mcp", client.sessionId], localId, "note"),
        ]),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
