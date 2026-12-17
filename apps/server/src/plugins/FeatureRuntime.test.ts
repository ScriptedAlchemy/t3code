import * as FeatureProviderDispatches from "../textGeneration/FeatureProviderDispatches.ts";
import { FeatureProviders } from "../textGeneration/FeatureProviders.ts";
import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  AuthOrchestrationReadScope,
  EnvironmentId,
  EventId,
  PLUGIN_OPERATION_MAX_BYTES,
  PluginOperationJson,
  PluginPreviewError,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
  type OrchestrationV2AppThread,
  type PluginOperationInput,
  type PluginSubscriptionInput,
} from "@t3tools/contracts";
import { defineFeatureOperation, type FeaturePluginIdentity } from "@t3tools/plugin-api/feature";
import { FeatureEvidence } from "@t3tools/plugin-api/feature-evidence";
import {
  defineFeatureDomainCommand,
  defineFeatureTask,
  FeatureDomainSnapshot,
  type FeatureDomainImplementation,
} from "@t3tools/plugin-api/feature-domain";
import {
  FEATURE_PLUGIN_API_VERSION,
  type FeaturePluginRelease,
} from "@t3tools/plugin-api/feature-release";
import {
  FeatureInvocation,
  implementFeatureOperation,
  type FeatureOperationHandler,
} from "@t3tools/plugin-api/feature-server";
import {
  FeatureState,
  type FeatureStateDeclaration,
  type FeatureStateImplementation,
} from "@t3tools/plugin-api/feature-state";
import {
  FeatureProjectStorage,
  type FeatureProjectCollectionImplementation,
} from "@t3tools/plugin-api/feature-project-storage";
import { FeatureServiceInvocation } from "@t3tools/plugin-api/feature-services";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as RpcTest from "effect/rpc/RpcTest";
import { McpSchema, McpServer } from "effect/ai";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import effectPackageJson from "effect/package.json" with { type: "json" };

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import migrateFeatureState from "../persistence/FederationMigrations/134_FeaturePluginState.ts";
import migrateFeatureDomains from "../persistence/FederationMigrations/135_FeatureDomainTransactions.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as FeatureStateStore from "./FeatureStateStore.ts";
import * as FeatureProjectStorageStore from "./FeatureProjectStorageStore.ts";
import * as FeatureSubscriptions from "./FeatureSubscriptions.ts";
import * as DomainRegistry from "./DomainRegistry.ts";
import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import * as DomainStore from "./DomainStore.ts";
import * as FinalizationContributions from "./FinalizationContributions.ts";
import * as TaskRegistry from "./TaskRegistry.ts";
import {
  FEATURE_PLUGIN_STARTUP_TIMEOUT_MS,
  FeatureRuntime,
  layerFromSelectionWithDomains,
  type FeatureRemoteLoader,
} from "./FeatureRuntime.ts";

const environmentId = EnvironmentId.make("environment:features");
const projectId = ProjectId.make("project:features");
const otherProjectId = ProjectId.make("project:other");
const threadId = ThreadId.make("thread:features");
const now = DateTime.makeUnsafe("2026-11-01T00:00:00.000Z");
const principal = { sessionId: "session:reader", scopes: [AuthOrchestrationReadScope] };
const decodeCountState = Schema.decodeUnknownEffect(Schema.Struct({ count: Schema.Int }));
const encodeDomainSnapshot = Schema.encodeSync(Schema.fromJsonString(FeatureDomainSnapshot));

const definition = defineFeatureOperation({
  localId: "read-context",
  version: "1",
  scope: "thread",
  access: "read",
  input: Schema.Struct({ echo: Schema.String }),
  output: Schema.Struct({
    title: Schema.String,
    project: Schema.String,
    echo: Schema.String,
    sessionId: Schema.String,
  }),
  error: Schema.Struct({ code: Schema.Literal("not-ready") }),
});
const readContext = implementFeatureOperation(definition, (input) =>
  Effect.gen(function* () {
    const invocation = yield* FeatureInvocation;
    const context = yield* invocation.readThreadContext;
    return {
      title: context.threadTitle,
      project: context.projectTitle,
      echo: input.echo,
      sessionId: invocation.principal.sessionId,
    };
  }),
);

const release: FeaturePluginRelease = {
  format: 1,
  pluginId: "example/context",
  releaseId: "context-v1",
  hostApiVersion: FEATURE_PLUGIN_API_VERSION,
  effectVersion: effectPackageJson.version,
  reactVersion: "19.2.4",
  operations: [{ localId: definition.localId, version: "1", scope: "thread", access: "read" }],
  contributions: [{ localId: "context", kind: "toolbar", order: 10 }],
  artifacts: {
    node: {
      entry: "https://plugins.example.test/context/v1/node/mf-manifest.json",
      expose: "./feature",
    },
    web: { entry: "/federation/context/v1/web/mf-manifest.json", expose: "./feature" },
  },
};

function contributedDomain(localId: string, generation = false): FeatureDomainImplementation {
  const task = {
    localId: "maintain",
    ...(generation && { resourceClass: "generation" as const }),
    version: 1,
    lane: "maintenance",
    recovery: "replay-safe",
    maxAttempts: 2,
    timeoutMs: 1_000,
    retryDelayMs: 0,
  } as const;
  return {
    declaration: {
      localId,
      stateVersion: 1,
      commands: [{ localId: "record", version: "1" }],
      events: [],
      tasks: [task],
    },
    state: Schema.Struct({ count: Schema.Int }),
    initialState: { count: 0 },
    commands: [
      defineFeatureDomainCommand({
        localId: "record",
        version: "1",
        input: Schema.Struct({}),
        output: Schema.Struct({}),
        error: Schema.Never,
        decide: () =>
          Result.succeed({ state: { count: 0 }, events: [], intents: [], jobs: [], result: {} }),
      }),
    ],
    events: [],
    tasks: [
      defineFeatureTask({
        ...task,
        payload: Schema.Struct({}),
        error: Schema.Never,
        run: () => Effect.die("Admission does not execute queued tasks"),
      }),
    ],
  };
}

const layerRecords = (missingProject: boolean, deletedThread: boolean) =>
  Layer.merge(ProjectStore.layer, ProjectionStore.layer).pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.tap((context) =>
      Effect.gen(function* () {
        const projects = Context.get(context, ProjectStore.ProjectStoreV2);
        const threads = Context.get(context, ProjectionStore.ProjectionStoreV2);
        const at = DateTime.formatIso(now);
        for (const id of missingProject ? [otherProjectId] : [projectId, otherProjectId]) {
          yield* projects.apply({
            aggregateKind: "project",
            aggregateId: id,
            occurredAt: at,
            sequence: id === projectId ? 1 : 2,
            eventId: EventId.make(`event:${id}`),
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            payload: {
              projectId: id,
              title: "Canonical project",
              workspaceRoot: `/workspace/${id}`,
              defaultModelSelection: null,
              scripts: [],
              createdAt: at,
              updatedAt: at,
            },
          });
        }
        yield* threads.apply(threadCreatedEvent("event:thread:created", thread));
        if (deletedThread) {
          yield* threads.apply({
            id: EventId.make("event:thread:deleted"),
            type: "thread.deleted",
            threadId,
            occurredAt: now,
            payload: { ...thread, deletedAt: now },
          });
        }
      }),
    ),
  );

const stateStorageLayer = () =>
  FeatureStateStore.layer.pipe(
    Layer.provideMerge(
      Layer.effectDiscard(migrateFeatureState.pipe(Effect.andThen(migrateFeatureDomains))).pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  );

function fixture(
  options: {
    readonly activate?: Effect.Effect<
      ReadonlyArray<FeatureOperationHandler>,
      never,
      Scope.Scope | FeatureState
    >;
    readonly stateStore?: FeatureStateStore.FeatureStateStore["Service"];
    readonly domainStore?: DomainStore.DomainStore["Service"];
    readonly finalizations?: FinalizationContributions.FinalizationContributions["Service"];
    readonly domainRegistry?: DomainRegistry.DomainRegistry["Service"];
    readonly taskRegistry?: TaskRegistry.TaskRegistry["Service"];
    readonly subscriptions?: FeatureSubscriptions.FeatureSubscriptions["Service"];
    readonly domains?: ReadonlyArray<FeatureDomainImplementation>;
    readonly selected?: unknown;
    readonly load?: FeatureRemoteLoader;
    readonly readThread?: (id: ThreadId) => OrchestrationV2AppThread | null;
    readonly deletedThread?: boolean;
    readonly missingProject?: boolean;
    readonly providerPlugins?: ReadonlyArray<FeaturePluginIdentity>;
  } = {},
) {
  const storage = stateStorageLayer();
  const domainStorage =
    options.domainStore === undefined
      ? DomainStore.layer.pipe(Layer.provide(storage))
      : Layer.succeed(DomainStore.DomainStore, options.domainStore);
  const module = {
    featurePlugin: {
      pluginId: release.pluginId,
      releaseId: release.releaseId,
      hostApiVersion: release.hostApiVersion,
      target: "node",
      activate: options.activate ?? Effect.succeed([readContext]),
      ...(options.domains === undefined ? {} : { domains: options.domains }),
    },
  };
  return layerFromSelectionWithDomains(
    options.selected ?? { format: 1, plugins: [{ enabled: true, release }] },
    options.load ?? (() => Promise.resolve(module)),
    options.providerPlugins,
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        options.domainRegistry === undefined
          ? DomainRegistry.layer
          : Layer.succeed(DomainRegistry.DomainRegistry, options.domainRegistry),
        options.taskRegistry === undefined
          ? TaskRegistry.layer
          : Layer.succeed(TaskRegistry.TaskRegistry, options.taskRegistry),
        options.stateStore === undefined
          ? storage
          : Layer.succeed(FeatureStateStore.FeatureStateStore, options.stateStore),
        domainStorage,
        options.subscriptions === undefined
          ? FeatureSubscriptions.layer.pipe(Layer.provide(domainStorage))
          : Layer.succeed(FeatureSubscriptions.FeatureSubscriptions, options.subscriptions),
        ...(options.finalizations === undefined
          ? []
          : [
              Layer.succeed(
                FinalizationContributions.FinalizationContributions,
                options.finalizations,
              ),
            ]),
        SecureRandom.layerWebCrypto,
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
        Layer.provideMerge(
          Layer.effect(
            ProjectionStore.ProjectionStoreV2,
            Effect.map(ProjectionStore.ProjectionStoreV2, (store) => ({
              ...store,
              findThread: (id) =>
                options.readThread === undefined
                  ? store.findThread(id)
                  : Effect.sync(() => options.readThread!(id)),
            })),
          ),
          layerRecords(options.missingProject ?? false, options.deletedThread ?? false),
        ),
      ),
    ),
  );
}

const build = (layer: ReturnType<typeof fixture>) =>
  Layer.build(layer).pipe(Effect.map((context) => Context.get(context, FeatureRuntime)));

function request(
  runtime: FeatureRuntime["Service"],
  patch: Partial<PluginOperationInput> = {},
): PluginOperationInput {
  const pluginId = patch.pluginId ?? release.pluginId;
  return {
    pluginId,
    releaseId: release.releaseId,
    generation:
      runtime.catalog.find((plugin) => plugin.pluginId === pluginId)?.generation ?? "unavailable",
    operationId: definition.localId,
    operationVersion: definition.version,
    requestId: "request:context",
    scope: { environmentId, projectId, threadId },
    input: { echo: "hello" },
    ...patch,
  };
}

const subscriptionDomain = contributedDomain("scores");
const subscriptionDeclaration = { localId: "progress", version: "1", domainId: "scores" };
const subscriptionRelease = {
  ...release,
  format: 5,
  domains: [subscriptionDomain.declaration],
  subscriptions: [subscriptionDeclaration],
} satisfies FeaturePluginRelease;
const subscriptionSelection = {
  format: 1,
  plugins: [{ enabled: true, release: subscriptionRelease }],
};
function subscriptionRequest(
  runtime: FeatureRuntime["Service"],
  patch: Partial<PluginSubscriptionInput> = {},
): PluginSubscriptionInput {
  return {
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    generation: runtime.catalog[0]?.generation ?? "unavailable",
    subscriptionId: subscriptionDeclaration.localId,
    subscriptionVersion: subscriptionDeclaration.version,
    requestId: "request:progress",
    scope: { environmentId, projectId, threadId },
    ...patch,
  };
}

describe("feature subscription authorization and lifetime", () => {
  it.effect("admits a reader and rejects incompatible subscriptions before opening a feed", () =>
    Effect.gen(function* () {
      const storage = yield* Layer.build(
        FeatureSubscriptions.layer.pipe(
          Layer.provideMerge(DomainStore.layer.pipe(Layer.provideMerge(stateStorageLayer()))),
        ),
      );
      const subscriptions = Context.get(storage, FeatureSubscriptions.FeatureSubscriptions);
      let opens = 0;
      const runtime = yield* build(
        fixture({
          selected: subscriptionSelection,
          domains: [subscriptionDomain],
          domainStore: Context.get(storage, DomainStore.DomainStore),
          subscriptions: {
            subscribe: (...args) => {
              opens++;
              return subscriptions.subscribe(...args);
            },
          },
        }),
      );
      expect(runtime.catalog[0]).toMatchObject({
        available: true,
        subscriptions: [subscriptionDeclaration],
      });
      const frames = yield* runtime
        .subscribe(subscriptionRequest(runtime), principal)
        .pipe(Stream.take(1), Stream.runCollect);
      expect(frames).toMatchObject([
        { type: "snapshot", snapshot: { revision: 0, state: { count: 0 } }, events: [] },
      ]);
      expect(opens).toBe(1);
      for (const patch of [
        { releaseId: "context-v2" },
        { generation: "obsolete" },
        { subscriptionVersion: "2" },
        { subscriptionId: "undeclared" },
      ]) {
        expect(
          yield* runtime
            .subscribe(subscriptionRequest(runtime, patch), principal)
            .pipe(Stream.runDrain, Effect.flip),
        ).toMatchObject({ code: "incompatible" });
      }
      expect(
        yield* runtime
          .subscribe(subscriptionRequest(runtime, { pluginId: "example/missing" }), principal)
          .pipe(Stream.runDrain, Effect.flip),
      ).toMatchObject({ code: "unavailable" });
      expect(
        yield* runtime
          .subscribe(subscriptionRequest(runtime), { ...principal, scopes: [] })
          .pipe(Stream.runDrain, Effect.flip),
      ).toMatchObject({ code: "forbidden" });
      expect(opens).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    "environment",
    "project",
    "thread",
    "missing-project",
    "deleted-thread",
  ] as const)("rejects a subscription with the %s scope before opening a feed", (kind) =>
    Effect.gen(function* () {
      let opens = 0;
      const runtime = yield* build(
        fixture({
          selected: subscriptionSelection,
          domains: [subscriptionDomain],
          subscriptions: {
            subscribe: () => {
              opens++;
              return Stream.empty;
            },
          },
          ...(kind === "missing-project" ? { missingProject: true } : {}),
          deletedThread: kind === "deleted-thread",
        }),
      );
      const scope = {
        environmentId:
          kind === "environment" ? EnvironmentId.make("environment:other") : environmentId,
        projectId: kind === "project" ? otherProjectId : projectId,
        threadId: kind === "thread" ? ThreadId.make("thread:missing") : threadId,
      };
      expect(
        yield* runtime
          .subscribe(subscriptionRequest(runtime, { scope }), principal)
          .pipe(Stream.runDrain, Effect.flip),
      ).toMatchObject({ code: "invalid-scope" });
      expect(opens).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["permission", "thread"] as const)(
    "rechecks the %s before delivering the next subscription batch",
    (kind) =>
      Effect.gen(function* () {
        const storage = yield* Layer.build(
          DomainStore.layer.pipe(Layer.provideMerge(stateStorageLayer())),
        );
        const store = Context.get(storage, DomainStore.DomainStore);
        const sql = Context.get(storage, SqlClient.SqlClient);
        yield* store.install(release.pluginId, subscriptionDomain.declaration);
        const currentPrincipal = { ...principal, scopes: [...principal.scopes] };
        const services = yield* Layer.build(
          fixture({
            selected: subscriptionSelection,
            domains: [subscriptionDomain],
            domainStore: store,
          }),
        );
        const runtime = Context.get(services, FeatureRuntime);
        const pull = yield* Stream.toPull(
          runtime.subscribe(subscriptionRequest(runtime), currentPrincipal),
        );
        expect((yield* pull)[0]?.type).toBe("snapshot");
        if (kind === "permission") currentPrincipal.scopes.length = 0;
        else
          yield* Context.get(services, ProjectionStore.ProjectionStoreV2).apply({
            id: EventId.make("event:subscription:deleted"),
            type: "thread.deleted",
            threadId,
            occurredAt: now,
            payload: {
              ...makeThread(threadId, now, { projectId, title: "Canonical thread" }),
              deletedAt: now,
            },
          });
        yield* sql.withTransaction(
          store.persist(
            {
              pluginId: release.pluginId,
              domainId: subscriptionDomain.declaration.localId,
              scope: { environmentId, projectId, threadId },
              commandId: "record:subscription",
              commandName: "record",
              commandVersion: "1",
              fingerprint: "fixture",
              stateVersion: 1,
              expectedRevision: 0,
              coreRevisions: [],
              logicalTime: "2026-11-01T00:00:00.000Z",
              eventIds: [],
              plan: { state: { count: 1 }, events: [], intents: [], jobs: [], result: {} },
            },
            0,
          ),
        );
        expect(yield* pull.pipe(Effect.flip)).toMatchObject({
          code: kind === "permission" ? "forbidden" : "invalid-scope",
        });
      }).pipe(Effect.scoped),
  );

  it.effect("closes idle observers and their feed scopes with the pinned activation", () =>
    Effect.gen(function* () {
      const storage = yield* Layer.build(
        FeatureSubscriptions.layer.pipe(
          Layer.provideMerge(DomainStore.layer.pipe(Layer.provideMerge(stateStorageLayer()))),
        ),
      );
      const subscriptions = Context.get(storage, FeatureSubscriptions.FeatureSubscriptions);
      const observed = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      const host = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
      const runtime = yield* build(
        fixture({
          selected: subscriptionSelection,
          domains: [subscriptionDomain],
          domainStore: Context.get(storage, DomainStore.DomainStore),
          subscriptions: {
            subscribe: (...args) =>
              subscriptions
                .subscribe(...args)
                .pipe(Stream.ensuring(Deferred.succeed(released, undefined))),
          },
        }),
      ).pipe(Scope.provide(host));
      const observer = yield* runtime.subscribe(subscriptionRequest(runtime), principal).pipe(
        Stream.tap(() => Deferred.succeed(observed, undefined)),
        Stream.runDrain,
        Effect.forkChild,
      );
      yield* Deferred.await(observed);
      yield* Scope.close(host, Exit.void);
      yield* Fiber.join(observer);
      expect(yield* Deferred.isDone(released)).toBe(true);
      expect(
        yield* runtime
          .subscribe(subscriptionRequest(runtime), principal)
          .pipe(Stream.runDrain, Effect.flip),
      ).toMatchObject({ code: "unavailable" });
    }).pipe(Effect.scoped),
  );
});

const thread = makeThread(threadId, now, { projectId, title: "Canonical thread" });

describe("descendant tool reads", () => {
  const child = (id: string, parentThreadId = threadId): OrchestrationV2AppThread => ({
    ...thread,
    id: ThreadId.make(id),
    title: id,
    worktreePath: "/workspace/" + id,
    lineage: { parentThreadId, relationshipToParent: "subagent", rootThreadId: threadId },
  });
  const middle = child("middle");
  const leaf = child("leaf", middle.id);
  const expand = defineFeatureOperation({
    ...definition,
    localId: "expand",
    input: Schema.Struct({ threadId: ThreadId, toolId: Schema.String, input: PluginOperationJson }),
    output: PluginOperationJson,
  });
  const target = { threadId: leaf.id, toolId: "context", input: { echo: "nested" } };
  const contextTool = {
    localId: "context",
    title: "Read context",
    description: "Read thread context.",
    access: "read",
    operationId: definition.localId,
  } as const;
  const selected: FeaturePluginRelease = {
    ...release,
    format: 6,
    operations: [expand, definition],
    tools: [
      { ...contextTool, localId: "expand", operationId: expand.localId, linkedEnvironments: true },
      { ...contextTool, descendantRead: true },
      { ...contextTool, localId: "private" },
    ],
  };
  const setup = Effect.fnUntraced(function* (pause: Effect.Effect<void> = Effect.void) {
    const nodes = new Map([thread, middle, leaf].map((node) => [node.id, node]));
    const state = {
      parent: undefined as FeatureInvocation["Service"] | undefined,
      reads: 0,
    };
    const activate = Effect.succeed([
      implementFeatureOperation(expand, (input) =>
        Effect.gen(function* () {
          const invocation = yield* FeatureInvocation;
          state.parent = invocation;
          if (!invocation.readDescendantTool) return "absent";
          return yield* invocation.readDescendantTool(input);
        }),
      ),
      implementFeatureOperation(definition, (input) =>
        Effect.gen(function* () {
          state.reads++;
          const invocation = yield* FeatureInvocation;
          const context = yield* invocation.readThreadContext;
          const service = yield* FeatureServiceInvocation;
          const checkout = yield* Effect.serviceOption(McpInvocationContext.FeatureCheckoutRead);
          if (
            invocation.readDescendantTool ||
            invocation.readPeer ||
            invocation.listPeers ||
            Option.isSome(checkout) ||
            service.scope.type !== "thread" ||
            service.scope.threadId !== context.threadId ||
            invocation.scope.threadId !== context.threadId
          )
            return yield* Effect.die("Unexpected child capabilities or scope");
          yield* pause;
          return {
            title: context.threadTitle,
            project: context.projectTitle,
            echo: input.echo,
            sessionId: invocation.principal.sessionId,
          };
        }),
      ),
    ]);
    const other: FeaturePluginRelease = {
      ...selected,
      pluginId: "example/other",
      contributions: [],
      tools: [{ ...contextTool, localId: "foreign", descendantRead: true }],
    };
    const runtime = yield* build(
      fixture({
        selected: {
          format: 1,
          plugins: [selected, other].map((release) => ({ release, enabled: true })),
        },
        readThread: (id) => nodes.get(id) ?? null,
        load: (release) =>
          Promise.resolve({ featurePlugin: { ...release, target: "node", activate } }),
      }),
    );
    const operation = request(runtime, { operationId: expand.localId, input: target });
    const tool = {
      name: runtime.tools.find((entry) => entry.declaration.localId === "expand")!.name,
      threadId,
      environmentId,
      requestId: operation.requestId,
      input: target,
    };
    return { runtime, nodes, operation, tool, state };
  });

  it.effect("uses the target's scope for local reads and confines the callback to its caller", () =>
    Effect.gen(function* () {
      const { runtime, operation, tool, state, nodes } = yield* setup();
      const expected = {
        title: leaf.title,
        project: "Canonical project",
        sessionId: principal.sessionId,
        echo: "nested",
      };
      expect(
        (yield* runtime
          .invoke(operation, principal)
          .pipe(
            Effect.provideService(McpInvocationContext.FeatureCheckoutRead, () =>
              Effect.succeed(true),
            ),
          )).value,
      ).toEqual(expected);
      const parent = state.parent!;
      expect(
        (yield* parent.readDescendantTool!(target).pipe(
          Effect.provideService(FeatureInvocation, parent),
          Effect.flip,
        )).reason,
      ).toBe("unavailable");
      expect((yield* runtime.invokeTool(tool, principal)).value).toEqual(expected);
      expect(
        (yield* runtime.invokeTool(
          {
            ...tool,
            peer: {
              mode: "outgoing",
              projectId,
              reads: {
                listPeers: () => Effect.die("Unexpected peer list"),
                readPeer: () => Effect.die("Unexpected peer read"),
              },
            },
          },
          principal,
        )).value,
      ).toEqual(expected);
      expect(
        (yield* runtime.invokeTool({ ...tool, peer: { mode: "incoming" } }, principal)).value,
      ).toBe("absent");
      nodes.set(threadId, { ...thread, worktreePath: "/workspace/other-checkout" });
      expect(
        yield* runtime
          .invokeTool({ ...tool, requireProjectRoot: true }, principal)
          .pipe(Effect.flip),
      ).toMatchObject({ code: "invalid-scope" });
      expect(state.reads).toBe(3);
    }).pipe(Effect.scoped),
  );

  it.effect("admits only opted-in bindings along a live same-project delegation chain", () =>
    Effect.gen(function* () {
      const { runtime, operation, nodes, state } = yield* setup();
      const denied = (input: PluginOperationInput["input"], caller = threadId) =>
        runtime
          .invoke(
            { ...operation, input, scope: { environmentId, projectId, threadId: caller } },
            principal,
          )
          .pipe(
            Effect.flip,
            Effect.map((error) => error.code),
          );
      expect(runtime.tools.some((tool) => tool.declaration.localId === "foreign")).toBe(true);
      for (const toolId of ["private", "foreign", definition.localId, "missing"])
        expect(yield* denied({ ...target, toolId })).toBe("unavailable");
      expect(yield* denied({ ...target, input: {} })).toBe("unavailable");
      expect(yield* denied(target, leaf.id)).toBe("unavailable");
      const sibling = child("sibling");
      nodes.set(sibling.id, sibling);
      expect(yield* denied(target, sibling.id)).toBe("unavailable");
      for (const patch of [
        { archivedAt: now },
        { deletedAt: now },
        { projectId: otherProjectId },
        { lineage: { ...middle.lineage, relationshipToParent: "fork" } },
        { lineage: { ...middle.lineage, parentThreadId: leaf.id } },
        { lineage: { ...middle.lineage, rootThreadId: sibling.id } },
      ] as const) {
        nodes.set(middle.id, { ...middle, ...patch });
        expect(yield* denied(target)).toBe("unavailable");
      }
      nodes.delete(middle.id);
      expect(yield* denied(target)).toBe("unavailable");
      expect(state.reads).toBe(0);
      let parent = thread;
      for (let depth = 1; depth <= 17; depth++) {
        parent = child("child-" + depth, parent.id);
        nodes.set(parent.id, parent);
        const input = { ...target, threadId: parent.id };
        if (depth === 16)
          expect((yield* runtime.invoke({ ...operation, input }, principal)).value).toMatchObject({
            title: parent.title,
          });
        if (depth === 17) expect(yield* denied(input)).toBe("unavailable");
      }
      expect(state.reads).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["ancestor", "permission", "checkout"] as const)(
    "discards an in-flight descendant result after a change in %s",
    (change) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const { runtime, operation, nodes } = yield* setup(
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(resume))),
        );
        const caller = { ...principal, scopes: [...principal.scopes] };
        const read = yield* runtime.invoke(operation, caller).pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(started);
        if (change === "ancestor") nodes.set(middle.id, { ...middle, archivedAt: now });
        if (change === "permission") caller.scopes.length = 0;
        if (change === "checkout") nodes.set(leaf.id, { ...leaf, worktreePath: "/other" });
        yield* Deferred.succeed(resume, undefined);
        expect((yield* Fiber.join(read)).code).toBe("unavailable");
      }).pipe(Effect.scoped),
  );

  it.effect("interrupts a pending descendant read when its parent is cancelled", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const { runtime, operation } = yield* setup(
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
        ),
      );
      const parent = yield* runtime.invoke(operation, principal).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(parent);
      expect(yield* Deferred.isDone(cancelled)).toBe(true);
    }).pipe(Effect.scoped),
  );
});

describe("feature activation and operations", () => {
  it.effect(
    "refuses undeclared evidence and refuses admission when its declared host is missing",
    () =>
      Effect.gen(function* () {
        const runtime = yield* build(
          fixture({
            activate: Effect.succeed([
              implementFeatureOperation(definition, () =>
                Effect.gen(function* () {
                  const evidence = yield* FeatureEvidence;
                  const workspace = yield* evidence.readWorkspace;
                  return {
                    title: workspace.threadTitle,
                    project: workspace.projectTitle,
                    echo: "",
                    sessionId: "",
                  };
                }),
              ),
            ]),
          }),
        );
        expect(yield* runtime.invoke(request(runtime), principal).pipe(Effect.flip)).toMatchObject({
          code: "unavailable",
        });
        const missing = yield* build(
          fixture({
            selected: {
              format: 1,
              plugins: [
                { enabled: true, release: { ...release, format: 22, evidence: { version: "1" } } },
              ],
            },
          }),
        );
        expect(missing.catalog[0]?.available).toBe(false);
      }).pipe(Effect.scoped),
  );
  it.effect.each([
    ["none", 1],
    ["migration", 1],
    ["activation", 1],
    ["activation", 2],
  ] as const)(
    "admits state before activation and retains committed data (failure: %s, reader floor: %s)",
    ([failure, minimumReaderVersion]) =>
      Effect.gen(function* () {
        const stateStore = yield* FeatureStateStore.FeatureStateStore;
        const migration = {
          id: "initial",
          checksum: "a".repeat(64),
          fromVersion: 0,
          toVersion: 1,
        };
        const previousState: FeatureStateDeclaration = {
          scope: "environment",
          namespace: "example.stateful-context",
          schemaVersion: 1,
          minimumReaderVersion: 1,
          migrations: [migration],
        };
        const previousRelease: FeaturePluginRelease = {
          ...release,
          format: 2,
          pluginId: "example/stateful",
          releaseId: "stateful-v1",
          state: previousState,
        };
        const previousImplementation: FeatureStateImplementation = {
          declaration: previousState,
          schema: Schema.Struct({ preference: Schema.String }),
          migrations: [{ ...migration, migrate: () => Effect.succeed({ preference: "retained" }) }],
        };
        yield* stateStore.prepare(previousRelease, previousImplementation);
        const upgrade = {
          id: "upgrade",
          checksum: "b".repeat(64),
          fromVersion: 1,
          toVersion: 2,
        };
        const state: FeatureStateDeclaration = {
          ...previousState,
          schemaVersion: 2,
          minimumReaderVersion,
          migrations: [migration, upgrade],
        };
        const statefulRelease: FeaturePluginRelease = {
          ...previousRelease,
          releaseId: "stateful-v2",
          state,
        };
        const upgradedValue = { preference: "retained", future: "Written by version two" };
        const activationSnapshots: unknown[] = [];
        const implementation: FeatureStateImplementation = {
          declaration: state,
          schema: Schema.Struct({ preference: Schema.String, future: Schema.String }),
          migrations: [
            ...previousImplementation.migrations,
            {
              ...upgrade,
              migrate: () =>
                Effect.succeed(failure === "migration" ? { unexpected: "invalid" } : upgradedValue),
            },
          ],
        };
        const runtime = yield* build(
          fixture({
            stateStore,
            selected: {
              format: 1,
              plugins: [
                { enabled: true, release: statefulRelease },
                { enabled: true, release },
              ],
            },
            load: (selected) =>
              Promise.resolve({
                featurePlugin: {
                  pluginId: selected.pluginId,
                  releaseId: selected.releaseId,
                  hostApiVersion: selected.hostApiVersion,
                  target: "node",
                  ...(selected.pluginId === statefulRelease.pluginId
                    ? {
                        state: implementation,
                        activate: Effect.gen(function* () {
                          const admitted = yield* FeatureState;
                          activationSnapshots.push(admitted.snapshot);
                          if (failure === "activation") {
                            return yield* Effect.fail({
                              _tag: "FixtureActivationFailure" as const,
                            });
                          }
                          return [readContext];
                        }),
                      }
                    : { activate: Effect.succeed([readContext]) }),
                },
              }),
          }),
        );
        expect(activationSnapshots).toEqual(
          failure === "migration"
            ? []
            : [
                expect.objectContaining({
                  pluginId: "example/stateful",
                  namespace: "example.stateful-context",
                  schemaVersion: 2,
                  value: { preference: "retained", future: "Written by version two" },
                }),
              ],
        );
        expect(
          runtime.catalog.find((entry) => entry.pluginId === statefulRelease.pluginId),
        ).toMatchObject({
          available: failure === "none",
        });
        const persisted = yield* stateStore.inspect(state.namespace);
        expect(persisted).toMatchObject(
          failure === "migration"
            ? { schemaVersion: 1, value: { preference: "retained" } }
            : { schemaVersion: 2, minimumReaderVersion, value: upgradedValue },
        );
        expect((yield* runtime.invoke(request(runtime), principal)).value).toMatchObject({
          title: "Canonical thread",
        });
        if (failure === "activation") {
          const previousSnapshots: unknown[] = [];
          let previousLoads = 0;
          const previousRuntime = yield* build(
            fixture({
              stateStore,
              selected: { format: 1, plugins: [{ enabled: true, release: previousRelease }] },
              load: () => {
                previousLoads += 1;
                return Promise.resolve({
                  featurePlugin: {
                    pluginId: previousRelease.pluginId,
                    releaseId: previousRelease.releaseId,
                    hostApiVersion: previousRelease.hostApiVersion,
                    target: "node",
                    state: previousImplementation,
                    activate: Effect.gen(function* () {
                      const admitted = yield* FeatureState;
                      previousSnapshots.push(admitted.snapshot);
                      return [readContext];
                    }),
                  },
                });
              },
            }),
          );
          expect(previousRuntime.catalog).toMatchObject([
            { pluginId: previousRelease.pluginId, available: minimumReaderVersion === 1 },
          ]);
          expect(previousSnapshots).toEqual(minimumReaderVersion === 1 ? [persisted] : []);
          expect(previousLoads).toBe(minimumReaderVersion === 1 ? 1 : 0);
          expect(yield* stateStore.inspect(state.namespace)).toEqual(persisted);
        }
      }).pipe(Effect.scoped, Effect.provide(stateStorageLayer())),
  );

  it.effect("retains stored preferences when a feature is disabled, absent or cannot load", () =>
    Effect.gen(function* () {
      const stateStore = yield* FeatureStateStore.FeatureStateStore;
      const migration = {
        id: "initial",
        checksum: "a".repeat(64),
        fromVersion: 0,
        toVersion: 1,
      };
      const state: FeatureStateDeclaration = {
        scope: "environment",
        namespace: "example.retained-context",
        schemaVersion: 1,
        minimumReaderVersion: 1,
        migrations: [migration],
      };
      const selected: FeaturePluginRelease = { ...release, format: 2, state };
      yield* stateStore.prepare(selected, {
        declaration: state,
        schema: Schema.Struct({ preference: Schema.String }),
        migrations: [
          {
            ...migration,
            migrate: () =>
              Effect.succeed({ preference: "saved", future: { keys: ["preserved", 2] } }),
          },
        ],
      });
      for (const phase of ["disabled", "absent", "missing"] as const) {
        let loads = 0;
        const runtime = yield* build(
          fixture({
            stateStore,
            selected: {
              format: 1,
              plugins:
                phase === "absent" ? [] : [{ enabled: phase !== "disabled", release: selected }],
            },
            load: () => {
              loads++;
              return Promise.reject(new Error("Artifact no longer exists"));
            },
          }),
        );
        expect(loads).toBe(phase === "missing" ? 1 : 0);
        expect(runtime.catalog).toEqual(
          phase === "absent"
            ? []
            : [expect.objectContaining({ pluginId: "example/context", available: false })],
        );
        expect((yield* stateStore.inspect(state.namespace))?.value).toEqual({
          preference: "saved",
          future: { keys: ["preserved", 2] },
        });
      }
    }).pipe(Effect.scoped, Effect.provide(stateStorageLayer())),
  );

  it.effect("lists eligible project models only for a live invocation with a generation task", () =>
    Effect.gen(function* () {
      const dispatches = yield* FeatureProviderDispatches.make;
      let lookups = 0;
      let escaped: FeatureInvocation["Service"]["generationModels"];
      for (const enabled of [false, true]) {
        const domain = contributedDomain("scoring", enabled);
        const runtime = yield* build(
          fixture({
            domains: [domain],
            selected: {
              format: 1,
              plugins: [
                {
                  enabled: true,
                  release: { ...release, format: 20, domains: [domain.declaration] },
                },
              ],
            },
            activate: Effect.succeed([
              implementFeatureOperation(definition, () =>
                Effect.gen(function* () {
                  const invocation = yield* FeatureInvocation;
                  escaped = invocation.generationModels;
                  const models = escaped ? yield* escaped : [];
                  return {
                    title: "models",
                    project: "project",
                    echo: models[0]?.model ?? "absent",
                    sessionId: invocation.principal.sessionId,
                  };
                }),
              ),
            ]),
          }).pipe(
            Layer.provide(
              Layer.succeed(FeatureProviders, {
                generate: () => Effect.die("Model discovery must not generate text"),
                listDispatches: dispatches.listForTask,
                models: (id) =>
                  Effect.sync(() => {
                    expect(id).toBe(projectId);
                    lookups++;
                    return [
                      {
                        instanceId: ProviderInstanceId.make("my-provider"),
                        model: "selected",
                        revision: "opaque",
                      },
                    ];
                  }),
              }),
            ),
          ),
        );
        const response = yield* runtime.invoke(request(runtime), principal);
        expect(response.value).toMatchObject({ echo: enabled ? "selected" : "absent" });
        if (escaped) expect((yield* escaped.pipe(Effect.flip)).reason).toBe("unavailable");
      }
      expect(lookups).toBe(1);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(SqlitePersistence.layerMemory, SecureRandom.layerWebCrypto)),
    ),
  );

  it.effect("pins an admitted release and derives the actor and thread context on the host", () =>
    Effect.gen(function* () {
      const runtime = yield* build(fixture());
      expect(runtime.catalog).toMatchObject([
        { available: true, releaseId: release.releaseId, operations: release.operations },
      ]);
      const result = yield* runtime.invoke(
        request(runtime, { input: { echo: "hello", sessionId: "forged", projectTitle: "forged" } }),
        principal,
      );
      expect(result).toEqual({
        requestId: "request:context",
        value: {
          title: "Canonical thread",
          project: "Canonical project",
          echo: "hello",
          sessionId: principal.sessionId,
        },
      });
      for (const patch of [
        { releaseId: "context-v2" },
        { generation: "obsolete" },
        { operationVersion: "2" },
        { operationId: "undeclared" },
      ]) {
        expect(
          yield* runtime.invoke(request(runtime, patch), principal).pipe(Effect.flip),
        ).toMatchObject({ code: "incompatible" });
      }
      expect(
        yield* runtime
          .invoke(request(runtime, { pluginId: "example/missing" }), principal)
          .pipe(Effect.flip),
      ).toMatchObject({ code: "unavailable" });
      expect(
        yield* runtime.invoke(request(runtime), { ...principal, scopes: [] }).pipe(Effect.flip),
      ).toMatchObject({ code: "forbidden" });
    }).pipe(Effect.scoped),
  );

  it.effect.each(["permission", "deletion", "archive", "checkout"] as const)(
    "rechecks %s after a thread read before returning its result",
    (change) =>
      Effect.gen(function* () {
        const caller = { ...principal, scopes: [...principal.scopes] };
        const started = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const services = yield* Layer.build(
          fixture({
            activate: Effect.succeed([
              implementFeatureOperation(definition, (input) =>
                Effect.gen(function* () {
                  const invocation = yield* FeatureInvocation;
                  const context = yield* invocation.readThreadContext;
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(resume);
                  return {
                    title: context.threadTitle,
                    project: context.projectTitle,
                    echo: input.echo,
                    sessionId: invocation.principal.sessionId,
                  };
                }),
              ),
            ]),
          }),
        );
        const runtime = Context.get(services, FeatureRuntime);
        const result = yield* runtime
          .invoke(request(runtime), caller)
          .pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(started);
        if (change === "permission") caller.scopes.length = 0;
        else {
          const store = Context.get(services, ProjectionStore.ProjectionStoreV2);
          const thread = yield* store.getThread(threadId);
          const event = { id: EventId.make(`event:read:${change}`), threadId, occurredAt: now };
          yield* store.apply(
            change === "deletion"
              ? { ...event, type: "thread.deleted", payload: { ...thread, deletedAt: now } }
              : change === "archive"
                ? { ...event, type: "thread.archived", payload: { ...thread, archivedAt: now } }
                : {
                    ...event,
                    type: "thread.metadata-updated",
                    payload: { ...thread, worktreePath: "/other" },
                  },
          );
        }
        yield* Deferred.succeed(resume, undefined);
        expect(yield* Fiber.join(result)).toMatchObject({
          code: change === "permission" ? "forbidden" : "invalid-scope",
        });
      }).pipe(Effect.scoped),
  );

  it.effect("publishes the distribution's declared thread policy default for clients", () =>
    Effect.gen(function* () {
      const kindRelease: FeaturePluginRelease = {
        ...release,
        format: 7,
        threadKinds: [
          {
            localId: "review",
            contractVersion: "1",
            configVersion: 1,
            routing: { type: "builtin", localId: "chat", contractVersion: "1" },
            continuation: { type: "builtin", localId: "chat", contractVersion: "1" },
          },
        ],
      };
      const declared = {
        kind: { pluginId: release.pluginId, localId: "review", contractVersion: "1" },
        configVersion: 1,
        config: { mode: "thorough" },
      };
      const runtime = yield* build(
        fixture({
          selected: {
            format: 2,
            plugins: [{ enabled: true, release: kindRelease }],
            defaultThreadPolicySelection: declared,
          },
        }),
      );
      expect(runtime.distributionThreadPolicyDefault).toEqual(declared);
      expect((yield* build(fixture())).distributionThreadPolicyDefault).toBeUndefined();
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    "environment",
    "project",
    "thread",
    "missing-project",
    "deleted-thread",
  ] as const)("rejects the %s scope before entering a plugin handler", (kind) =>
    Effect.gen(function* () {
      let calls = 0;
      const runtime = yield* build(
        fixture({
          activate: Effect.succeed([
            {
              ...readContext,
              handle: () =>
                Effect.sync(() => {
                  calls++;
                  return "unexpected invocation";
                }),
            },
          ]),
          ...(kind === "missing-project" ? { missingProject: true } : {}),
          deletedThread: kind === "deleted-thread",
        }),
      );
      const scope = {
        environmentId:
          kind === "environment" ? EnvironmentId.make("environment:other") : environmentId,
        projectId: kind === "project" ? otherProjectId : projectId,
        threadId: kind === "thread" ? ThreadId.make("thread:missing") : threadId,
      };
      expect(
        yield* runtime.invoke(request(runtime, { scope }), principal).pipe(Effect.flip),
      ).toMatchObject({ code: "invalid-scope" });
      expect(calls).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("validates inputs before invocation and encodes only declared outputs and errors", () =>
    Effect.gen(function* () {
      let calls = 0;
      const runtime = yield* build(
        fixture({
          activate: Effect.succeed([
            {
              ...readContext,
              handle: () =>
                Effect.sync(() => {
                  calls++;
                  return "unexpected invocation";
                }),
            },
          ]),
        }),
      );
      for (const input of [{ echo: 42 }, { echo: "x".repeat(PLUGIN_OPERATION_MAX_BYTES) }]) {
        expect(
          yield* runtime.invoke(request(runtime, { input }), principal).pipe(Effect.flip),
        ).toMatchObject({ code: "invalid-input" });
      }
      for (const deadlineMs of [0, -1, 30_001, Number.POSITIVE_INFINITY]) {
        expect(
          yield* runtime.invoke(request(runtime, { deadlineMs }), principal).pipe(Effect.flip),
        ).toMatchObject({ code: "invalid-input" });
      }
      expect(calls).toBe(0);
      const typedError = yield* build(
        fixture({
          activate: Effect.succeed([
            {
              ...readContext,
              handle: () => Effect.fail({ code: "not-ready", privateDetail: "secret" }),
            },
          ]),
        }),
      );
      const error = yield* typedError.invoke(request(typedError), principal).pipe(Effect.flip);
      expect(error).toMatchObject({ code: "plugin-error", pluginError: { code: "not-ready" } });
      expect(error.pluginError).not.toHaveProperty("privateDetail");
      for (const [code, expected, retryable] of [
        ["ended", "cancelled", false],
        ["capture", "unavailable", true],
      ] as const) {
        const previewFailure = yield* build(
          fixture({
            activate: Effect.succeed([
              { ...readContext, handle: () => Effect.fail(new PluginPreviewError({ code })) },
            ]),
          }),
        );
        expect(
          yield* previewFailure.invoke(request(previewFailure), principal).pipe(Effect.flip),
        ).toMatchObject({ code: expected, retryable });
      }
    }).pipe(Effect.scoped),
  );

  it.effect(
    "reads immutable owned domain state and rejects undeclared or incompatible snapshots",
    () =>
      Effect.gen(function* () {
        const storage = yield* Layer.build(
          DomainStore.layer.pipe(Layer.provideMerge(stateStorageLayer())),
        );
        const store = Context.get(storage, DomainStore.DomainStore);
        const sql = Context.get(storage, SqlClient.SqlClient);
        const domain = contributedDomain("scores");
        const scope = { environmentId, projectId, threadId };
        for (const [pluginId, count] of [
          [release.pluginId, 41],
          ["example/other", 999],
        ] as const) {
          yield* store.install(pluginId, domain.declaration);
          yield* store.persist(
            {
              pluginId,
              domainId: domain.declaration.localId,
              scope,
              commandId: `seed:${pluginId}`,
              commandName: "record",
              commandVersion: "1",
              fingerprint: "fixture",
              stateVersion: 1,
              expectedRevision: 0,
              coreRevisions: [],
              logicalTime: "2026-11-01T00:00:00.000Z",
              eventIds: [],
              plan: { state: { count }, events: [], intents: [], jobs: [], result: {} },
            },
            0,
          );
        }
        const readState = defineFeatureOperation({
          localId: "result",
          version: "1",
          scope: "thread",
          access: "read",
          input: Schema.Struct({ domainId: Schema.String }),
          output: Schema.Struct({
            count: Schema.Int,
            revision: Schema.Int,
            immutable: Schema.Boolean,
          }),
          error: Schema.Never,
        });
        const selected = {
          ...release,
          format: 4,
          operations: [readState],
          domains: [domain.declaration],
        } satisfies FeaturePluginRelease;
        const runtime = yield* build(
          fixture({
            stateStore: Context.get(storage, FeatureStateStore.FeatureStateStore),
            domainStore: store,
            domains: [domain],
            selected: { format: 1, plugins: [{ enabled: true, release: selected }] },
            activate: Effect.succeed([
              implementFeatureOperation(readState, ({ domainId }) =>
                Effect.gen(function* () {
                  const invocation = yield* FeatureInvocation;
                  const snapshot = yield* invocation.readDomainSnapshot(domainId);
                  const state = yield* decodeCountState(snapshot.state).pipe(Effect.orDie);
                  return {
                    count: state.count,
                    revision: snapshot.revision,
                    immutable: Object.isFrozen(snapshot) && Object.isFrozen(snapshot.state),
                  };
                }),
              ),
            ]),
          }),
        );
        const input = request(runtime, { operationId: "result", input: { domainId: "scores" } });
        expect((yield* runtime.invoke(input, principal)).value).toEqual({
          count: 41,
          revision: 1,
          immutable: true,
        });
        expect(
          yield* runtime
            .invoke({ ...input, input: { domainId: "other" } }, principal)
            .pipe(Effect.flip),
        ).toMatchObject({ code: "unavailable" });
        expect(
          yield* runtime.invoke(input, { ...principal, scopes: [] }).pipe(Effect.flip),
        ).toMatchObject({ code: "forbidden" });
        const saved = yield* store.inspect({
          pluginId: release.pluginId,
          domainId: "scores",
          scope,
        });
        const incompatible = encodeDomainSnapshot({
          ...saved!,
          stateVersion: 2,
        });
        yield* sql`UPDATE plugin_domain_aggregates SET state_version = 2, snapshot_json = ${incompatible}
        WHERE plugin_id = ${release.pluginId} AND domain_id = 'scores' AND thread_id = ${threadId}`;
        expect(yield* runtime.invoke(input, principal).pipe(Effect.flip)).toMatchObject({
          code: "incompatible",
        });
      }).pipe(Effect.scoped),
  );

  it.effect(
    "uses the same encoded operation through checked MCP tools and closes stale bindings",
    () =>
      Effect.gen(function* () {
        const host = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
        const transformed = defineFeatureOperation({
          ...definition,
          input: Schema.Struct({ increment: Schema.NumberFromString }),
          output: Schema.Struct({ value: Schema.Number, sessionId: Schema.String }),
          error: Schema.Never,
        });
        const selected = {
          ...release,
          format: 4,
          operations: [transformed],
          tools: [
            {
              localId: "context",
              operationId: definition.localId,
              title: "Read context",
              description: "Read the current thread context.",
              access: "read",
            },
          ],
        } satisfies FeaturePluginRelease;
        let calls = 0;
        const runtime = yield* build(
          fixture({
            selected: { format: 1, plugins: [{ enabled: true, release: selected }] },
            activate: Effect.succeed([
              implementFeatureOperation(transformed, (input) =>
                Effect.gen(function* () {
                  const invocation = yield* FeatureInvocation;
                  calls++;
                  return { value: input.increment + 1, sessionId: invocation.principal.sessionId };
                }),
              ),
            ]),
          }),
        ).pipe(Scope.provide(host));
        expect(runtime.tools).toHaveLength(1);
        const binding = runtime.tools[0]!;
        expect(binding.name.length).toBeLessThanOrEqual(64);
        expect(
          (yield* runtime.invoke(request(runtime, { input: { increment: "7" } }), principal)).value,
        ).toEqual({ value: 8, sessionId: principal.sessionId });
        const mcp = yield* Layer.build(
          McpHttpServer.layerFeatureToolkit.pipe(
            McpHttpServer.withFeatureRuntime,
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provide(Layer.succeed(FeatureRuntime, runtime)),
            Layer.provide(SecureRandom.layerWebCrypto),
            Layer.provide(makeMcpTestBaseLayer({ name: "feature-runtime-tools" })),
          ),
        );
        const server = Context.get(mcp, McpServer.McpServer);
        const caller: McpInvocationContext.McpInvocationScope = {
          environmentId,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
          requestNamespace: "feature-tool-test",
          thread: undefined,
          client: { sessionId: "mcp:read-only", label: "Feature test", access: "read-only" },
        };
        const client = McpSchema.McpServerClient.of({
          clientId: 1,
          protocolVersion: "2025-06-18",
          clientCapabilities: {},
          clientInfo: { name: "feature-test", version: "1" },
          initializePayload: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "feature-test", version: "1" },
          },
          getClient: Effect.die("Feature test does not initiate client requests"),
        });
        const call = (invocation = caller, expectedProject?: ProjectId) =>
          server
            .callTool({
              name: binding.name,
              arguments: {
                threadId,
                ...(expectedProject && { projectId: expectedProject }),
                input: { increment: "7" },
              },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
              Effect.provideService(McpSchema.McpServerClient, client),
            );
        const result = yield* call();
        expect(result.isError).not.toBe(true);
        expect(result.content).toHaveLength(1);
        const content = result.content[0]!;
        expect(content.type).toBe("text");
        if (content.type !== "text") return yield* Effect.die("Expected the tool's text result");
        expect(JSON.parse(content.text)).toMatchObject({
          value: { value: 8, sessionId: "mcp:read-only" },
        });
        expect(calls).toBe(2);
        const mismatch = yield* call(caller, otherProjectId);
        expect(mismatch.isError).toBe(true);
        expect(calls).toBe(2);
        const denied = yield* call({ ...caller, capabilities: new Set() });
        expect(denied.isError).toBe(true);
        expect(calls).toBe(2);
        const wrongEnvironment = yield* call({
          ...caller,
          environmentId: EnvironmentId.make("other"),
        });
        expect(wrongEnvironment.isError).toBe(true);
        expect(calls).toBe(2);
        expect((yield* call(caller, projectId)).isError).not.toBe(true);
        expect(calls).toBe(3);
        yield* Scope.close(host, Exit.void);
        const unavailable = yield* call().pipe(Effect.flip);
        expect(unavailable).toBeInstanceOf(McpSchema.InvalidParams);
        expect(calls).toBe(3);
      }).pipe(Effect.scoped),
  );

  it.effect("runs input and output codec transformations at the invocation boundary", () =>
    Effect.gen(function* () {
      const transformed = defineFeatureOperation({
        ...definition,
        input: Schema.Struct({ count: Schema.NumberFromString }),
        output: Schema.Struct({ count: Schema.NumberFromString }),
      });
      const handler = implementFeatureOperation(transformed, ({ count }) =>
        Effect.succeed({ count: count + 1 }),
      );
      const runtime = yield* build(fixture({ activate: Effect.succeed([handler]) }));
      expect(yield* runtime.invoke(request(runtime, { input: { count: "2" } }), principal)).toEqual(
        { requestId: "request:context", value: { count: "3" } },
      );
    }).pipe(Effect.scoped),
  );

  it.effect.each(["output", "exception", "error"] as const)("sanitizes an unexpected %s", (kind) =>
    Effect.gen(function* () {
      const handler: FeatureOperationHandler = {
        ...readContext,
        handle: () =>
          kind === "exception"
            ? Effect.die(new Error("credential=private"))
            : kind === "error"
              ? Effect.fail({ privateDetail: "credential=private" })
              : Effect.succeed({ privateDetail: "credential=private" }),
      };
      const runtime = yield* build(fixture({ activate: Effect.succeed([handler]) }));
      const error = yield* runtime.invoke(request(runtime), principal).pipe(Effect.flip);
      expect(error).toMatchObject({ code: "internal", retryable: false });
      expect(error).not.toHaveProperty("cause");
      expect(error).not.toHaveProperty("pluginError");
    }).pipe(Effect.scoped),
  );

  it.effect("closes partial activations and publishes no partial operation catalog", () =>
    Effect.gen(function* () {
      let finalized = 0;
      const host = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
      const runtime = yield* build(
        fixture({
          activate: Effect.addFinalizer(() =>
            Effect.sync(() => {
              finalized++;
            }),
          ).pipe(Effect.as([])),
        }),
      ).pipe(Scope.provide(host));
      expect(runtime.catalog).toMatchObject([{ available: false }]);
      expect(runtime.catalog[0]?.generation).toBeUndefined();
      expect(finalized).toBe(1);
      expect(yield* runtime.invoke(request(runtime), principal).pipe(Effect.flip)).toMatchObject({
        code: "unavailable",
      });
      yield* Scope.close(host, Exit.void);
      expect(finalized).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    "success",
    "later-domain-failure",
    "host-close",
    "finalization-failure",
    "finalization-close",
  ] as const)("keeps domain, task, tool and finalization admission atomic through %s", (outcome) =>
    Effect.gen(function* () {
      const registry = yield* DomainRegistry.DomainRegistry;
      const tasks = yield* TaskRegistry.TaskRegistry;
      const domains = [contributedDomain("first"), contributedDomain("second")] as const;
      const selected: FeaturePluginRelease = {
        ...release,
        format: 4,
        domains: [domains[0].declaration, domains[1].declaration],
        tools: [
          {
            localId: "context",
            operationId: definition.localId,
            title: "Read context",
            description: "Read the current thread context.",
            access: "read",
          },
        ],
        finalizations: [
          {
            localId: "result",
            version: 1,
            phase: "checkpoint-ready",
            domainId: "second",
            taskId: "maintain",
            taskVersion: 1,
            statuses: ["completed"],
          },
        ],
      };
      const entered = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const host = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
      let reconciliations = 0;
      const finalizations = FinalizationContributions.FinalizationContributions.of({
        reconcile: () =>
          Effect.sync(() => {
            reconciliations++;
          }),
        install: () =>
          Effect.gen(function* () {
            expect(registry.entries()).toEqual([]);
            expect(tasks.available()).toEqual([]);
            if (outcome === "finalization-failure") {
              return yield* new FinalizationContributions.FinalizationError({
                operation: "install",
                reason: "storage",
              });
            }
            if (outcome === "finalization-close") yield* Scope.close(host, Exit.void);
          }),
        prepare: () => Effect.succeed([]),
        enqueue: () => Effect.void,
      });
      const taskRegistry = TaskRegistry.TaskRegistry.of({
        ...tasks,
        register: (registration) =>
          Effect.gen(function* () {
            yield* tasks.register(registration);
            if (registration.domain.declaration.localId !== "second") return;
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(resume);
            if (outcome === "later-domain-failure") {
              return yield* new TaskRegistry.TaskRegistryError({ reason: "closed" });
            }
          }),
      });
      const fiber = yield* Effect.forkChild(
        build(
          fixture({
            domains,
            domainRegistry: registry,
            taskRegistry,
            finalizations,
            selected: { format: 1, plugins: [{ enabled: true, release: selected }] },
          }),
        ).pipe(Scope.provide(host)),
      );
      yield* Deferred.await(entered);
      const remove = () =>
        build(
          fixture({
            domainRegistry: registry,
            taskRegistry,
            finalizations,
            selected: { format: 1, plugins: [] },
          }),
        ).pipe(Effect.scoped);
      if (outcome === "success") {
        expect((yield* remove().pipe(Effect.result))._tag).toBe("Failure");
        expect(reconciliations).toBe(1);
      }
      expect(registry.entries()).toEqual([]);
      expect(tasks.available()).toEqual([]);
      for (const domain of domains) {
        expect(registry.get(release.pluginId, domain.declaration.localId)).toBeUndefined();
      }
      if (outcome === "host-close") yield* Scope.close(host, Exit.void);
      yield* Deferred.succeed(resume, undefined);
      const runtime = yield* Fiber.join(fiber);
      expect(runtime.catalog).toMatchObject([{ available: outcome === "success" }]);
      expect(runtime.tools).toHaveLength(outcome === "success" ? 1 : 0);
      if (outcome === "success") {
        expect(
          registry
            .entries()
            .map(({ domain }) => domain.declaration.localId)
            .sort(),
        ).toEqual(["first", "second"]);
        expect(
          tasks
            .available()
            .map(({ domainId }) => domainId)
            .sort(),
        ).toEqual(["first", "second"]);
        expect((yield* runtime.invoke(request(runtime), principal)).value).toMatchObject({
          title: "Canonical thread",
        });
      } else {
        expect(runtime.catalog[0]?.generation).toBeUndefined();
        expect(registry.entries()).toEqual([]);
        expect(tasks.available()).toEqual([]);
        expect(yield* runtime.invoke(request(runtime), principal).pipe(Effect.flip)).toMatchObject({
          code: "unavailable",
        });
      }
      yield* Scope.close(host, Exit.void);
      expect(registry.entries()).toEqual([]);
      expect(tasks.available()).toEqual([]);
      expect((yield* remove()).catalog).toEqual([]);
      expect(reconciliations).toBe(2);
      const recoveryScope = yield* Scope.fork(yield* Effect.scope, "sequential");
      for (const domain of domains) {
        yield* tasks.register(
          yield* registry
            .register({
              pluginId: release.pluginId,
              releaseId: release.releaseId,
              generation: "recovered-generation",
              domain,
            })
            .pipe(Scope.provide(recoveryScope)),
        );
      }
      expect(registry.entries()).toHaveLength(2);
      expect(tasks.available()).toHaveLength(2);
      yield* Scope.close(recoveryScope, Exit.void);
      expect(registry.entries()).toEqual([]);
      expect(tasks.available()).toEqual([]);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(DomainRegistry.layer, TaskRegistry.layer)),
    ),
  );

  it.effect("rejects duplicate ownership before any artifact is loaded", () =>
    Effect.gen(function* () {
      let loads = 0;
      const result = yield* build(
        fixture({
          selected: {
            format: 1,
            plugins: [
              { enabled: true, release },
              { enabled: true, release },
            ],
          },
          load: () => {
            loads++;
            return Promise.resolve({});
          },
        }),
      ).pipe(Effect.flip);
      expect(result._tag).toBe("FeaturePluginSelectionError");
      expect(loads).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps another selected feature callable after activation and cleanup both fail", () =>
    Effect.gen(function* () {
      const failedRelease = { ...release, pluginId: "example/failed" };
      const cleanups: string[] = [];
      const host = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
      const runtime = yield* build(
        fixture({
          selected: {
            format: 1,
            plugins: [
              { enabled: true, release: failedRelease },
              { enabled: true, release },
            ],
          },
          load: (selected) =>
            Promise.resolve({
              featurePlugin: {
                pluginId: selected.pluginId,
                releaseId: selected.releaseId,
                hostApiVersion: selected.hostApiVersion,
                target: "node",
                activate:
                  selected.pluginId === failedRelease.pluginId
                    ? Effect.addFinalizer(() =>
                        Effect.sync(() => {
                          cleanups.push("failed");
                        }).pipe(Effect.andThen(Effect.die(new Error("Failed candidate cleanup")))),
                      ).pipe(Effect.andThen(Effect.die(new Error("Failed candidate activation"))))
                    : Effect.addFinalizer(() =>
                        Effect.sync(() => {
                          cleanups.push("healthy");
                        }),
                      ).pipe(Effect.as([readContext])),
              },
            }),
        }),
      ).pipe(Scope.provide(host));
      expect(runtime.catalog.map(({ pluginId, available }) => ({ pluginId, available }))).toEqual([
        { pluginId: failedRelease.pluginId, available: false },
        { pluginId: release.pluginId, available: true },
      ]);
      expect(cleanups).toEqual(["failed"]);
      expect((yield* runtime.invoke(request(runtime), principal)).value).toMatchObject({
        title: "Canonical thread",
      });
      expect(
        yield* runtime
          .invoke(request(runtime, { pluginId: failedRelease.pluginId }), principal)
          .pipe(Effect.flip),
      ).toMatchObject({ code: "unavailable" });
      yield* Scope.close(host, Exit.void);
      expect(cleanups).toEqual(["failed", "healthy"]);
    }).pipe(Effect.scoped),
  );

  it.effect("closes admission and runs every remaining finalizer when plugin cleanup fails", () =>
    Effect.gen(function* () {
      const failingRelease = { ...release, pluginId: "example/cleanup-failure" };
      const cleanups: string[] = [];
      const admission: string[] = [];
      let runtime: FeatureRuntime["Service"] | undefined;
      const host = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
      runtime = yield* build(
        fixture({
          selected: {
            format: 1,
            plugins: [
              { enabled: true, release },
              { enabled: true, release: failingRelease },
            ],
          },
          load: (selected) =>
            Promise.resolve({
              featurePlugin: {
                pluginId: selected.pluginId,
                releaseId: selected.releaseId,
                hostApiVersion: selected.hostApiVersion,
                target: "node",
                activate:
                  selected.pluginId === failingRelease.pluginId
                    ? Effect.gen(function* () {
                        yield* Effect.addFinalizer(() =>
                          Effect.sync(() => {
                            cleanups.push("remaining");
                          }),
                        );
                        yield* Effect.addFinalizer(() =>
                          Effect.gen(function* () {
                            if (runtime === undefined)
                              return yield* Effect.die(new Error("Runtime was never published"));
                            const state = yield* runtime.invoke(request(runtime), principal).pipe(
                              Effect.match({
                                onFailure: (error) => error.code,
                                onSuccess: () => "open",
                              }),
                            );
                            admission.push(state);
                            cleanups.push("failing");
                            return yield* Effect.die(new Error("Plugin cleanup failed"));
                          }),
                        );
                        return [readContext];
                      })
                    : Effect.addFinalizer(() =>
                        Effect.sync(() => {
                          cleanups.push("healthy");
                        }),
                      ).pipe(Effect.as([readContext])),
              },
            }),
        }),
      ).pipe(Scope.provide(host));
      for (const pluginId of [release.pluginId, failingRelease.pluginId]) {
        expect(
          (yield* runtime.invoke(request(runtime, { pluginId }), principal)).value,
        ).toMatchObject({ title: "Canonical thread" });
      }
      yield* Scope.close(host, Exit.void).pipe(Effect.exit);
      expect(admission).toEqual(["unavailable"]);
      expect([...cleanups].sort()).toEqual(["failing", "healthy", "remaining"]);
      for (const plugin of runtime.catalog) {
        expect(
          yield* runtime
            .invoke(request(runtime, { pluginId: plugin.pluginId }), principal)
            .pipe(Effect.flip),
        ).toMatchObject({ code: "unavailable" });
      }
      yield* Scope.close(host, Exit.void).pipe(Effect.exit);
      expect(cleanups).toHaveLength(3);
    }).pipe(Effect.scoped),
  );

  it.effect.each(["releaseId", "hostApiVersion"] as const)(
    "rejects a provider/feature %s mismatch before loading the feature",
    (field) =>
      Effect.gen(function* () {
        let loads = 0;
        const runtime = yield* build(
          fixture({
            providerPlugins: [{ ...release, [field]: "different" }],
            load: () => {
              loads++;
              return Promise.resolve({});
            },
          }),
        );
        expect(runtime.catalog[0]?.available).toBe(false);
        expect(loads).toBe(0);
        expect(yield* runtime.invoke(request(runtime), principal).pipe(Effect.flip)).toMatchObject({
          code: "unavailable",
        });
      }).pipe(Effect.scoped),
  );

  it.effect("admits a feature whose identity and release match its provider contribution", () =>
    Effect.gen(function* () {
      const runtime = yield* build(fixture({ providerPlugins: [release] }));
      const result = yield* runtime.invoke(request(runtime), principal);
      expect(result.value).toMatchObject({
        title: "Canonical thread",
        project: "Canonical project",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("times out activation, finalizes its resources, and never advertises it", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      let finalized = 0;
      const activation = Effect.addFinalizer(() =>
        Effect.sync(() => {
          finalized++;
        }),
      ).pipe(Effect.andThen(Deferred.succeed(started, undefined)), Effect.andThen(Effect.never));
      const fiber = yield* Effect.forkChild(build(fixture({ activate: activation })));
      yield* Deferred.await(started);
      yield* TestClock.adjust(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS);
      const runtime = yield* Fiber.join(fiber);
      expect(finalized).toBe(1);
      expect(runtime.catalog[0]?.available).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("does not activate after the host closes during a state migration", () =>
    Effect.gen(function* () {
      const stateStore = yield* FeatureStateStore.FeatureStateStore;
      const entered = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const host = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
      const migration = {
        id: "initial",
        checksum: "a".repeat(64),
        fromVersion: 0,
        toVersion: 1,
      };
      const state: FeatureStateDeclaration = {
        scope: "environment",
        namespace: "example.pending-context",
        schemaVersion: 1,
        minimumReaderVersion: 1,
        migrations: [migration],
      };
      const selected: FeaturePluginRelease = { ...release, format: 2, state };
      let activated = 0;
      const fiber = yield* Effect.forkChild(
        build(
          fixture({
            stateStore,
            selected: { format: 1, plugins: [{ enabled: true, release: selected }] },
            load: () =>
              Promise.resolve({
                featurePlugin: {
                  pluginId: selected.pluginId,
                  releaseId: selected.releaseId,
                  hostApiVersion: selected.hostApiVersion,
                  target: "node",
                  state: {
                    declaration: state,
                    schema: Schema.Struct({ preference: Schema.String }),
                    migrations: [
                      {
                        ...migration,
                        migrate: () =>
                          Deferred.succeed(entered, undefined).pipe(
                            Effect.andThen(Deferred.await(resume)),
                            Effect.as({ preference: "saved before activation" }),
                          ),
                      },
                    ],
                  } satisfies FeatureStateImplementation,
                  activate: Effect.sync(() => {
                    activated++;
                    return [readContext];
                  }),
                },
              }),
          }),
        ).pipe(Scope.provide(host)),
      );
      yield* Deferred.await(entered);
      yield* Scope.close(host, Exit.void);
      yield* Deferred.succeed(resume, undefined);
      const runtime = yield* Fiber.join(fiber);
      expect((yield* stateStore.inspect(state.namespace))?.value).toEqual({
        preference: "saved before activation",
      });
      expect(activated).toBe(0);
      expect(runtime.catalog[0]?.available).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(stateStorageLayer())),
  );

  it.effect("bounds cleanup after a failed activation and still admits the next plugin", () =>
    Effect.gen(function* () {
      const hangingRelease = { ...release, pluginId: "example/hanging-cleanup" };
      const cleanupStarted = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(
        build(
          fixture({
            selected: {
              format: 1,
              plugins: [
                { enabled: true, release: hangingRelease },
                { enabled: true, release },
              ],
            },
            load: (selected) =>
              Promise.resolve({
                featurePlugin: {
                  pluginId: selected.pluginId,
                  releaseId: selected.releaseId,
                  hostApiVersion: selected.hostApiVersion,
                  target: "node",
                  activate:
                    selected.pluginId === hangingRelease.pluginId
                      ? Effect.addFinalizer(() =>
                          Deferred.succeed(cleanupStarted, undefined).pipe(
                            Effect.andThen(Effect.never),
                          ),
                        ).pipe(Effect.andThen(Effect.die(new Error("Activation failed"))))
                      : Effect.succeed([readContext]),
                },
              }),
          }),
        ),
      );
      yield* Deferred.await(cleanupStarted);
      yield* TestClock.adjust(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS);
      const runtime = yield* Fiber.join(fiber);
      expect(runtime.catalog.map(({ pluginId, available }) => ({ pluginId, available }))).toEqual([
        { pluginId: hangingRelease.pluginId, available: false },
        { pluginId: release.pluginId, available: true },
      ]);
      expect((yield* runtime.invoke(request(runtime), principal)).value).toMatchObject({
        title: "Canonical thread",
      });
    }).pipe(Effect.scoped),
  );

  it.effect.each(["deadline", "host-close"] as const)(
    "a load that resolves after %s cannot activate or publish",
    (kind) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const pending = Promise.withResolvers<unknown>();
        const host = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
        let activated = 0;
        const fiber = yield* Effect.forkChild(
          build(
            fixture({
              load: () => {
                Deferred.doneUnsafe(started, Effect.void);
                return pending.promise;
              },
            }),
          ).pipe(Scope.provide(host)),
        );
        yield* Deferred.await(started);
        if (kind === "deadline") {
          yield* TestClock.adjust(FEATURE_PLUGIN_STARTUP_TIMEOUT_MS);
          yield* Fiber.join(fiber);
        } else {
          yield* Scope.close(host, Exit.void);
        }
        pending.resolve({
          featurePlugin: {
            pluginId: release.pluginId,
            releaseId: release.releaseId,
            hostApiVersion: release.hostApiVersion,
            target: "node",
            activate: Effect.sync(() => {
              activated++;
              return [readContext];
            }),
          },
        });
        yield* Effect.promise(() => pending.promise);
        const runtime = yield* Fiber.join(fiber);
        expect(activated).toBe(0);
        expect(runtime.catalog[0]?.available).toBe(false);
      }).pipe(Effect.scoped),
  );

  it.effect.each(["deadline", "host-close", "rpc-cancel"] as const)(
    "finalizes admitted work on %s",
    (kind) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const stopped = yield* Deferred.make<void>();
        let finalized = 0;
        const host = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(host, Exit.void));
        const handler: FeatureOperationHandler = {
          ...readContext,
          handle: () =>
            Effect.addFinalizer(() =>
              Effect.sync(() => {
                finalized++;
              }).pipe(Effect.andThen(Deferred.succeed(stopped, undefined))),
            ).pipe(
              Effect.andThen(Deferred.succeed(started, undefined)),
              Effect.andThen(Effect.never),
            ),
        };
        const runtime = yield* build(fixture({ activate: Effect.succeed([handler]) })).pipe(
          Scope.provide(host),
        );
        const input = request(runtime, { deadlineMs: 50 });
        const group = WsRpcGroup.omit(
          ...[...WsRpcGroup.requests.keys()].filter(
            (
              tag,
            ): tag is Exclude<
              keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
              typeof WS_METHODS.pluginsInvoke
            > => tag !== WS_METHODS.pluginsInvoke,
          ),
        );
        const client = yield* RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.merge(
              group.toLayer({
                [WS_METHODS.pluginsInvoke]: (input) => runtime.invoke(input, principal),
              }),
              RpcAuthorization.layer(principal.scopes),
            ),
          ),
        );
        const fiber = yield* Effect.forkChild(client[WS_METHODS.pluginsInvoke](input));
        yield* Deferred.await(started);
        if (kind === "deadline") {
          yield* TestClock.adjust(50);
          expect(yield* Fiber.join(fiber).pipe(Effect.flip)).toMatchObject({
            code: "deadline",
            retryable: true,
          });
        } else if (kind === "host-close") {
          yield* Scope.close(host, Exit.void);
          expect(yield* Fiber.join(fiber).pipe(Effect.flip)).toMatchObject({
            code: "unavailable",
          });
          expect(yield* runtime.invoke(input, principal).pipe(Effect.flip)).toMatchObject({
            code: "unavailable",
          });
        } else {
          yield* Fiber.interrupt(fiber);
        }
        yield* Deferred.await(stopped);
        expect(finalized).toBe(1);
      }).pipe(Effect.scoped),
  );
});

const projectCollection: FeatureProjectCollectionImplementation = {
  declaration: { localId: "notes", schemaVersion: 1, minimumReaderVersion: 1, migrations: [] },
  schema: Schema.Struct({ text: Schema.String }),
  migrations: [],
};
const projectRead = defineFeatureOperation({
  localId: "read-project",
  version: "1",
  scope: "project",
  access: "read",
  input: Schema.Struct({ key: Schema.String }),
  output: Schema.Struct({ text: Schema.String, revision: Schema.Int }),
  error: Schema.Never,
});
const projectRelease: FeaturePluginRelease = {
  ...release,
  pluginId: "example/project-read",
  format: 27,
  operations: [projectRead],
  projectStorage: [projectCollection.declaration],
};

describe("project-scoped feature reads", () => {
  const seed = (projects: ProjectStore.ProjectStoreV2["Service"]) =>
    Effect.gen(function* () {
      for (const id of [projectId, otherProjectId]) {
        yield* projects.apply({
          sequence: 1,
          eventId: EventId.make(`created:${id}`),
          aggregateKind: "project",
          aggregateId: id,
          occurredAt: "2026-11-01T00:00:00.000Z",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId: id,
            title: `Project ${id}`,
            workspaceRoot: `/workspace/${id}`,
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-11-01T00:00:00.000Z",
            updatedAt: "2026-11-01T00:00:00.000Z",
          },
        });
      }
    });
  const storesLayer = () =>
    FeatureProjectStorageStore.layer.pipe(
      Layer.provideMerge(
        Layer.merge(
          ProjectStore.layer,
          ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
        ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
      ),
    );
  const buildProjectRuntime = (
    handlers: ReadonlyArray<FeatureOperationHandler>,
    selected: FeaturePluginRelease = projectRelease,
  ) =>
    Layer.build(
      layerFromSelectionWithDomains(
        { format: 1, plugins: [{ enabled: true, release: selected }] },
        () =>
          Promise.resolve({
            featurePlugin: {
              pluginId: selected.pluginId,
              releaseId: selected.releaseId,
              hostApiVersion: selected.hostApiVersion,
              target: "node",
              projectStorage: [projectCollection],
              activate: Effect.succeed(handlers),
            },
          }),
      ).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            DomainRegistry.layer,
            TaskRegistry.layer,
            stateStorageLayer(),
            DomainStore.layer.pipe(Layer.provide(stateStorageLayer())),
            SecureRandom.layerWebCrypto,
            Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(environmentId),
            }),
            storesLayer(),
          ),
        ),
      ),
    ).pipe(
      Effect.map((context) => ({
        runtime: Context.get(context, FeatureRuntime),
        storage: Context.get(context, FeatureProjectStorageStore.FeatureProjectStorageStore),
        projects: Context.get(context, ProjectStore.ProjectStoreV2),
      })),
    );
  const projectRequest = (
    runtime: FeatureRuntime["Service"],
    patch: Partial<PluginOperationInput> = {},
  ): PluginOperationInput => ({
    pluginId: projectRelease.pluginId,
    releaseId: projectRelease.releaseId,
    generation: runtime.catalog[0]?.generation ?? "unavailable",
    operationId: projectRead.localId,
    operationVersion: projectRead.version,
    requestId: "request:project",
    scope: { type: "project", environmentId, projectId },
    input: { key: "note" },
    ...patch,
  });
  const readProjectNote = implementFeatureOperation(projectRead, ({ key }) =>
    Effect.gen(function* () {
      const storage = yield* FeatureProjectStorage;
      const { revision, record } = yield* storage.read(projectCollection.declaration.localId, key);
      return { text: record === null ? "" : (record.value as { text: string }).text, revision };
    }),
  );

  it.effect("reads project storage with no thread in scope and isolates other projects", () =>
    Effect.gen(function* () {
      const { runtime, storage, projects } = yield* buildProjectRuntime([readProjectNote]);
      const binding = storage.bind({
        pluginId: projectRelease.pluginId,
        environmentId,
        collections: [projectCollection],
        isCurrent: () => true,
      });
      const write = (target: ProjectId, text: string) =>
        binding.writer
          .commit(projectCollection.declaration.localId, {
            mutationId: `seed:${target}`,
            expectedRevision: 0,
            changes: [{ type: "put", key: "note", value: { text } }],
          })
          .pipe(
            Effect.provideService(FeatureServiceInvocation, {
              scope: { type: "project", environmentId, projectId: target },
              principal: { taskId: "seed-task", commandId: "seed-command" },
              pluginId: projectRelease.pluginId,
              consumerPluginId: projectRelease.pluginId,
            }),
            Effect.provideService(FeatureProjectStorageStore.ProjectStorageTask, {
              taskId: "seed-task",
              commandId: "seed-command",
              projectId: target,
              isCurrent: Effect.succeed(true),
            }),
          );
      yield* seed(projects);
      yield* write(projectId, "owned by the first project");
      yield* write(otherProjectId, "owned by the second project");
      expect(runtime.catalog).toMatchObject([{ available: true }]);
      expect((yield* runtime.invoke(projectRequest(runtime), principal)).value).toEqual({
        text: "owned by the first project",
        revision: 1,
      });
      expect(
        (yield* runtime.invoke(
          projectRequest(runtime, {
            scope: { type: "project", environmentId, projectId: otherProjectId },
          }),
          principal,
        )).value,
      ).toEqual({ text: "owned by the second project", revision: 1 });
    }).pipe(Effect.scoped),
  );

  it.effect(
    "rejects a foreign-environment or unknown-project scope before entering a handler",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        const { runtime, projects } = yield* buildProjectRuntime([
          { ...readProjectNote, handle: () => Effect.sync(() => (calls++, "unexpected")) },
        ]);
        yield* seed(projects);
        for (const scope of [
          {
            type: "project" as const,
            environmentId: EnvironmentId.make("environment:other"),
            projectId,
          },
          { type: "project" as const, environmentId, projectId: ProjectId.make("project:missing") },
        ]) {
          expect(
            yield* runtime.invoke(projectRequest(runtime, { scope }), principal).pipe(Effect.flip),
          ).toMatchObject({ code: "invalid-scope" });
        }
        expect(calls).toBe(0);
      }).pipe(Effect.scoped),
  );

  it.effect("refuses a scope that does not match the operation's declaration", () =>
    Effect.gen(function* () {
      let projectCalls = 0;
      let threadCalls = 0;
      const bothRelease: FeaturePluginRelease = {
        ...projectRelease,
        operations: [
          projectRead,
          { localId: definition.localId, version: "1", scope: "thread", access: "read" },
        ],
      };
      const { runtime, projects } = yield* buildProjectRuntime(
        [
          {
            ...readProjectNote,
            handle: () =>
              Effect.sync(() => {
                projectCalls++;
                return { text: "", revision: 0 };
              }),
          },
          {
            ...readContext,
            handle: () =>
              Effect.sync(() => {
                threadCalls++;
                return { title: "", project: "", echo: "", sessionId: "" };
              }),
          },
        ],
        bothRelease,
      );
      yield* seed(projects);
      expect(
        yield* runtime
          .invoke(
            projectRequest(runtime, { scope: { environmentId, projectId, threadId } }),
            principal,
          )
          .pipe(Effect.flip),
      ).toMatchObject({ code: "invalid-scope" });
      expect(
        yield* runtime
          .invoke(
            projectRequest(runtime, {
              operationId: definition.localId,
              operationVersion: definition.version,
              scope: { type: "project", environmentId, projectId },
            }),
            principal,
          )
          .pipe(Effect.flip),
      ).toMatchObject({ code: "invalid-scope" });
      expect(projectCalls).toBe(0);
      expect(threadCalls).toBe(0);
    }).pipe(Effect.scoped),
  );
});
