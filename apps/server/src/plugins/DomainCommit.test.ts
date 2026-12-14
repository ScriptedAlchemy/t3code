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
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type PluginCommandInput,
} from "@t3tools/contracts";
import {
  implementValidatedFeatureDomainCommand,
  defineFeatureDomainCommand,
  defineFeatureTask,
  FeatureTaskContext,
  validateFeatureDomainImplementation,
  type FeatureDomainCommandHandler,
  type FeatureDomainDecisionInput,
  type FeatureDomainImplementation,
  type FeatureDomainPlan,
  type FeatureDomainSnapshot,
  type FeatureDomainValidationInput,
  type FeatureTaskClaim,
} from "@t3tools/plugin-api/feature-domain";
import {
  FeatureProjectStorageError,
  FeatureProjectStorageWriter,
} from "@t3tools/plugin-api/feature-project-storage";
import type { FeaturePluginRelease } from "@t3tools/plugin-api/feature-release";
import {
  defineFeatureService,
  FeatureServiceInvocation,
  implementFeatureService,
  resolveFeatureService,
} from "@t3tools/plugin-api/feature-services";
import { featureHostCompatibility } from "@t3tools/plugin-api/feature-sharing";
import * as Array from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DomainCommit from "./DomainCommit.ts";
import * as DomainRegistry from "./DomainRegistry.ts";
import * as DomainPlanner from "./DomainPlanner.ts";
import * as DomainStore from "./DomainStore.ts";
import * as TaskRegistry from "./TaskRegistry.ts";
import * as FeatureRuntime from "./FeatureRuntime.ts";
import * as FeatureProjectWorkers from "./FeatureProjectWorkers.ts";
import * as FeatureStateStore from "./FeatureStateStore.ts";
import * as FeatureProjectStorageStore from "./FeatureProjectStorageStore.ts";

const environmentId = EnvironmentId.make("environment:domain-commands");
const projectId = ProjectId.make("project:domain-commands");
const otherProjectId = ProjectId.make("project:domain-other");
const threadId = ThreadId.make("thread:domain-commands");
const relatedThreadId = ThreadId.make("thread:domain-related");
const otherThreadId = ThreadId.make("thread:domain-other-project");
const pluginId = "example/domain";
const domainId = "counter";
const generation = "domain-generation-1";
const scope = { environmentId, projectId, threadId };
const principal = {
  sessionId: "session:domain-operator",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};
const validationPrincipal = {
  ...principal,
  scopes: [...principal.scopes, AuthFilesystemReadScope],
};
const now = DateTime.makeUnsafe("2026-11-30T00:00:00.000Z");
const Counter = Schema.Struct({ count: Schema.Int });
const CommandInput = Schema.Struct({
  text: Schema.String,
  targetThreadId: ThreadId,
  taskKey: Schema.String,
  metadata: Schema.Struct({ note: Schema.String }),
  cancelKey: Schema.optionalKey(Schema.String),
});
const decodeCounter = Schema.decodeUnknownSync(Counter);
const taskDeclaration = {
  localId: "maintain",
  version: 1,
  lane: "maintenance",
  recovery: "replay-safe",
  maxAttempts: 3,
  timeoutMs: 5_000,
  retryDelayMs: 0,
} as const;

function domain(
  onDecision: (input: FeatureDomainDecisionInput<typeof CommandInput.Type>) => void = () => {},
  extraCommands: Record<string, () => Result.Result<FeatureDomainPlan, never>> = {},
): Omit<FeatureDomainImplementation, "commands"> & {
  readonly commands: ReadonlyArray<FeatureDomainCommandHandler>;
} {
  return {
    declaration: {
      localId: domainId,
      stateVersion: 1,
      commands: [
        { localId: "record", version: "1" },
        ...Object.keys(extraCommands).map((localId) => ({ localId, version: "1" })),
      ],
      events: [{ localId: "recorded", version: 1 }],
      tasks: [taskDeclaration],
    },
    state: Counter,
    initialState: { count: 0 },
    commands: [
      defineFeatureDomainCommand({
        localId: "record",
        version: "1",
        input: CommandInput,
        output: Counter,
        error: Schema.Never,
        decide: (input) => {
          onDecision(input);
          const count = decodeCounter(input.snapshot.state).count + 1;
          return Result.succeed({
            state: { count },
            events: [{ localId: "recorded", version: 1, payload: { count } }],
            intents: [
              { type: "notice.publish", text: input.command.text },
              {
                type: "relation.put",
                localId: "related",
                targetThreadId: input.command.targetThreadId,
              },
              ...(input.command.cancelKey === undefined
                ? []
                : [{ type: "work.cancel" as const, key: input.command.cancelKey }]),
            ],
            jobs: [
              {
                localId: taskDeclaration.localId,
                version: taskDeclaration.version,
                key: input.command.taskKey,
                serializationKey: "counter-maintenance",
                payload: { text: input.command.text },
              },
            ],
            result: { count },
          } satisfies FeatureDomainPlan);
        },
      }),
      ...Object.entries(extraCommands).map(([localId, decide]) =>
        defineFeatureDomainCommand({
          localId,
          version: "1",
          input: Schema.Struct({}),
          output: Counter,
          error: Schema.Never,
          decide,
        }),
      ),
    ],
    events: [{ localId: "recorded", version: 1, payload: Counter }],
    tasks: [
      defineFeatureTask({
        ...taskDeclaration,
        payload: Schema.Struct({ text: Schema.String }),
        error: Schema.Never,
        run: () => Effect.die("The command fixture does not run its queued task"),
      }),
    ],
  };
}

function validatedDomain(
  validate: (
    input: FeatureDomainValidationInput<typeof CommandInput.Type>,
  ) => Effect.Effect<void, "conflict" | "unavailable">,
  original = domain(),
) {
  const command = implementValidatedFeatureDomainCommand(
    {
      ...original.commands[0]!,
      input: Schema.Struct({ ...CommandInput.fields, text: Schema.Trim }),
    },
    validate,
    original.commands[0]!.decide,
  );
  return validateFeatureDomainImplementation(
    { ...original, commands: [command, ...original.commands.slice(1)] },
    original.declaration,
  );
}

const bindValidationStorage = (
  storage: FeatureProjectStorageStore.FeatureProjectStorageStore["Service"],
  owner = pluginId,
  collectionId = "facts",
) =>
  storage.bind({
    pluginId: owner,
    environmentId,
    isCurrent: () => true,
    collections: [
      {
        declaration: {
          localId: collectionId,
          schemaVersion: 1,
          minimumReaderVersion: 1,
          migrations: [],
        },
        schema: Counter,
        migrations: [],
      },
    ],
  });

const putValidationRecord = (
  binding: FeatureProjectStorageStore.ProjectStorageBinding,
  owner: string,
  project: ProjectId,
  count: number,
  collectionId = "facts",
) => {
  const task = {
    taskId: "test-storage-writer",
    commandId: "test-storage-write",
    projectId: project,
    isCurrent: Effect.succeed(true),
  };
  return binding.writer
    .commit(collectionId, {
      mutationId: "put",
      expectedRevision: 0,
      changes: [{ type: "put", key: "entry", value: { count } }],
    })
    .pipe(
      Effect.provideService(FeatureProjectStorageStore.ProjectStorageTask, task),
      Effect.provideService(FeatureServiceInvocation, {
        scope: { type: "project", projectId: project, environmentId },
        principal: { taskId: task.taskId, commandId: task.commandId },
        pluginId: owner,
        consumerPluginId: owner,
      }),
    );
};

function thread(id: ThreadId, ownerProject = projectId): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId: ownerProject,
    title: String(id),
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
  };
}

const seedThreads = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  for (const owner of [projectId, otherProjectId]) {
    const commandId = CommandId.make(`create:${owner}`);
    yield* sink.commitProjectCommand({
      commandId,
      projectId: owner,
      commandType: "project.create",
      acceptedAt: now,
      event: {
        eventId: EventId.make(`created:${owner}`),
        aggregateKind: "project",
        aggregateId: owner,
        commandId,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        occurredAt: DateTime.formatIso(now),
        type: "project.created",
        payload: {
          projectId: owner,
          title: String(owner),
          workspaceRoot: `/workspace/${owner}`,
          defaultModelSelection: null,
          scripts: [],
          createdAt: DateTime.formatIso(now),
          updatedAt: DateTime.formatIso(now),
        },
      },
    });
  }
  yield* sink.write({
    events: [thread(threadId), thread(relatedThreadId), thread(otherThreadId, otherProjectId)].map(
      (payload) => ({
        id: EventId.make(`created:${payload.id}`),
        type: "thread.created" as const,
        threadId: payload.id,
        occurredAt: now,
        payload,
      }),
    ),
  });
});

function testLayer(
  options: {
    readonly filename?: string;
    readonly wrapOutbox?: (
      outbox: EffectOutbox.EffectOutboxV2["Service"],
    ) => EffectOutbox.EffectOutboxV2["Service"];
    readonly wrapStore?: (
      store: DomainStore.DomainStore["Service"],
    ) => DomainStore.DomainStore["Service"];
    readonly wrapSink?: (
      sink: EventSink.EventSinkV2["Service"],
    ) => EventSink.EventSinkV2["Service"];
  } = {},
) {
  const database =
    options.filename === undefined
      ? SqlitePersistence.layerMemory
      : SqlitePersistence.layerFromPath(options.filename).pipe(Layer.provide(NodeServices.layer));
  const outbox =
    options.wrapOutbox === undefined
      ? EffectOutbox.layer
      : Layer.effect(
          EffectOutbox.EffectOutboxV2,
          Effect.map(EffectOutbox.EffectOutboxV2, options.wrapOutbox),
        ).pipe(Layer.provide(EffectOutbox.layer));
  const domainStore =
    options.wrapStore === undefined
      ? DomainStore.layer
      : Layer.effect(
          DomainStore.DomainStore,
          Effect.map(DomainStore.DomainStore, options.wrapStore),
        ).pipe(Layer.provide(DomainStore.layer));
  const stores = Layer.mergeAll(
    domainStore,
    outbox,
    CommandReceiptStore.layer,
    EventStore.layer,
    ProjectStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ThreadViewers.layer,
    TurnItemPositionStore.layer,
  ).pipe(Layer.provideMerge(database));
  const infrastructure = Layer.mergeAll(
    stores,
    FeatureProjectStorageStore.layer.pipe(Layer.provide(stores)),
    (options.wrapSink === undefined
      ? EventSink.layerFromStoresWithDomains
      : Layer.effect(
          EventSink.EventSinkV2,
          Effect.map(EventSink.EventSinkV2, options.wrapSink),
        ).pipe(Layer.provide(EventSink.layerFromStoresWithDomains))
    ).pipe(Layer.provide(stores)),
    DomainRegistry.layer,
    TaskRegistry.layer,
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  );
  return DomainCommit.layer.pipe(Layer.provideMerge(infrastructure));
}

const register = (
  implementation: FeatureDomainImplementation = domain(),
  selectedGeneration = generation,
  releaseId = "domain-v1",
) =>
  DomainRegistry.DomainRegistry.pipe(
    Effect.flatMap((registry) =>
      registry.register({
        pluginId,
        releaseId,
        generation: selectedGeneration,
        domain: implementation,
      }),
    ),
  );

function command(
  id: string,
  input: Partial<typeof CommandInput.Type> = {},
  patch: Partial<PluginCommandInput> = {},
): PluginCommandInput {
  return {
    pluginId,
    releaseId: "domain-v1",
    generation,
    domainId,
    commandName: "record",
    commandVersion: "1",
    commandId: CommandId.make(id),
    requestId: `request:${id}`,
    scope,
    input: {
      text: `Notice ${id}`,
      targetThreadId: relatedThreadId,
      taskKey: id,
      metadata: { note: "original input" },
      ...input,
    },
    ...patch,
  };
}

const readOutcome = Effect.fn("DomainCommitTest.readOutcome")(function* (...commandIds: string[]) {
  const commits = yield* DomainCommit.DomainCommit;
  const domainStore = yield* DomainStore.DomainStore;
  const eventStore = yield* EventStore.EventStoreV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  return {
    snapshot: yield* domainStore.inspect({ pluginId, domainId, scope }),
    observations: yield* commits.readCommitted({ pluginId, domainId, scope }),
    events: yield* eventStore.read().pipe(Stream.runCollect),
    timeline: yield* projection.getTimelinePage(threadId, { view: "activity", limit: 100 }),
    commands: yield* Effect.forEach(commandIds, (id) =>
      Effect.gen(function* () {
        return {
          receipt: yield* domainStore.receipt(pluginId, domainId, id),
          jobs: yield* outbox.listByCommandId(CommandId.make(id)),
        };
      }),
    ),
  };
});

const persistedRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    aggregates:
      yield* sql`SELECT * FROM plugin_domain_aggregates ORDER BY plugin_id, domain_id, thread_id`,
    receipts:
      yield* sql`SELECT * FROM plugin_domain_commands ORDER BY plugin_id, domain_id, command_id`,
    observations: yield* sql`SELECT * FROM plugin_domain_events ORDER BY cursor`,
    relations:
      yield* sql`SELECT * FROM plugin_domain_relations ORDER BY plugin_id, domain_id, thread_id, local_id`,
    revisions: yield* sql`SELECT * FROM plugin_domain_core_revisions ORDER BY thread_id`,
    outbox: yield* sql`SELECT * FROM orchestration_v2_effect_outbox ORDER BY effect_id`,
    events: yield* sql`SELECT * FROM orchestration_events ORDER BY sequence`,
    items: yield* sql`SELECT * FROM orchestration_v2_projection_turn_items ORDER BY turn_item_id`,
    positions:
      yield* sql`SELECT * FROM orchestration_v2_turn_item_positions ORDER BY thread_id, turn_item_id`,
  };
});

const readRoutingOutcome = Effect.fn("DomainCommitTest.readRoutingOutcome")(function* (
  commandId: CommandId,
) {
  return { outcome: yield* readOutcome(commandId), rows: yield* persistedRows };
});

const claimTask = (workerId = "domain-worker") =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const registry = yield* TaskRegistry.TaskRegistry;
    const claimed = yield* outbox.claimNext({ workerId, pluginTasks: registry.available() });
    const task = Option.getOrThrow(claimed);
    if (task.request.type !== "plugin.task" || task.pluginTaskGeneration === undefined) {
      return yield* Effect.die("The fixture expected an admitted plugin task");
    }
    const claim: FeatureTaskClaim = {
      taskId: task.id,
      commandId: task.commandId,
      workerId,
      attempt: task.attemptCount,
      pluginId: task.request.pluginId,
      domainId: task.request.domainId,
      scope: task.request.scope,
      generation: task.pluginTaskGeneration,
    };
    return claim;
  });

function completionPlan(snapshot: FeatureDomainSnapshot, text: string): FeatureDomainPlan {
  const count = decodeCounter(snapshot.state).count + 1;
  return {
    state: { count },
    events: [{ localId: "recorded", version: 1, payload: { count } }],
    intents: [{ type: "notice.publish", text }],
    jobs: [],
    result: { count },
  };
}

describe("domain command transactions", () => {
  it.effect("validates a new scoped command and replays a receipt after the worker is gone", () =>
    Effect.gen(function* () {
      const commits = yield* DomainCommit.DomainCommit;
      const registry = yield* DomainRegistry.DomainRegistry;
      const store = yield* DomainStore.DomainStore;
      const sink = yield* EventSink.EventSinkV2;
      const pluginScope = yield* Scope.fork(yield* Effect.scope);
      const expectedWorktree = "/workspace/command-worktree";
      let leakedQuery: FeatureDomainValidationInput["queryProjectWorker"] | undefined;
      let queries = 0;
      let workerAvailable = false;
      const implementation = validatedDomain(({ command, queryProjectWorker }) =>
        Effect.gen(function* () {
          leakedQuery = queryProjectWorker;
          const matches = yield* queryProjectWorker("index", "facts", command.text);
          if (matches !== true) return yield* Effect.fail("conflict" as const);
        }),
      );
      const query: FeatureProjectWorkers.QueryWorker = (
        project,
        worktree,
        worker,
        resource,
        data,
      ) =>
        Effect.sync(() => {
          queries++;
          expect([project, worktree, worker, resource]).toEqual([
            projectId,
            expectedWorktree,
            "index",
            "facts",
          ]);
          return data === "accepted";
        });
      yield* registry
        .register({
          pluginId,
          releaseId: "domain-v1",
          generation,
          domain: implementation,
          getQueryWorker: () => (workerAvailable ? query : undefined),
        })
        .pipe(Scope.provide(pluginScope));
      yield* seedThreads;
      yield* sink.write({
        events: [
          {
            id: EventId.make("validated-worktree"),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: now,
            payload: { ...thread(threadId), worktreePath: expectedWorktree },
          },
        ],
      });
      const request = command("validated-record", { text: " accepted " });
      for (const scopes of [
        principal.scopes,
        [AuthOrchestrationOperateScope, AuthFilesystemReadScope],
      ]) {
        expect(
          (yield* commits.execute(request, { ...principal, scopes }).pipe(Effect.flip)).code,
        ).toBe("forbidden");
      }
      expect((yield* commits.execute(request, validationPrincipal).pipe(Effect.flip)).code).toBe(
        "unavailable",
      );
      expect(queries).toBe(0);
      workerAvailable = true;
      const refused = yield* commits
        .execute(command("validated-refusal"), validationPrincipal)
        .pipe(Effect.flip);
      expect(refused).toMatchObject({ code: "conflict", retryable: true });
      expect(yield* store.receipt(pluginId, domainId, "validated-refusal")).toBeNull();
      expect(yield* commits.execute(request, validationPrincipal)).toMatchObject({
        revision: 1,
        value: { count: 1 },
        replayed: false,
      });
      expect(yield* leakedQuery!("index", "facts", "accepted").pipe(Effect.flip)).toBe(
        "unavailable",
      );
      yield* Scope.close(pluginScope, Exit.void);
      expect(yield* commits.execute(request, principal)).toMatchObject({
        revision: 1,
        value: { count: 1 },
        replayed: true,
      });
      expect(queries).toBe(2);
    }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );

  it.effect("validates again after a concurrent command advances the domain revision", () =>
    Effect.gen(function* () {
      const commits = yield* DomainCommit.DomainCommit;
      const registry = yield* DomainRegistry.DomainRegistry;
      const store = yield* DomainStore.DomainStore;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let reads = 0;
      yield* registry.register({
        pluginId,
        releaseId: "domain-v1",
        generation,
        domain: validatedDomain(
          ({ command, queryProjectWorker }) =>
            Effect.gen(function* () {
              if (!(yield* queryProjectWorker("index", "facts", command.text)))
                return yield* Effect.fail("conflict" as const);
            }),
          domain(() => {}, {
            advance: () =>
              Result.succeed({
                state: { count: 1 },
                events: [],
                intents: [],
                jobs: [],
                result: { count: 1 },
              }),
          }),
        ),
        getQueryWorker: () => (_project, _worktree, _worker, _resource, data) =>
          Effect.gen(function* () {
            if (data !== "slow") return true;
            reads++;
            if (reads > 1) return false;
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
            return true;
          }),
      });
      yield* seedThreads;
      const racing = yield* commits
        .execute(command("racing-validation", { text: "slow" }), validationPrincipal)
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Deferred.await(started);
      yield* commits.execute(
        command("concurrent-write", {}, { commandName: "advance", input: {} }),
        principal,
      );
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(racing)).toMatchObject({ code: "conflict", retryable: true });
      expect(reads).toBe(2);
      expect(yield* store.receipt(pluginId, domainId, "racing-validation")).toBeNull();
      expect(yield* commits.snapshot({ pluginId, domainId, scope })).toMatchObject({ revision: 1 });
    }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );

  it.effect(
    "settles a project record validation against the exact project and replays its receipt",
    () =>
      Effect.gen(function* () {
        yield* seedThreads;
        const commits = yield* DomainCommit.DomainCommit;
        const registry = yield* DomainRegistry.DomainRegistry;
        const storage = yield* FeatureProjectStorageStore.FeatureProjectStorageStore;
        const binding = bindValidationStorage(storage);
        const otherPlugin = "example/other";
        yield* putValidationRecord(binding, pluginId, otherProjectId, 20);
        yield* putValidationRecord(
          bindValidationStorage(storage, otherPlugin),
          otherPlugin,
          projectId,
          30,
        );
        yield* putValidationRecord(binding, pluginId, projectId, 10);
        const pluginScope = yield* Scope.fork(yield* Effect.scope);
        let savedRead: FeatureDomainValidationInput["readProjectRecord"];
        let validations = 0;
        yield* registry
          .register({
            pluginId,
            domain: validatedDomain(({ readProjectRecord }) =>
              Effect.gen(function* () {
                savedRead = readProjectRecord;
                validations++;
                const value = yield* readProjectRecord!("facts", "entry");
                expect(value).toEqual({
                  revision: 1,
                  record: { key: "entry", schemaVersion: 1, value: { count: 10 } },
                });
                expect(yield* Effect.serviceOption(FeatureServiceInvocation)).toEqual(
                  Option.none(),
                );
              }),
            ),
            projectStorage: binding,
            releaseId: "domain-v1",
            generation,
          })
          .pipe(Scope.provide(pluginScope));
        const request = command("validated-project-read");
        expect(yield* commits.execute(request, validationPrincipal)).toMatchObject({
          revision: 1,
          value: { count: 1 },
          replayed: false,
        });
        expect(yield* savedRead!("facts", "entry").pipe(Effect.flip)).toBe("unavailable");
        yield* Scope.close(pluginScope, Exit.void);
        expect(yield* commits.execute(request, principal)).toMatchObject({
          revision: 1,
          value: { count: 1 },
          replayed: true,
        });
        expect(validations).toBe(1);
      }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );

  it.effect.each(["undeclared", "invalid-key", "read-limit"] as const)(
    "refuses a validated command after a project read fails with %s",
    (reason) =>
      Effect.gen(function* () {
        yield* seedThreads;
        const commits = yield* DomainCommit.DomainCommit;
        const registry = yield* DomainRegistry.DomainRegistry;
        const storage = yield* FeatureProjectStorageStore.FeatureProjectStorageStore;
        const store = yield* DomainStore.DomainStore;
        const otherPlugin = "example/other";
        yield* putValidationRecord(
          bindValidationStorage(storage, otherPlugin, "private"),
          otherPlugin,
          projectId,
          30,
          "private",
        );
        yield* registry.register({
          pluginId,
          domain: validatedDomain(({ readProjectRecord }) =>
            Effect.gen(function* () {
              if (reason === "read-limit") {
                for (let i = 0; i < 16; i++) yield* readProjectRecord!("facts", "entry");
              }
              const failed = yield* readProjectRecord!(
                reason === "undeclared" ? "private" : "facts",
                reason === "invalid-key" ? "" : "entry",
              ).pipe(Effect.result);
              expect(failed).toEqual(Result.fail("unavailable"));
            }),
          ),
          projectStorage: bindValidationStorage(storage),
          releaseId: "domain-v1",
          generation,
        });
        expect(
          yield* commits
            .execute(command("unavailable-record"), validationPrincipal)
            .pipe(Effect.flip),
        ).toMatchObject({ code: "unavailable", retryable: false });
        expect(yield* store.receipt(pluginId, domainId, "unavailable-record")).toBeNull();
      }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );

  it.effect(
    "revalidates a missing project record when a concurrent write lands before settlement",
    () =>
      Effect.gen(function* () {
        const settling = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          yield* seedThreads;
          const commits = yield* DomainCommit.DomainCommit;
          const registry = yield* DomainRegistry.DomainRegistry;
          const storage = yield* FeatureProjectStorageStore.FeatureProjectStorageStore;
          const binding = bindValidationStorage(storage);
          const observed: unknown[] = [];
          yield* registry.register({
            pluginId,
            domain: validatedDomain(({ readProjectRecord }) =>
              Effect.gen(function* () {
                const value = yield* readProjectRecord!("facts", "entry");
                observed.push(value);
                if (value.record !== null) return yield* Effect.fail("conflict" as const);
              }),
            ),
            projectStorage: binding,
            releaseId: "domain-v1",
            generation,
          });
          const request = command("racing-project-read");
          const racing = yield* commits
            .execute(request, validationPrincipal)
            .pipe(Effect.forkScoped);
          yield* Deferred.await(settling);
          yield* putValidationRecord(binding, pluginId, projectId, 12);
          yield* Deferred.succeed(release, undefined);
          expect(yield* Fiber.join(racing).pipe(Effect.flip)).toMatchObject({
            code: "conflict",
            retryable: true,
          });
          expect(observed).toEqual([
            { revision: 0, record: null },
            { revision: 1, record: { key: "entry", schemaVersion: 1, value: { count: 12 } } },
          ]);
          const store = yield* DomainStore.DomainStore;
          expect(yield* store.receipt(pluginId, domainId, request.commandId)).toBeNull();
          expect(yield* commits.snapshot({ pluginId, domainId, scope })).toMatchObject({
            revision: 0,
          });
        }).pipe(
          Effect.provide(
            testLayer({
              wrapSink: (sink) => ({
                ...sink,
                commitFeatureCommand: (input) =>
                  Deferred.succeed(settling, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.andThen(sink.commitFeatureCommand(input)),
                  ),
              }),
            }),
          ),
          Effect.scoped,
        );
      }),
  );

  it.effect.each([
    "project-root",
    "project-archive",
    "project-before-commit",
    "project-record-worktree",
    "thread-worktree",
    "thread-delete",
    "disabled",
    "unloaded",
    "deadline",
  ] as const)("refuses an in-flight validated command after %s changes", (change) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const commits = yield* DomainCommit.DomainCommit;
        const registry = yield* DomainRegistry.DomainRegistry;
        const sink = yield* EventSink.EventSinkV2;
        const store = yield* DomainStore.DomainStore;
        const pluginScope = yield* Scope.fork(yield* Effect.scope);
        const storage = yield* FeatureProjectStorageStore.FeatureProjectStorageStore;
        const binding = bindValidationStorage(storage);
        const holdResult = Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        let admitted = true;
        let delivered = false;
        const implementation = validatedDomain(({ queryProjectWorker, readProjectRecord }) =>
          Effect.gen(function* () {
            if (change === "project-record-worktree") {
              yield* readProjectRecord!("facts", "entry");
            } else {
              yield* queryProjectWorker("index", "facts", "lookup");
            }
            delivered = true;
          }),
        );
        yield* registry
          .register({
            pluginId,
            releaseId: "domain-v1",
            generation,
            domain: implementation,
            isAdmitted: () => admitted,
            projectStorage: {
              ...binding,
              reader: {
                ...binding.reader,
                read: (collectionId, key) =>
                  binding.reader.read(collectionId, key).pipe(Effect.tap(() => holdResult)),
              },
            },
            getQueryWorker: () => () =>
              change === "project-before-commit"
                ? Effect.succeed(true)
                : holdResult.pipe(Effect.as(true)),
          })
          .pipe(Scope.provide(pluginScope));
        yield* seedThreads;
        const running = yield* commits
          .execute(command("changed-scope", {}, { deadlineMs: 100 }), validationPrincipal)
          .pipe(Effect.flip, Effect.forkScoped);
        yield* Deferred.await(started);
        if (
          change === "project-root" ||
          change === "project-archive" ||
          change === "project-before-commit"
        ) {
          const commandId = CommandId.make(change);
          const time = DateTime.formatIso(now);
          yield* sink.commitProjectCommand({
            commandId,
            projectId,
            commandType: "project.meta.update",
            acceptedAt: now,
            event: {
              eventId: EventId.make(change),
              aggregateKind: "project",
              aggregateId: projectId,
              commandId,
              causationEventId: null,
              correlationId: null,
              metadata: {},
              occurredAt: time,
              type: "project.meta-updated",
              payload: {
                projectId,
                updatedAt: time,
                ...(change === "project-archive"
                  ? { archivedAt: time }
                  : { workspaceRoot: "/moved/project" }),
              },
            },
          });
        } else if (change === "disabled") {
          admitted = false;
        } else if (change === "unloaded") {
          yield* Scope.close(pluginScope, Exit.void);
        } else if (change === "deadline") {
          yield* TestClock.adjust("100 millis");
        } else {
          yield* sink.write({
            events: [
              {
                id: EventId.make(change),
                threadId,
                occurredAt: now,
                type: change === "thread-delete" ? "thread.deleted" : "thread.metadata-updated",
                payload: {
                  ...thread(threadId),
                  ...(change === "thread-delete"
                    ? { deletedAt: now }
                    : { worktreePath: "/moved/worktree" }),
                },
              },
            ],
          });
        }
        yield* Deferred.succeed(release, undefined);
        expect((yield* Fiber.join(running)).code).toBe(
          change === "deadline" ? "deadline" : "unavailable",
        );
        expect(delivered).toBe(change === "project-before-commit");
        expect(yield* store.receipt(pluginId, domainId, "changed-scope")).toBeNull();
      }).pipe(
        Effect.provide(
          testLayer(
            change === "project-before-commit"
              ? {
                  wrapSink: (sink) => ({
                    ...sink,
                    commitFeatureCommand: (input) =>
                      Deferred.succeed(started, undefined).pipe(
                        Effect.andThen(Deferred.await(release)),
                        Effect.andThen(sink.commitFeatureCommand(input)),
                      ),
                  }),
                }
              : {},
          ),
        ),
        Effect.scoped,
      );
    }),
  );

  it.effect(
    "settles a task against one unchanged record and refuses a replaced or missing row",
    () =>
      Effect.gen(function* () {
        yield* seedThreads;
        const store = yield* FeatureProjectStorageStore.FeatureProjectStorageStore;
        const binding = store.bind({
          pluginId,
          environmentId,
          isCurrent: () => true,
          collections: [
            {
              declaration: {
                localId: "runs",
                schemaVersion: 1,
                minimumReaderVersion: 1,
                migrations: [],
              },
              schema: Counter,
              migrations: [],
            },
          ],
        });
        const sql = yield* SqlClient.SqlClient;
        const prepare = (
          id: string,
          expectedRevision: number,
          key: string,
          count: number,
          previous?: number,
        ) =>
          binding.compileWrites(
            [
              {
                collectionId: "runs",
                mutationId: id,
                expectedRevision,
                changes: [{ type: "put", key, value: { count } }],
                ...(previous !== undefined && {
                  expectedRecord: { key, schemaVersion: 1, value: { count: previous } },
                }),
              },
            ],
            { scope, commandId: id, source: { type: "task", taskId: id }, isCurrent: () => true },
          );
        yield* sql.withTransaction(prepare("reserve", 0, "first", 1));
        const publish = prepare("publish", 1, "first", 2, 1);
        yield* sql.withTransaction(prepare("other", 1, "second", 1));
        yield* sql.withTransaction(publish);
        yield* sql.withTransaction(publish);
        for (const refused of [
          prepare("replaced", 1, "first", 3, 1),
          prepare("missing", 1, "absent", 3, 1),
          prepare("wrong", 3, "first", 3, 1),
          prepare("future", 4, "first", 3, 2),
          prepare("collection", 1, "first", 3),
        ]) {
          const failure = yield* sql.withTransaction(refused).pipe(Effect.flip);
          expect(failure).toMatchObject({ reason: "conflict" });
        }
        expect(yield* sql`SELECT revision FROM plugin_project_collections`).toEqual([
          { revision: 3 },
        ]);
        expect(
          yield* sql`SELECT value_json FROM plugin_project_records WHERE record_key = 'first'`,
        ).toEqual([{ value_json: '{"count":2}' }]);
      }).pipe(Effect.provide(testLayer())),
  );

  it.effect(
    "commits project collections with the domain receipt and rolls every write back on a later conflict",
    () =>
      Effect.gen(function* () {
        yield* seedThreads;
        const storage = yield* FeatureProjectStorageStore.FeatureProjectStorageStore;
        const binding = storage.bind({
          pluginId,
          environmentId,
          isCurrent: () => true,
          collections: ["first", "second"].map((localId) => ({
            declaration: { localId, schemaVersion: 1, minimumReaderVersion: 1, migrations: [] },
            schema: Counter,
            migrations: [],
          })),
        });
        const registry = yield* DomainRegistry.DomainRegistry;
        const implementation = domain();
        yield* registry.register({
          pluginId,
          releaseId: "domain-v1",
          generation,
          projectStorage: binding,
          domain: {
            ...implementation,
            declaration: {
              ...implementation.declaration,
              commands: [{ localId: "project-write", version: "1" }],
            },
            commands: [
              defineFeatureDomainCommand({
                localId: "project-write",
                version: "1",
                input: Schema.Struct({ first: Schema.Int, second: Schema.Int }),
                output: Counter,
                error: Schema.Never,
                decide: ({ command, snapshot }) => {
                  const count = decodeCounter(snapshot.state).count + 1;
                  return Result.succeed({
                    state: { count },
                    events: [{ localId: "recorded", version: 1, payload: { count } }],
                    jobs: [],
                    intents: [],
                    result: { count },
                    projectWrites: [
                      {
                        collectionId: "first",
                        mutationId: "save",
                        expectedRevision: command.first,
                        changes: [{ type: "put", key: "value", value: { count } }],
                      },
                      {
                        collectionId: "second",
                        mutationId: "save",
                        expectedRevision: command.second,
                        changes: [{ type: "put", key: "value", value: { count } }],
                      },
                    ],
                  });
                },
              }),
            ],
          },
        });
        const commits = yield* DomainCommit.DomainCommit;
        const write = (id: string, first: number, second: number) =>
          commits.execute(
            command(
              id,
              {},
              {
                commandName: "project-write",
                input: { first, second },
              },
            ),
            principal,
          );
        yield* write("project-initial", 0, 0);
        const failed = yield* write("project-conflict", 1, 0).pipe(Effect.result);
        expect(Result.isFailure(failed) && failed.failure.code).toBe("conflict");
        const store = yield* DomainStore.DomainStore;
        expect(yield* store.receipt(pluginId, domainId, "project-conflict")).toBeNull();
        expect((yield* commits.snapshot({ pluginId, domainId, scope })).state).toEqual({
          count: 1,
        });
        const sql = yield* SqlClient.SqlClient;
        expect(
          yield* sql`SELECT collection_id, revision, value_json FROM plugin_project_records
        JOIN plugin_project_collections USING (plugin_id, collection_id, project_id) ORDER BY collection_id`,
        ).toEqual([
          { collection_id: "first", revision: 1, value_json: '{"count":1}' },
          { collection_id: "second", revision: 1, value_json: '{"count":1}' },
        ]);
        expect(yield* sql`SELECT DISTINCT actor_session_id FROM plugin_project_commits`).toEqual([
          { actor_session_id: principal.sessionId },
        ]);
        expect((yield* write("project-conflict", 1, 1)).value).toEqual({ count: 2 });
        expect((yield* write("project-conflict", 1, 1)).replayed).toBe(true);
        const failedDomain = yield* write("project-domain-failure", 2, 2).pipe(Effect.result);
        expect(Result.isFailure(failedDomain)).toBe(true);
        expect(yield* store.receipt(pluginId, domainId, "project-domain-failure")).toBeNull();
        expect((yield* commits.snapshot({ pluginId, domainId, scope })).state).toEqual({
          count: 2,
        });
        expect((yield* commits.readCommitted({ pluginId, domainId, scope })).length).toBe(2);
        expect(
          yield* sql`SELECT revision FROM plugin_project_collections ORDER BY collection_id`,
        ).toEqual([{ revision: 2 }, { revision: 2 }]);
      }).pipe(
        Effect.provide(
          testLayer({
            wrapStore: (store) => ({
              ...store,
              persist: (write, sequence) =>
                store.persist(write, sequence).pipe(
                  Effect.filterOrFail(
                    () => write.commandId !== "project-domain-failure",
                    () =>
                      new DomainStore.DomainError({
                        operation: "fixture-after-persist",
                        reason: "storage",
                      }),
                  ),
                ),
            }),
          }),
        ),
        Effect.scoped,
      ),
  );
  it.effect(
    "authorizes command tools, fences data-only plans, and replays only the caller's receipt",
    () => {
      let pauseCommit:
        | { readonly entered: Deferred.Deferred<void>; readonly resume: Deferred.Deferred<void> }
        | undefined;
      return Effect.gen(function* () {
        yield* seedThreads;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const commits = yield* DomainCommit.DomainCommit;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sink = yield* EventSink.EventSinkV2;
        let decisions = 0;
        const original = domain();
        const notes = {
          localId: "tool-notes",
          schemaVersion: 1,
          minimumReaderVersion: 1,
          migrations: [],
        } as const;
        const implementation: FeatureDomainImplementation = {
          ...original,
          commands: [
            defineFeatureDomainCommand({
              localId: "record",
              version: "1",
              input: Schema.Struct({
                amount: Schema.NumberFromString,
                effect: Schema.optionalKey(Schema.Literals(["intent", "task"])),
                projectRevision: Schema.optionalKey(Schema.Int),
              }),
              output: Schema.Struct({ count: Schema.Number, actor: Schema.String }),
              error: Schema.Never,
              decide: ({ command, snapshot, principal }) => {
                decisions++;
                const count = decodeCounter(snapshot.state).count + command.amount;
                return Result.succeed({
                  state: { count },
                  events: [{ localId: "recorded", version: 1, payload: { count } }],
                  intents:
                    command.effect === "intent"
                      ? [{ type: "notice.publish", text: "Recorded" }]
                      : [],
                  jobs:
                    command.effect === "task"
                      ? [
                          {
                            localId: taskDeclaration.localId,
                            version: taskDeclaration.version,
                            key: "recorded",
                            serializationKey: "counter",
                            payload: { text: "Recorded" },
                          },
                        ]
                      : [],
                  result: { count, actor: principal!.sessionId },
                  ...(command.projectRevision === undefined
                    ? {}
                    : {
                        projectWrites: [
                          {
                            collectionId: notes.localId,
                            mutationId: "save",
                            expectedRevision: command.projectRevision,
                            changes: [{ type: "put" as const, key: "current", value: { count } }],
                          },
                        ],
                      }),
                });
              },
            }),
          ],
        };
        const selected: FeaturePluginRelease = {
          format: 24,
          pluginId,
          releaseId: "domain-v1",
          ...featureHostCompatibility,
          operations: [],
          contributions: [],
          domains: [implementation.declaration],
          projectStorage: [notes],
          tools: Array.map(["data", "host"] as const, (effects) => ({
            localId: effects,
            access: "command" as const,
            domainId,
            commandId: "record",
            commandVersion: "1",
            effects,
            title: "Record count",
            description: "Record the supplied count.",
          })),
          artifacts: {
            node: { entry: "https://example.test/mf-manifest.json", expose: "./feature" },
          },
        };
        const runtimeLayer = FeatureRuntime.layerFromSelectionWithDomains(
          { format: 1, plugins: [{ enabled: true, release: selected }] },
          async () => ({
            featurePlugin: {
              ...selected,
              target: "node",
              activate: Effect.succeed([]),
              domains: [implementation],
              projectStorage: [{ declaration: notes, schema: Counter, migrations: [] }],
            },
          }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              SecureRandom.layerWebCrypto,
              Layer.mock(FeatureStateStore.FeatureStateStore)({ reserve: () => Effect.void }),
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const runtime = yield* FeatureRuntime.FeatureRuntime;
          expect(runtime.tools).toHaveLength(2);
          const dataTool = runtime.tools.find((tool) => tool.declaration.localId === "data")!;
          const hostTool = runtime.tools.find((tool) => tool.declaration.localId === "host")!;
          const mcp = yield* Layer.build(
            McpHttpServer.layerFeatureToolkit.pipe(
              McpHttpServer.withFeatureRuntime,
              Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
              Layer.provide(SecureRandom.layerWebCrypto),
              Layer.provide(
                Layer.mock(ThreadManagement.ThreadManagementService)({
                  getThreadShell: (id) => projections.getThreadShell(id).pipe(Effect.orDie),
                }),
              ),
            ),
          );
          const server = Context.get(mcp, McpServer.McpServer);
          const caller: McpInvocationContext.McpInvocationScope = {
            environmentId,
            capabilities: new Set(["orchestration"]),
            issuedAt: 0,
            requestNamespace: "command-tools",
            thread: undefined,
            client: { sessionId: "client:first", label: "Commands", access: "approval-required" },
          };
          const client = McpSchema.McpServerClient.of({
            clientId: 1,
            protocolVersion: "2025-06-18",
            clientCapabilities: {},
            clientInfo: { name: "command-tools", version: "1" },
            initializePayload: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "command-tools", version: "1" },
            },
            getClient: Effect.die("The command tool does not request client work"),
          });
          const call = (
            arguments_: Record<string, unknown>,
            invocation = caller,
            name = dataTool.name,
          ) =>
            server
              .callTool({
                name,
                arguments: {
                  threadId,
                  commandId: "remember-once",
                  input: { amount: "1" },
                  ...arguments_,
                },
              })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
                Effect.provideService(McpSchema.McpServerClient, client),
              );
          const body = (result: McpSchema.CallToolResult) => {
            const content = result.content[0];
            if (content?.type !== "text") throw new Error("Expected a command result");
            return JSON.parse(content.text);
          };
          const denied = yield* call(
            {},
            { ...caller, client: { ...caller.client!, access: "read-only" } },
          );
          expect(denied.isError).toBe(true);
          expect(decisions).toBe(0);
          expect((yield* call({}, { ...caller, capabilities: new Set() })).isError).toBe(true);
          const linked = yield* call(
            {},
            { ...caller, client: { ...caller.client!, linked: true } },
          ).pipe(Effect.flip);
          expect(linked).toBeInstanceOf(McpSchema.InvalidParams);
          expect(decisions).toBe(0);
          const first = yield* call({});
          expect(first.isError).not.toBe(true);
          expect(body(first)).toMatchObject({
            commandId: "remember-once",
            replayed: false,
            revision: 1,
            value: { count: 1, actor: "client:first" },
          });
          expect(body(yield* call({}))).toMatchObject({
            replayed: true,
            revision: 1,
            value: { count: 1 },
          });
          expect(decisions).toBe(1);
          expect(body(yield* call({ input: { amount: "2" } }))).toMatchObject({
            code: "command-conflict",
          });
          expect(body(yield* call({ commandId: "stale", expectedRevision: 0 }))).toMatchObject({
            code: "conflict",
          });
          for (const effect of ["intent", "task"]) {
            expect(
              body(yield* call({ commandId: effect, input: { amount: "1", effect } })),
            ).toMatchObject({ code: "forbidden" });
          }
          expect((yield* commits.snapshot({ pluginId, domainId, scope })).state).toEqual({
            count: 1,
          });
          expect(
            yield* outbox.listByCommandId(
              CommandId.make(
                DomainPlanner.stableId(
                  "mcp",
                  caller.client!.sessionId,
                  dataTool.name,
                  "data",
                  "task",
                ),
              ),
            ),
          ).toHaveLength(0);
          const other = { ...caller, client: { ...caller.client!, sessionId: "client:second" } };
          expect(body(yield* call({}, other))).toMatchObject({
            replayed: false,
            revision: 2,
            value: { count: 2, actor: "client:second" },
          });
          const beforeHost = decisions;
          expect(
            (yield* call({ input: { amount: "1", effect: "intent" } }, caller, hostTool.name))
              .isError,
          ).toBe(true);
          expect(decisions).toBe(beforeHost);
          const owner = {
            ...caller,
            client: { ...caller.client!, access: "full-access" as const },
          };
          expect(
            body(yield* call({ input: { amount: "1", effect: "intent" } }, owner, hostTool.name)),
          ).toMatchObject({ revision: 3, replayed: false });
          expect(
            (yield* projections.getThreadRecords(threadId, ["turnItems"])).turnItems,
          ).toMatchObject([{ type: "system_notice", message: "Recorded" }]);
          const entered = yield* Deferred.make<void>();
          const resume = yield* Deferred.make<void>();
          pauseCommit = { entered, resume };
          const beforePromotion = decisions;
          const racing = yield* call({
            commandId: "promoted-race",
            input: { amount: "1", projectRevision: 0 },
          }).pipe(Effect.forkScoped);
          yield* Deferred.await(entered);
          const current = yield* projections.findThread(threadId);
          yield* sink.write({
            events: [
              {
                id: EventId.make("command-tool-mode-change"),
                type: "thread.runtime-mode-updated",
                threadId,
                occurredAt: now,
                payload: { ...current!, runtimeMode: "full-access" },
              },
            ],
          });
          yield* Deferred.succeed(resume, undefined);
          expect(body(yield* Fiber.join(racing))).toMatchObject({
            code: "runtime_mode_escalation_denied",
          });
          expect(decisions).toBe(beforePromotion + 2);
          expect(yield* commits.snapshot({ pluginId, domainId, scope })).toMatchObject({
            revision: 3,
            state: { count: 3 },
          });
          const store = yield* DomainStore.DomainStore;
          expect(
            yield* store.receipt(
              pluginId,
              domainId,
              DomainPlanner.stableId(
                "mcp",
                caller.client!.sessionId,
                dataTool.name,
                "data",
                "promoted-race",
              ),
            ),
          ).toBeNull();
          const sql = yield* SqlClient.SqlClient;
          expect(yield* sql`SELECT * FROM plugin_project_records`).toHaveLength(0);
          expect(yield* sql`SELECT * FROM plugin_project_commits`).toHaveLength(0);
          const beforeCeiling = decisions;
          const cappedOwner = { ...caller, runtimeModeCeiling: "approval-required" as const };
          expect(
            body(yield* call({ commandId: "above-ceiling" }, cappedOwner, hostTool.name)),
          ).toMatchObject({ code: "runtime_mode_escalation_denied" });
          expect(decisions).toBe(beforeCeiling);
          expect(
            yield* runtime
              .invokeTool(
                {
                  name: dataTool.name,
                  environmentId,
                  threadId,
                  requestId: "read-command",
                  input: {},
                },
                principal,
              )
              .pipe(Effect.flip),
          ).toMatchObject({ code: "forbidden" });
        }).pipe(Effect.provide(runtimeLayer));
      }).pipe(
        Effect.provide(
          testLayer({
            wrapSink: (sink) => ({
              ...sink,
              commitFeatureCommand: Effect.fn("CommandToolsTest.commit")(function* (input) {
                const pause = pauseCommit;
                pauseCommit = undefined;
                if (pause !== undefined) {
                  yield* Deferred.succeed(pause.entered, undefined);
                  yield* Deferred.await(pause.resume);
                }
                return yield* sink.commitFeatureCommand(input);
              }),
            }),
          }),
        ),
        Effect.scoped,
      );
    },
  );
  it.effect(
    "rejects malformed plans and commits the submitted plan despite later plugin mutation",
    () =>
      Effect.gen(function* () {
        const readingRelatedThread = yield* Deferred.make<void>();
        const resumeRead = yield* Deferred.make<void>();
        const payload = { count: 1 };
        yield* Effect.gen(function* () {
          const commits = yield* DomainCommit.DomainCommit;
          yield* register({
            ...domain(),
            commands: [
              defineFeatureDomainCommand({
                localId: "record",
                version: "1",
                input: CommandInput,
                output: Counter,
                error: Schema.Never,
                decide: ({ command }) =>
                  Result.succeed({
                    state: payload,
                    events: [{ localId: "recorded", version: 1, payload }],
                    intents: [
                      { type: "relation.put", localId: "related", targetThreadId: relatedThreadId },
                    ],
                    jobs: [],
                    result: command.taskKey === "malformed-plan" ? { count: Number.NaN } : payload,
                  }),
              }),
            ],
          });
          yield* seedThreads;
          const before = yield* readOutcome("malformed-plan");
          const error = yield* commits
            .execute(command("malformed-plan"), principal)
            .pipe(Effect.flip);
          expect(error.code).toBe("invalid-input");
          expect(yield* readOutcome("malformed-plan")).toEqual(before);

          const writer = yield* commits
            .execute(command("submitted-plan"), principal)
            .pipe(Effect.forkScoped);
          yield* Deferred.await(readingRelatedThread);
          payload.count = 99;
          yield* Deferred.succeed(resumeRead, undefined);

          expect(yield* Fiber.join(writer)).toMatchObject({ revision: 1, value: { count: 1 } });
          const outcome = yield* readOutcome("submitted-plan");
          expect(outcome.snapshot).toMatchObject({ revision: 1, state: { count: 1 } });
          expect(outcome.observations).toMatchObject([{ event: { payload: { count: 1 } } }]);
          expect(outcome.commands).toMatchObject([{ receipt: { value: { count: 1 } } }]);
        }).pipe(
          Effect.provide(
            testLayer({
              wrapStore: (delegate) => ({
                ...delegate,
                coreRevisions: (threadIds) =>
                  delegate
                    .coreRevisions(threadIds)
                    .pipe(
                      Effect.tap(() =>
                        threadIds.includes(relatedThreadId)
                          ? Deferred.succeed(readingRelatedThread, undefined).pipe(
                              Effect.andThen(Deferred.await(resumeRead)),
                            )
                          : Effect.void,
                      ),
                    ),
              }),
            }),
          ),
        );
      }).pipe(Effect.scoped),
  );

  it.effect("commits a routing domain with its core command and replays after unload", () =>
    Effect.gen(function* () {
      let rejectEnqueue = false;
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const store = yield* DomainStore.DomainStore;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const pluginScope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
          Scope.close(owned, Exit.void),
        );
        const registration = yield* register().pipe(Scope.provide(pluginScope));
        yield* seedThreads;
        yield* store.install(pluginId, registration.domain.declaration);
        const snapshot = yield* store.snapshot({ pluginId, domainId, scope }, registration.domain);
        const commandId = CommandId.make("routing-domain-atomic");
        const plan = DomainPlanner.compile({
          registration,
          snapshot,
          thread: thread(threadId),
          coreRevisions: yield* store.coreRevisions([threadId]),
          commandId,
          commandName: "routing",
          commandVersion: "1",
          fingerprint: "routing-domain-atomic",
          logicalTime: DateTime.formatIso(now),
          plan: {
            ...completionPlan(snapshot, "Routing notice"),
            jobs: [
              {
                localId: "maintain",
                version: 1,
                key: "routing",
                serializationKey: "routing",
                payload: { text: "Routing task" },
              },
            ],
          },
        });
        const input = {
          commandId,
          threadId,
          commandType: "message.dispatch",
          acceptedAt: now,
          events: plan.events,
          effects: plan.effects,
          domainPlan: plan,
        };
        expect(() =>
          DomainPlanner.compile({
            registration,
            snapshot,
            thread: thread(threadId),
            coreRevisions: plan.write.coreRevisions,
            commandId,
            commandName: "unsupported-domain-work",
            commandVersion: "1",
            fingerprint: "unsupported-domain-work",
            logicalTime: DateTime.formatIso(now),
            plan: {
              ...completionPlan(snapshot, "Must not commit"),
              intents: [{ type: "related-work.create", key: "review", task: "Review this change" }],
            },
          }),
        ).toThrow();
        expect(() =>
          DomainPlanner.compile({
            registration,
            snapshot,
            thread: thread(threadId),
            coreRevisions: plan.write.coreRevisions,
            commandId,
            commandName: "legacy-policy-controls",
            commandVersion: "1",
            fingerprint: "legacy-policy-controls",
            logicalTime: DateTime.formatIso(now),
            allowRelatedWork: true,
            plan: {
              ...completionPlan(snapshot, "Must not enqueue"),
              intents: [
                {
                  type: "related-work.enqueue",
                  target: {
                    parentRunId: RunId.make("parent"),
                    taskId: NodeId.make("task"),
                    childThreadId: relatedThreadId,
                    key: "review",
                  },
                  key: "follow-up",
                  text: "Continue reviewing",
                },
              ],
            },
          }),
        ).toThrow();
        const before = yield* readRoutingOutcome(commandId);
        rejectEnqueue = true;
        expect(Exit.isFailure(yield* sink.commitCommand(input).pipe(Effect.exit))).toBe(true);
        expect(yield* readRoutingOutcome(commandId)).toEqual(before);
        expect(Option.isNone(yield* receipts.getByCommandId(commandId))).toBe(true);
        rejectEnqueue = false;
        expect((yield* sink.commitCommand(input)).committed).toBe(true);
        expect(yield* store.inspect({ pluginId, domainId, scope })).toMatchObject({
          revision: 1,
          state: { count: 1 },
        });
        expect(yield* store.receipt(pluginId, domainId, commandId)).toMatchObject({
          revision: 1,
          value: { count: 1 },
        });
        expect(yield* outbox.listByCommandId(commandId)).toMatchObject([
          { status: "pending", request: { type: "plugin.task" } },
        ]);
        const committed = yield* readRoutingOutcome(commandId);
        yield* Scope.close(pluginScope, Exit.void);
        expect((yield* sink.commitCommand(input)).committed).toBe(false);
        expect(yield* readRoutingOutcome(commandId)).toEqual(committed);
      }).pipe(
        Effect.provide(
          testLayer({
            wrapOutbox: (delegate) => ({
              ...delegate,
              enqueue: (effects) =>
                delegate
                  .enqueue(effects)
                  .pipe(
                    Effect.andThen(
                      Effect.suspend(() =>
                        rejectEnqueue
                          ? Effect.fail(
                              new EffectOutbox.EffectOutboxError({ operation: "routing-write" }),
                            )
                          : Effect.void,
                      ),
                    ),
                  ),
            }),
          }),
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.effect.each(["domain revision", "target revision", "closed generation"] as const)(
    "rejects routing domain plans with a stale %s without reserving the core receipt",
    (scenario) =>
      Effect.gen(function* () {
        let invalidate: Effect.Effect<void> = Effect.void;
        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const store = yield* DomainStore.DomainStore;
          const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
          const commits = yield* DomainCommit.DomainCommit;
          const pluginScope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
            Scope.close(owned, Exit.void),
          );
          const registration = yield* register().pipe(Scope.provide(pluginScope));
          yield* seedThreads;
          yield* store.install(pluginId, registration.domain.declaration);
          const snapshot = yield* store.snapshot(
            { pluginId, domainId, scope },
            registration.domain,
          );
          const commandId = CommandId.make(`routing-stale-${scenario}`);
          const plan = DomainPlanner.compile({
            registration,
            snapshot,
            thread: thread(threadId),
            coreRevisions: yield* store.coreRevisions([threadId, relatedThreadId]),
            commandId,
            commandName: "routing",
            commandVersion: "1",
            fingerprint: commandId,
            logicalTime: DateTime.formatIso(now),
            plan: completionPlan(snapshot, "Must not commit"),
          });
          if (scenario === "domain revision") {
            yield* commits.execute(command("concurrent-domain-change"), principal);
          } else if (scenario === "target revision") {
            yield* sink.write({
              events: [
                {
                  id: EventId.make("routing-target-changed"),
                  type: "thread.metadata-updated",
                  threadId: relatedThreadId,
                  occurredAt: now,
                  payload: { ...thread(relatedThreadId), title: "Changed target" },
                },
              ],
            });
          } else {
            invalidate = Scope.close(pluginScope, Exit.void);
          }
          const before = yield* readRoutingOutcome(commandId);
          expect(
            Exit.isFailure(
              yield* sink
                .commitCommand({
                  commandId,
                  threadId,
                  commandType: "message.dispatch",
                  acceptedAt: now,
                  events: plan.events,
                  effects: plan.effects,
                  domainPlan: plan,
                })
                .pipe(Effect.exit),
            ),
          ).toBe(true);
          expect(yield* readRoutingOutcome(commandId)).toEqual(before);
          expect(Option.isNone(yield* receipts.getByCommandId(commandId))).toBe(true);
        }).pipe(
          Effect.provide(
            testLayer({
              wrapOutbox: (delegate) => ({
                ...delegate,
                enqueue: (effects) =>
                  delegate.enqueue(effects).pipe(Effect.andThen(Effect.suspend(() => invalidate))),
              }),
            }),
          ),
        );
      }).pipe(Effect.scoped),
  );

  it.effect.each(["live target", "deleted target", "duplicate planned target"] as const)(
    "refuses a routing creation collision with a %s atomically",
    (scenario) =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const store = yield* DomainStore.DomainStore;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const registration = yield* register();
        yield* seedThreads;
        yield* store.install(pluginId, registration.domain.declaration);
        if (scenario === "deleted target") {
          yield* sink.write({
            events: [
              {
                id: EventId.make("routing-collision-delete"),
                type: "thread.deleted",
                threadId: relatedThreadId,
                occurredAt: now,
                payload: { ...thread(relatedThreadId), deletedAt: now },
              },
            ],
          });
        }
        const snapshot = yield* store.snapshot({ pluginId, domainId, scope }, registration.domain);
        const commandId = CommandId.make(`routing-collision-${scenario}`);
        const plan = DomainPlanner.compile({
          registration,
          snapshot,
          thread: thread(threadId),
          coreRevisions: yield* store.coreRevisions([threadId]),
          commandId,
          commandName: "routing",
          commandVersion: "1",
          fingerprint: commandId,
          logicalTime: DateTime.formatIso(now),
          plan: completionPlan(snapshot, "Must not commit"),
        });
        const targetId =
          scenario === "duplicate planned target"
            ? ThreadId.make("routing-new-target")
            : relatedThreadId;
        const created = {
          id: EventId.make("routing-collision-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: { ...thread(targetId), title: "Must not replace target" },
        };
        const before = yield* readRoutingOutcome(commandId);
        const targetBefore = yield* projections.findThread(targetId);
        expect(
          Exit.isFailure(
            yield* sink
              .commitCommand({
                commandId,
                threadId,
                commandType: "message.dispatch",
                acceptedAt: now,
                events: [
                  ...plan.events,
                  created,
                  ...(scenario === "duplicate planned target"
                    ? [{ ...created, id: EventId.make("routing-collision-duplicate") }]
                    : []),
                ],
                effects: plan.effects,
                domainPlan: plan,
              })
              .pipe(Effect.exit),
          ),
        ).toBe(true);
        expect(yield* projections.findThread(targetId)).toEqual(targetBefore);
        expect(yield* readRoutingOutcome(commandId)).toEqual(before);
        expect(Option.isNone(yield* receipts.getByCommandId(commandId))).toBe(true);
      }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );

  it.effect.each(["interrupted write", "failed write", "interrupted publication"] as const)(
    "keeps publication, relations, cancellation, state, receipts and jobs atomic after %s",
    (scenario) =>
      Effect.gen(function* () {
        const paused = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        let armed = false;
        const publication = scenario === "interrupted publication";
        const pause = Effect.suspend(() => {
          if (!armed) return Effect.void;
          armed = false;
          return Deferred.succeed(paused, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.andThen(
              scenario === "failed write"
                ? Effect.fail(new EffectOutbox.EffectOutboxError({ operation: "fixture-write" }))
                : Effect.void,
            ),
          );
        });
        yield* Effect.gen(function* () {
          const commits = yield* DomainCommit.DomainCommit;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const eventStore = yield* EventStore.EventStoreV2;
          yield* register();
          yield* seedThreads;
          yield* commits.execute(command("previous"), principal);
          const previousTask = (yield* outbox.listByCommandId(CommandId.make("previous")))[0]!;
          const before = yield* readOutcome("previous", "next");
          const request = command("next", { cancelKey: "previous" });
          armed = true;
          const writer = yield* commits.execute(request, principal).pipe(Effect.forkScoped);
          yield* Deferred.await(paused);
          if (scenario !== "failed write") writer.interruptUnsafe();
          if (scenario !== "interrupted write") yield* Deferred.succeed(resume, undefined);
          expect(Exit.isFailure(yield* Fiber.await(writer))).toBe(true);

          if (publication) {
            expect(yield* commits.snapshot({ pluginId, domainId, scope })).toMatchObject({
              revision: 2,
              state: { count: 2 },
            });
            expect(Option.getOrThrow(yield* outbox.get(previousTask.id)).status).toBe("cancelled");
          } else {
            expect(yield* readOutcome("previous", "next")).toEqual(before);
          }

          const retried = yield* commits.execute(request, principal);
          expect(retried).toMatchObject({
            value: { count: 2 },
            revision: 2,
            replayed: publication,
          });
          expect(yield* commits.snapshot({ pluginId, domainId, scope })).toMatchObject({
            revision: 2,
            state: { count: 2 },
            relations: [{ localId: "related", targetThreadId: relatedThreadId }],
          });
          expect(Option.getOrThrow(yield* outbox.get(previousTask.id)).status).toBe("cancelled");
          expect(yield* outbox.listByCommandId(request.commandId)).toMatchObject([
            {
              status: "pending",
              attemptCount: 0,
              request: { type: "plugin.task", pluginId, domainId },
            },
          ]);
          const published = yield* eventStore
            .readByCommandId({ commandId: request.commandId })
            .pipe(Stream.runCollect);
          expect(published).toHaveLength(1);
          expect(published[0]!.event).toMatchObject({
            type: "turn-item.updated",
            payload: { type: "system_notice", title: pluginId, message: "Notice next" },
          });
          const observations = yield* commits.readCommitted({ pluginId, domainId, scope });
          expect(observations.map(({ revision, event }) => ({ revision, event }))).toEqual([
            { revision: 1, event: { localId: "recorded", version: 1, payload: { count: 1 } } },
            { revision: 2, event: { localId: "recorded", version: 1, payload: { count: 2 } } },
          ]);
        }).pipe(
          Effect.provide(
            testLayer({
              wrapOutbox: (delegate) => ({
                ...delegate,
                enqueue: (effects) =>
                  delegate.enqueue(effects).pipe(Effect.andThen(publication ? Effect.void : pause)),
                notifyAvailable: (count) =>
                  (publication ? pause.pipe(Effect.orDie) : Effect.void).pipe(
                    Effect.andThen(delegate.notifyAvailable(count)),
                  ),
              }),
            }),
          ),
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "replays concurrent duplicates once and rejects reuse with another command payload",
    () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let decisions = 0;
        let first = true;
        yield* Effect.gen(function* () {
          const commits = yield* DomainCommit.DomainCommit;
          yield* register(
            domain(() => {
              decisions++;
            }),
          );
          yield* seedThreads;
          const request = command("duplicate", {}, { expectedRevision: 0 });
          const firstCall = yield* commits.execute(request, principal).pipe(Effect.forkScoped);
          yield* Deferred.await(entered);
          const secondCall = yield* commits
            .execute(
              {
                ...request,
                requestId: "request:duplicate-retry",
                input: {
                  metadata: { note: "original input" },
                  taskKey: "duplicate",
                  targetThreadId: relatedThreadId,
                  text: "Notice duplicate",
                },
              },
              principal,
              { effects: "host" },
            )
            .pipe(Effect.forkScoped({ startImmediately: true }));
          yield* Deferred.succeed(release, undefined);
          const replies = [yield* Fiber.join(firstCall), yield* Fiber.join(secondCall)];
          expect(replies.map(({ replayed }) => replayed)).toEqual([false, true]);
          expect(replies.map(({ value, revision }) => ({ value, revision }))).toEqual([
            { value: { count: 1 }, revision: 1 },
            { value: { count: 1 }, revision: 1 },
          ]);
          expect(decisions).toBe(1);
          const before = yield* readOutcome("duplicate");
          for (const change of [
            { input: command("duplicate", { metadata: { note: "Changed input" } }).input },
            { scope: { ...scope, projectId: otherProjectId, threadId: otherThreadId } },
            { commandName: "different" },
            { commandVersion: "2" },
            { expectedRevision: 1 },
          ]) {
            const conflict = yield* commits
              .execute({ ...request, ...change }, principal)
              .pipe(Effect.flip);
            expect(conflict.code).toBe("command-conflict");
          }
          const effectsConflict = yield* commits
            .execute(request, principal, { effects: "data" })
            .pipe(Effect.flip);
          expect(effectsConflict.code).toBe("command-conflict");
          const denied = yield* commits
            .execute(request, {
              sessionId: "read-only",
              scopes: [AuthOrchestrationReadScope],
            })
            .pipe(Effect.flip);
          expect(denied.code).toBe("forbidden");
          expect(yield* readOutcome("duplicate")).toEqual(before);
          expect(decisions).toBe(1);
        }).pipe(
          Effect.provide(
            testLayer({
              wrapOutbox: (delegate) => ({
                ...delegate,
                enqueue: (effects) =>
                  delegate.enqueue(effects).pipe(
                    Effect.andThen(
                      Effect.suspend(() => {
                        if (!first || effects.length === 0) return Effect.void;
                        first = false;
                        return Deferred.succeed(entered, undefined).pipe(
                          Effect.andThen(Deferred.await(release)),
                        );
                      }),
                    ),
                  ),
              }),
            }),
          ),
        );
      }).pipe(Effect.scoped),
  );

  it.effect.each(["host", "data"] as const)(
    "replays an exact legacy %s receipt in place",
    (effects) =>
      Effect.gen(function* () {
        const commits = yield* DomainCommit.DomainCommit;
        const sql = yield* SqlClient.SqlClient;
        yield* seedThreads;
        const input = { note: "legacy receipt canary" };
        const request = command(
          `legacy-${effects}`,
          {},
          {
            commandName: "remember",
            expectedRevision: 0,
            input,
          },
        );
        const commandKey = JSON.stringify({
          commandName: "remember",
          commandVersion: "1",
          domainId,
          expectedRevision: 0,
          input,
          pluginId,
          scope: { environmentId, projectId, threadId },
        });
        const receipt = JSON.stringify({
          pluginId,
          domainId,
          scope,
          commandId: request.commandId,
          commandName: "remember",
          commandVersion: "1",
          fingerprint: effects === "data" ? JSON.stringify({ commandKey, effects }) : commandKey,
          value: { count: 7 },
          revision: 1,
          coreSequence: 0,
        });
        yield* sql`
        INSERT INTO plugin_domain_commands (plugin_id, domain_id, command_id, receipt_json)
        VALUES (${pluginId}, ${domainId}, ${request.commandId}, ${receipt})
      `;
        expect(yield* commits.execute(request, principal, { effects })).toMatchObject({
          value: { count: 7 },
          revision: 1,
          replayed: true,
        });
        const otherEffects = effects === "data" ? "host" : "data";
        expect(
          (yield* commits.execute(request, principal, { effects: otherEffects }).pipe(Effect.flip))
            .code,
        ).toBe("command-conflict");
        expect(
          (yield* commits
            .execute({ ...request, input: { note: "changed" } }, principal, { effects })
            .pipe(Effect.flip)).code,
        ).toBe("command-conflict");
        expect(
          yield* sql`
        SELECT receipt_json FROM plugin_domain_commands
        WHERE plugin_id = ${pluginId} AND domain_id = ${domainId} AND command_id = ${request.commandId}
      `,
        ).toEqual([{ receipt_json: receipt }]);
      }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );

  it.effect(
    "replans a changed core revision with original input and stable identities and rejects a stale explicit revision",
    () =>
      Effect.gen(function* () {
        const read = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const decisions: FeatureDomainDecisionInput<typeof CommandInput.Type>[] = [];
        const seenNotes: string[] = [];
        const seenDates: string[] = [];
        const seenState: number[] = [];
        const wireInput = {
          text: "Notice replanned",
          targetThreadId: relatedThreadId,
          taskKey: "replanned",
          metadata: { note: "original input" },
          at: "2026-11-30T00:00:00.000Z",
        };
        let pauseRead = true;
        yield* Effect.gen(function* () {
          const commits = yield* DomainCommit.DomainCommit;
          const sink = yield* EventSink.EventSinkV2;
          const original = domain((input) => {
            decisions.push(input);
          });
          yield* register({
            ...original,
            commands: [
              defineFeatureDomainCommand({
                localId: "record",
                version: "1",
                input: Schema.Struct({ ...CommandInput.fields, at: Schema.DateFromString }),
                output: Counter,
                error: Schema.Never,
                decide: (input) => {
                  seenNotes.push(input.command.metadata.note);
                  seenDates.push(input.command.at.toISOString());
                  Reflect.set(input.command.metadata, "note", "changed by a failed attempt");
                  input.command.at.setTime(0);
                  const state = decodeCounter(input.snapshot.state);
                  seenState.push(state.count);
                  Reflect.set(input.snapshot.state as object, "count", 99);
                  const plan = original.commands[0]!.decide(input);
                  if (Result.isFailure(plan))
                    throw new Error("The fixture command unexpectedly failed");
                  return Result.succeed(plan.success);
                },
              }),
            ],
          });
          yield* seedThreads;
          const writer = yield* commits
            .execute(command("replanned", {}, { input: wireInput }), principal)
            .pipe(Effect.forkScoped);
          yield* Deferred.await(read);
          yield* sink.write({
            events: [
              {
                id: EventId.make("core-update-during-decision"),
                type: "thread.metadata-updated",
                threadId,
                occurredAt: now,
                payload: { ...thread(threadId), title: "Changed by a core command" },
              },
            ],
          });
          yield* TestClock.adjust("1 second");
          yield* Deferred.succeed(resume, undefined);
          expect(yield* Fiber.join(writer)).toMatchObject({ revision: 1, value: { count: 1 } });
          expect(decisions).toHaveLength(2);
          expect(seenNotes).toEqual(["original input", "original input"]);
          expect(seenDates).toEqual(["2026-11-30T00:00:00.000Z", "2026-11-30T00:00:00.000Z"]);
          expect(seenState).toEqual([0, 0]);
          expect(wireInput.metadata.note).toBe("original input");
          expect(decisions.map(({ logicalTime }) => logicalTime)).toEqual([
            "1970-01-01T00:00:00.000Z",
            "1970-01-01T00:00:00.000Z",
          ]);
          const [firstIds, retriedIds] = decisions.map(({ allocatedIds }) => allocatedIds);
          expect(firstIds?.[0]).toEqual(expect.any(String));
          expect(firstIds?.[1]).toEqual(expect.any(String));
          expect(retriedIds).toEqual(firstIds);
          expect(new Set(firstIds).size).toBe(firstIds?.length);
          const before = yield* readOutcome("replanned", "stale");
          expect(
            (yield* commits
              .execute(command("stale", {}, { expectedRevision: 0, input: wireInput }), principal)
              .pipe(Effect.flip)).code,
          ).toBe("conflict");
          expect(yield* readOutcome("replanned", "stale")).toEqual(before);
          expect(decisions).toHaveLength(2);
        }).pipe(
          Effect.provide(
            testLayer({
              wrapStore: (delegate) => ({
                ...delegate,
                coreRevisions: (threadIds) =>
                  delegate.coreRevisions(threadIds).pipe(
                    Effect.tap(() =>
                      Effect.suspend(() => {
                        if (!pauseRead) return Effect.void;
                        pauseRead = false;
                        return Deferred.succeed(read, undefined).pipe(
                          Effect.andThen(Deferred.await(resume)),
                        );
                      }),
                    ),
                  ),
              }),
            }),
          ),
        );
      }).pipe(Effect.scoped),
  );

  it.effect("rejects cross-project intents before any planned outcome is committed", () =>
    Effect.gen(function* () {
      const commits = yield* DomainCommit.DomainCommit;
      yield* register();
      yield* seedThreads;
      const before = yield* readOutcome("cross-project", "wrong-environment");
      const result = yield* commits
        .execute(command("cross-project", { targetThreadId: otherThreadId }), principal)
        .pipe(Effect.flip);
      expect(result.code).toBe("invalid-scope");
      expect(yield* readOutcome("cross-project", "wrong-environment")).toEqual(before);
      expect(
        (yield* commits
          .execute(
            command(
              "wrong-environment",
              {},
              {
                scope: { ...scope, environmentId: EnvironmentId.make("environment:other") },
              },
            ),
            principal,
          )
          .pipe(Effect.flip)).code,
      ).toBe("invalid-scope");
      expect(yield* readOutcome("cross-project", "wrong-environment")).toEqual(before);
    }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );

  it.effect("lets a thread drop its relation to a deleted thread", () =>
    Effect.gen(function* () {
      const commits = yield* DomainCommit.DomainCommit;
      const sink = yield* EventSink.EventSinkV2;
      const related = thread(relatedThreadId);
      yield* register(
        domain(() => {}, {
          remove: () =>
            Result.succeed({
              state: { count: 0 },
              events: [],
              intents: [{ type: "relation.remove", localId: "related" }],
              jobs: [],
              result: { count: 0 },
            } satisfies FeatureDomainPlan),
        }),
      );
      yield* seedThreads;
      yield* commits.execute(command("relate"), principal);
      expect(yield* commits.snapshot({ pluginId, domainId, scope })).toMatchObject({
        relations: [{ localId: "related", targetThreadId: relatedThreadId }],
      });
      yield* sink.commitCommand({
        commandId: CommandId.make("delete-related"),
        threadId: relatedThreadId,
        commandType: "thread.delete",
        acceptedAt: now,
        events: [
          {
            id: EventId.make("deleted:related"),
            type: "thread.deleted",
            threadId: relatedThreadId,
            providerInstanceId: related.providerInstanceId,
            occurredAt: now,
            payload: { ...related, deletedAt: now, updatedAt: now },
          },
        ],
        effects: [],
      });
      const reply = yield* commits.execute(
        command("drop-relation", {}, { commandName: "remove", commandVersion: "1" }),
        principal,
      );
      expect(reply.replayed).toBe(false);
      expect(yield* commits.snapshot({ pluginId, domainId, scope })).toMatchObject({
        relations: [],
      });
    }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );
});

describe("mutable domain state migrations", () => {
  const migration = { id: "counter-v2", checksum: "a".repeat(64), fromVersion: 1, toVersion: 2 };
  const upgraded = (
    migrate: NonNullable<FeatureDomainImplementation["migrations"]>[number]["migrate"],
  ): FeatureDomainImplementation => {
    const base = domain();
    return {
      ...base,
      declaration: { ...base.declaration, stateVersion: 2, migrations: [migration] },
      state: Schema.Struct({ count: Schema.Int, label: Schema.String }),
      initialState: { count: 0, label: "v2" },
      migrations: [{ ...migration, migrate }],
    };
  };

  it.effect(
    "commits concurrent conversion attempts once and refuses changed or incomplete migration history",
    () =>
      Effect.gen(function* () {
        const commits = yield* DomainCommit.DomainCommit;
        const store = yield* DomainStore.DomainStore;
        const sql = yield* SqlClient.SqlClient;
        yield* register();
        yield* seedThreads;
        yield* commits.execute(command("before-migration"), principal);
        let calls = 0;
        const implementation = upgraded((state) => {
          calls++;
          expect(Object.isFrozen(state)).toBe(true);
          return Result.succeed({ ...decodeCounter(state), label: "v2" });
        });
        yield* Effect.all(
          [
            store.prepare({ pluginId, domainId, scope }, implementation),
            store.prepare({ pluginId, domainId, scope }, implementation),
          ],
          { concurrency: "unbounded" },
        );
        expect(calls).toBeGreaterThan(0);
        expect(calls).toBeLessThanOrEqual(2);
        expect(yield* store.snapshot({ pluginId, domainId, scope }, implementation)).toMatchObject({
          stateVersion: 2,
          revision: 2,
          state: { count: 1, label: "v2" },
        });
        expect(
          yield* store.snapshot({ pluginId, domainId, scope }, domain()).pipe(Effect.flip),
        ).toMatchObject({ reason: "incompatible" });
        const records =
          yield* sql`SELECT migration_id, source_revision, target_revision FROM plugin_domain_migrations`;
        expect(records).toEqual([
          { migration_id: "counter-v2", source_revision: 1, target_revision: 2 },
        ]);
        const changed = { ...migration, checksum: "b".repeat(64) };
        expect(
          yield* store
            .prepare(
              { pluginId, domainId, scope },
              {
                ...implementation,
                declaration: { ...implementation.declaration, migrations: [changed] },
                migrations: [{ ...changed, migrate: implementation.migrations![0]!.migrate }],
              },
            )
            .pipe(Effect.flip),
        ).toMatchObject({ operation: "migrate-history", reason: "incompatible" });
        yield* sql`DELETE FROM plugin_domain_migrations`;
        expect(
          yield* store.prepare({ pluginId, domainId, scope }, implementation).pipe(Effect.flip),
        ).toMatchObject({ operation: "migrate-history", reason: "incompatible" });
        expect((yield* store.inspect({ pluginId, domainId, scope }))?.revision).toBe(2);
      }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );

  it.effect(
    "leaves state and receipts unchanged when conversion is invalid or activation changes",
    () =>
      Effect.gen(function* () {
        const commits = yield* DomainCommit.DomainCommit;
        const store = yield* DomainStore.DomainStore;
        const sql = yield* SqlClient.SqlClient;
        yield* register();
        yield* seedThreads;
        yield* commits.execute(command("unchanged-migration"), principal);
        const original = yield* store.inspect({ pluginId, domainId, scope });
        expect(
          yield* store
            .prepare(
              { pluginId, domainId, scope },
              upgraded(() => Result.succeed({ count: "invalid" })),
            )
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "incompatible" });
        let live = true;
        expect(
          yield* store
            .prepare(
              { pluginId, domainId, scope },
              upgraded((state) => {
                live = false;
                return Result.succeed({ ...decodeCounter(state), label: "late" });
              }),
              () => live,
            )
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "stale" });
        expect(yield* store.inspect({ pluginId, domainId, scope })).toEqual(original);
        expect(yield* sql`SELECT 1 FROM plugin_domain_migrations`).toEqual([]);
      }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );
});

describe("durable domain tasks", () => {
  it.effect.each(["allowed", "ordinary", "moved-before", "moved-during", "cancelled"] as const)(
    "only a validated command grants a live worker read in its own checkout (%s)",
    (scenario) =>
      Effect.gen(function* () {
        const commits = yield* DomainCommit.DomainCommit;
        const domains = yield* DomainRegistry.DomainRegistry;
        const tasks = yield* TaskRegistry.TaskRegistry;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const move = (worktreePath: string) =>
          sink.write({
            events: [
              {
                id: EventId.make("move-" + worktreePath),
                type: "thread.metadata-updated",
                threadId,
                occurredAt: now,
                payload: { ...thread(threadId), worktreePath },
              },
            ],
          });
        const calls: unknown[] = [];
        let workerId = "";
        let read: FeatureDomainValidationInput["queryProjectWorker"] | undefined;
        const results: unknown[] = [];
        const base = scenario === "ordinary" ? domain() : validatedDomain(() => Effect.void);
        yield* tasks.register(
          yield* domains.register({
            pluginId,
            generation,
            releaseId: "domain-v1",
            getQueryWorker:
              () =>
              (...args) =>
                Effect.gen(function* () {
                  calls.push(args);
                  if (scenario === "moved-during") yield* move("/other");
                  if (scenario === "cancelled") {
                    const [job] = yield* outbox.listByCommandId(CommandId.make("read"));
                    yield* outbox.cancelFenced({
                      effectId: job!.id,
                      workerId,
                      attemptCount: job!.attemptCount,
                    });
                  }
                  return "ok";
                }).pipe(Effect.orDie),
            domain: {
              ...base,
              tasks: [
                defineFeatureTask({
                  ...taskDeclaration,
                  payload: Schema.Struct({ text: Schema.String }),
                  error: Schema.Never,
                  run: () =>
                    Effect.gen(function* () {
                      const task = yield* FeatureTaskContext;
                      workerId = task.claim.workerId;
                      read = task.queryProjectWorker;
                      results.push(
                        read === undefined
                          ? "absent"
                          : yield* read("index", "facts", "foo").pipe(
                              Effect.match({
                                onSuccess: (value) => value,
                                onFailure: (value) => value,
                              }),
                            ),
                      );
                      return completionPlan(task.snapshot, "Read");
                    }),
                }),
              ],
            },
          }),
        );
        yield* seedThreads;
        yield* move("/worktree");
        yield* commits.execute(command("read"), validationPrincipal);
        if (scenario === "moved-before") yield* move("/other");
        yield* worker.runOnce();
        const absent = scenario === "ordinary" || scenario === "moved-before";
        expect(calls).toEqual(absent ? [] : [[projectId, "/worktree", "index", "facts", "foo"]]);
        expect(results).toEqual([
          absent ? "absent" : scenario === "allowed" ? "ok" : "unavailable",
        ]);
        if (read) {
          expect(yield* read("index", "facts", "foo").pipe(Effect.flip)).toBe("unavailable");
          expect(calls).toHaveLength(1);
        }
      }).pipe(
        Effect.provide(
          EffectWorker.layerWithTasksAndOptions().pipe(
            Layer.provide(
              Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
                execute: () => Effect.void,
              }),
            ),
            Layer.provideMerge(testLayer()),
          ),
        ),
        Effect.scoped,
      ),
  );

  it.effect.each(["new-event", "later-event", "moved", "intent", "related"] as const)(
    "pins one fresh thread read for a data task while keeping the other guards (%s)",
    (change) =>
      Effect.gen(function* () {
        const commits = yield* DomainCommit.DomainCommit;
        const registry = yield* TaskRegistry.TaskRegistry;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sink = yield* EventSink.EventSinkV2;
        const original = domain();
        const update = (id: string) =>
          sink.write({
            events: [
              {
                id: EventId.make(id),
                type: "thread.metadata-updated",
                threadId,
                occurredAt: now,
                payload: {
                  ...thread(threadId),
                  title: id,
                  worktreePath: change === "moved" ? "/other" : null,
                },
              },
            ],
          });
        const refreshed: boolean[] = [];
        yield* registry.register(
          yield* register({
            ...original,
            commands: original.commands.map((handler) => ({
              ...handler,
              decide: (input) =>
                Result.map(handler.decide(input), (plan) => ({
                  ...plan,
                  intents: change === "related" ? plan.intents : [],
                })),
            })),
            tasks: [
              defineFeatureTask({
                ...taskDeclaration,
                payload: Schema.Struct({ text: Schema.String }),
                error: Schema.Never,
                run: () =>
                  Effect.gen(function* () {
                    const task = yield* FeatureTaskContext;
                    yield* update("during").pipe(Effect.orDie);
                    refreshed.push(yield* task.beginThreadRevalidation!);
                    if (change === "later-event") yield* update("later").pipe(Effect.orDie);
                    refreshed.push(yield* task.beginThreadRevalidation!);
                    const plan = completionPlan(task.snapshot, "Would modify the host");
                    return { ...plan, intents: change === "intent" ? plan.intents : [] };
                  }),
              }),
            ],
          }),
        );
        yield* seedThreads;
        yield* commits.execute(command("before"), principal);
        yield* worker.runOnce();
        expect(refreshed).toEqual([change !== "moved" && change !== "related", false]);
        expect((yield* commits.snapshot({ pluginId, domainId, scope })).revision).toBe(
          change === "new-event" ? 2 : 1,
        );
      }).pipe(
        Effect.provide(
          EffectWorker.layerWithTasksAndOptions().pipe(
            Layer.provide(
              Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
                execute: () => Effect.void,
              }),
            ),
            Layer.provideMerge(testLayer()),
          ),
        ),
        Effect.scoped,
      ),
  );

  it.effect("commits a coalescing task and queues its successor in the same group", () =>
    Effect.gen(function* () {
      const commits = yield* DomainCommit.DomainCommit;
      const registry = yield* TaskRegistry.TaskRegistry;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const original = domain();
      const policy = { ...taskDeclaration, coalescing: "latest" as const };
      yield* registry.register(
        yield* register({
          ...original,
          declaration: { ...original.declaration, tasks: [policy] },
          commands: original.commands.map((handler) => ({
            ...handler,
            decide: (input) =>
              Result.map(handler.decide(input), (plan) => ({
                ...plan,
                jobs: plan.jobs.map((job) => ({ ...job, coalescingKey: "counter" })),
              })),
          })),
          tasks: [
            defineFeatureTask({
              ...policy,
              payload: Schema.Struct({ text: Schema.String }),
              error: Schema.Never,
              run: ({ text }) =>
                Effect.gen(function* () {
                  const task = yield* FeatureTaskContext;
                  const plan = completionPlan(task.snapshot, text);
                  return text === "Follow-on"
                    ? plan
                    : {
                        ...plan,
                        jobs: [
                          {
                            localId: policy.localId,
                            version: policy.version,
                            key: task.allocatedIds[0]!,
                            serializationKey: "counter-maintenance",
                            coalescingKey: "counter",
                            payload: { text: "Follow-on" },
                          },
                        ],
                      };
                }),
            }),
          ],
        }),
      );
      yield* seedThreads;
      yield* commits.execute(command("older"), principal);
      yield* commits.execute(command("newer"), principal);
      const [older] = yield* outbox.listByCommandId(CommandId.make("older"));
      const [newer] = yield* outbox.listByCommandId(CommandId.make("newer"));
      expect(older?.status).toBe("cancelled");
      expect(yield* worker.drain()).toBe(2);
      expect(Option.getOrThrow(yield* outbox.get(newer!.id)).status).toBe("succeeded");
      expect(yield* commits.snapshot({ pluginId, domainId, scope })).toMatchObject({
        revision: 4,
        state: { count: 4 },
      });
    }).pipe(
      Effect.provide(
        EffectWorker.layerWithTasksAndOptions().pipe(
          Layer.provide(
            Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
              execute: () => Effect.void,
            }),
          ),
          Layer.provideMerge(testLayer()),
        ),
      ),
      Effect.scoped,
    ),
  );

  it.effect(
    "cancels obsolete source revisions before execution and atomically refuses a stale in-flight result",
    () =>
      Effect.gen(function* () {
        const commits = yield* DomainCommit.DomainCommit;
        const registry = yield* TaskRegistry.TaskRegistry;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const started = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        let runs = 0;
        const base = domain();
        const sourcePolicy = { ...taskDeclaration, sources: "domain-revisions" as const };
        const implementation: FeatureDomainImplementation = {
          ...base,
          declaration: { ...base.declaration, tasks: [sourcePolicy] },
          commands: base.commands.map((handler) => ({
            ...handler,
            decide: (input) =>
              Result.map(handler.decide(input), (plan) => ({
                ...plan,
                jobs: plan.jobs.map((job) => ({
                  ...job,
                  sources: [
                    { domainId, stateVersion: 1, revision: input.snapshot.revision + 1 },
                  ] as const,
                })),
              })),
          })),
          tasks: [
            defineFeatureTask({
              ...sourcePolicy,
              payload: Schema.Struct({ text: Schema.String }),
              error: Schema.Never,
              run: Effect.fn("DomainCommitTest.sourceTask")(function* () {
                const context = yield* FeatureTaskContext;
                runs++;
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(finish);
                return completionPlan(context.snapshot, "Obsolete task result");
              }),
            }),
          ],
        };
        yield* registry.register(yield* register(implementation));
        yield* seedThreads;
        yield* commits.execute(command("source-first"), principal);
        yield* commits.execute(command("source-second"), principal);
        yield* Effect.gen(function* () {
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          expect(yield* worker.runOnce()).toBe(true);
          expect(runs).toBe(0);
          expect((yield* outbox.listByCommandId(CommandId.make("source-first")))[0]).toMatchObject({
            status: "cancelled",
            attemptCount: 1,
          });
          const running = yield* worker.runOnce().pipe(Effect.forkChild);
          yield* Deferred.await(started);
          yield* commits.execute(command("source-third"), principal);
          yield* Deferred.succeed(finish, undefined);
          expect(yield* Fiber.join(running)).toBe(true);
          expect(runs).toBe(1);
          expect((yield* outbox.listByCommandId(CommandId.make("source-second")))[0]).toMatchObject(
            { status: "cancelled", attemptCount: 1 },
          );
          expect(yield* commits.snapshot({ pluginId, domainId, scope })).toMatchObject({
            revision: 3,
            state: { count: 3 },
          });
          const sql = yield* SqlClient.SqlClient;
          expect(
            yield* sql`SELECT 1 FROM plugin_domain_commands WHERE json_extract(receipt_json, '$.commandName') = 'task.complete'`,
          ).toEqual([]);
        }).pipe(
          Effect.provide(
            EffectWorker.layerWithTasksAndOptions({ workerId: "source-worker" }).pipe(
              Layer.provide(
                Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
                  execute: () => Effect.die("Unexpected core execution"),
                }),
              ),
            ),
          ),
        );
      }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );

  it.effect("cancels an owned task root without cancelling a different root", () =>
    Effect.gen(function* () {
      const commits = yield* DomainCommit.DomainCommit;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const base = domain(() => {}, {
        "cancel-root": () =>
          Result.succeed({
            state: { count: 2 },
            events: [],
            intents: [{ type: "work.cancel", root: "first-root" }],
            jobs: [],
            result: { count: 2 },
          }),
      });
      const rootPolicy = { ...taskDeclaration, cancellation: "root" as const };
      yield* register({
        ...base,
        declaration: { ...base.declaration, tasks: [rootPolicy] },
        commands: base.commands.map((handler) => ({
          ...handler,
          decide: (input) =>
            Result.map(handler.decide(input), (plan) => ({
              ...plan,
              jobs: plan.jobs.map((job) => ({
                ...job,
                cancellationRoot: input.snapshot.revision === 0 ? "first-root" : "second-root",
              })),
            })),
        })),
        tasks: base.tasks.map((handler) => ({ ...handler, ...rootPolicy })),
      });
      yield* seedThreads;
      yield* commits.execute(command("root-first"), principal);
      yield* commits.execute(command("root-second"), principal);
      yield* commits.execute(
        command("cancel-root", {}, { commandName: "cancel-root", input: {} }),
        principal,
      );
      expect((yield* outbox.listByCommandId(CommandId.make("root-first")))[0]?.status).toBe(
        "cancelled",
      );
      expect((yield* outbox.listByCommandId(CommandId.make("root-second")))[0]?.status).toBe(
        "pending",
      );
    }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );

  it.effect("commits to an admitted feature service's project collection as the durable task", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "feature-task-collection-" });
      const filename = path.join(root, "state.sqlite");
      const service = defineFeatureService({
        id: "test/counter-service",
        version: "1",
        scope: "project",
        target: "node",
        input: Schema.String,
        output: Schema.String,
        error: FeatureProjectStorageError,
      });
      const { id, version, target, scope: serviceScope } = service;
      const declaration = {
        localId: "counter",
        token: { id, version, scope: serviceScope, target },
      };
      const runtimeRelease = (pluginId: string) =>
        ({
          format: 17,
          pluginId,
          releaseId: "domain-v1",
          ...featureHostCompatibility,
          operations: [],
          contributions: [],
          artifacts: {
            node: { entry: "https://example.test/mf-manifest.json", expose: "./feature" },
          },
        }) satisfies FeaturePluginRelease;
      const original = domain();
      const notes = {
        localId: "notes",
        schemaVersion: 1,
        minimumReaderVersion: 1,
        migrations: [],
      };
      const provider = {
        ...runtimeRelease("example/service"),
        format: 23,
        providedServices: [declaration],
        projectStorage: [notes],
      };
      const consumer = {
        ...runtimeRelease(pluginId),
        domains: [original.declaration],
        requiredServices: [{ ...declaration, providers: [provider.pluginId] }],
      };
      const seen: Array<FeatureServiceInvocation["Service"]> = [];
      const workerLayer = EffectWorker.layerWithTasksAndOptions().pipe(
        Layer.provide(
          Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
            execute: () => Effect.void,
          }),
        ),
      );
      const runtimeLayer = FeatureRuntime.layerFromSelectionWithDomains(
        {
          format: 1,
          plugins: [consumer, provider].map((release) => ({ enabled: true, release })),
        },
        async (release) => ({
          featurePlugin:
            release.pluginId === provider.pluginId
              ? {
                  ...provider,
                  target: "node",
                  activate: Effect.succeed([]),
                  projectStorage: [{ declaration: notes, schema: Schema.String, migrations: [] }],
                  providedServices: [
                    implementFeatureService({
                      localId: declaration.localId,
                      definition: service,
                      acquire: Effect.succeed((text: string) =>
                        Effect.gen(function* () {
                          seen.push(yield* FeatureServiceInvocation);
                          const writer = yield* FeatureProjectStorageWriter;
                          yield* writer.commit(notes.localId, {
                            mutationId: "save-note",
                            expectedRevision: 0,
                            changes: [{ type: "put", key: "current", value: text }],
                          });
                          return text;
                        }),
                      ),
                    }),
                  ],
                }
              : {
                  ...consumer,
                  target: "node",
                  activate: Effect.succeed([]),
                  domains: [
                    {
                      ...original,
                      tasks: [
                        defineFeatureTask({
                          ...taskDeclaration,
                          payload: Schema.Struct({ text: Schema.String }),
                          error: Schema.Unknown,
                          run: ({ text }) =>
                            Effect.gen(function* () {
                              const binding = yield* resolveFeatureService(
                                declaration.localId,
                                service,
                              );
                              if (binding.status === "absent")
                                return yield* Effect.die("Missing required service.");
                              const result = yield* binding.invoke(text);
                              const { snapshot } = yield* FeatureTaskContext;
                              return completionPlan(snapshot, result);
                            }),
                        }),
                      ],
                    },
                  ],
                },
        }),
      ).pipe(Layer.provide(Layer.mergeAll(SecureRandom.layerWebCrypto, FeatureStateStore.layer)));
      const { taskId, commandId } = yield* Effect.gen(function* () {
        yield* seedThreads;
        const commits = yield* DomainCommit.DomainCommit;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const registration = (yield* DomainRegistry.DomainRegistry).get(pluginId, domainId)!;
        const request = command("invoke-service", {}, { generation: registration.generation });
        yield* commits.execute(request, principal);
        const [task] = yield* outbox.listByCommandId(request.commandId);
        expect(yield* worker.runOnce()).toBe(true);
        expect(Option.getOrThrow(yield* outbox.get(task!.id)).status).toBe("succeeded");
        expect(seen).toEqual([
          {
            scope: { type: "project", environmentId, projectId },
            pluginId: provider.pluginId,
            consumerPluginId: pluginId,
            principal: { taskId: task!.id, commandId: request.commandId },
          },
        ]);
        return { taskId: task!.id, commandId: request.commandId };
      }).pipe(
        Effect.provide(
          workerLayer.pipe(
            Layer.provideMerge(runtimeLayer),
            Layer.provideMerge(testLayer({ filename })),
          ),
        ),
        Effect.scoped,
      );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        expect(
          yield* sql`
          SELECT plugin_id, collection_id, project_id, record_key, value_json,
                 owner_key, command_id, actor_session_id, revision
          FROM plugin_project_records
          JOIN plugin_project_commits USING (plugin_id, collection_id, project_id)
        `,
        ).toEqual([
          {
            plugin_id: provider.pluginId,
            collection_id: notes.localId,
            project_id: projectId,
            record_key: "current",
            value_json: JSON.stringify("Notice invoke-service"),
            owner_key: `task:${taskId}`,
            command_id: commandId,
            actor_session_id: null,
            revision: 1,
          },
        ]);
      }).pipe(Effect.provide(SqlitePersistence.layerFromPath(filename)), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
  it.effect(
    "reopens receipts and observations without deciders, parks unavailable tasks, and restores the real worker",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "feature-domain-reopen-" });
        const filename = path.join(root, "state.sqlite");
        const inputOnly = "durable-input-only-canary";
        const durable = command("durable", { metadata: { note: inputOnly } });
        let decisions = 0;
        let taskRuns = 0;
        const legacyRuns: string[] = [];
        const original = domain(() => {
          decisions++;
        });
        const first = yield* Effect.gen(function* () {
          const commits = yield* DomainCommit.DomainCommit;
          const registry = yield* TaskRegistry.TaskRegistry;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          yield* registry.register(yield* register(original));
          yield* seedThreads;
          const reply = yield* commits.execute(durable, principal);
          const claim = yield* claimTask("old-process-worker");
          yield* commits.execute(command("never-claimed"), principal);
          const pending = (yield* outbox.listByCommandId(CommandId.make("never-claimed")))[0]!;
          const observations = yield* commits.readCommitted({ pluginId, domainId, scope });
          return { reply, observations, taskId: claim.taskId, pendingTaskId: pending.id };
        }).pipe(Effect.provide(testLayer({ filename })), Effect.scoped);

        yield* Effect.gen(function* () {
          const commits = yield* DomainCommit.DomainCommit;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const registry = yield* TaskRegistry.TaskRegistry;
          expect(yield* outbox.reconcileAfterProcessLoss).toEqual({ requeued: 1, cancelled: 0 });
          const parked = Option.getOrThrow(yield* outbox.get(first.taskId));
          const neverClaimed = Option.getOrThrow(yield* outbox.get(first.pendingTaskId));
          expect(parked).toMatchObject({ status: "pending", attemptCount: 1, leaseOwner: null });
          expect(neverClaimed).toMatchObject({
            status: "pending",
            attemptCount: 0,
            leaseOwner: null,
          });
          expect(
            yield* commits.execute(
              {
                ...durable,
                requestId: "request:after-reopen",
                releaseId: "removed-release",
                generation: "removed-generation",
              },
              principal,
            ),
          ).toMatchObject({
            value: first.reply.value,
            revision: first.reply.revision,
            replayed: true,
          });
          expect(yield* commits.readCommitted({ pluginId, domainId, scope })).toEqual(
            first.observations,
          );
          expect(
            (yield* commits.execute(command("new-while-absent"), principal).pipe(Effect.flip)).code,
          ).toBe("unavailable");
          expect(decisions).toBe(2);

          yield* Effect.gen(function* () {
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            expect(yield* worker.runOnce()).toBe(false);
            expect(Option.isNone(yield* worker.nextClaimableAt())).toBe(true);
            yield* outbox.enqueue([
              {
                id: "core-turn-after-reopen",
                commandId: CommandId.make("core-turn-after-reopen"),
                threadId,
                request: {
                  type: "provider-turn.start",
                  runId: RunId.make("core-run-after-reopen"),
                },
              },
            ]);
            expect(yield* worker.runOnce()).toBe(true);
            expect(legacyRuns).toEqual(["core-turn-after-reopen"]);
            expect(Option.getOrThrow(yield* outbox.get(first.taskId))).toEqual(parked);
            expect(Option.getOrThrow(yield* outbox.get(first.pendingTaskId))).toEqual(neverClaimed);

            for (const reason of ["task-policy", "domain-state-version"] as const) {
              const incompatibleScope = yield* Scope.fork(yield* Effect.scope, "sequential");
              const incompatible =
                reason === "task-policy"
                  ? {
                      ...original,
                      declaration: {
                        ...original.declaration,
                        tasks: [{ ...taskDeclaration, maxAttempts: 4 }],
                      },
                      tasks: original.tasks.map((task) => ({ ...task, maxAttempts: 4 })),
                    }
                  : {
                      ...original,
                      declaration: { ...original.declaration, stateVersion: 2 },
                    };
              yield* registry.register(
                yield* register(incompatible, `incompatible-${reason}`, "domain-v2").pipe(
                  Effect.provideService(Scope.Scope, incompatibleScope),
                ),
              );
              expect(yield* worker.runOnce()).toBe(false);
              expect(Option.isNone(yield* worker.nextClaimableAt())).toBe(true);
              expect(Option.getOrThrow(yield* outbox.get(first.taskId))).toEqual(parked);
              expect(Option.getOrThrow(yield* outbox.get(first.pendingTaskId))).toEqual(
                neverClaimed,
              );
              yield* Scope.close(incompatibleScope, Exit.void);
            }

            const restored: FeatureDomainImplementation = {
              ...original,
              tasks: [
                defineFeatureTask({
                  ...taskDeclaration,
                  payload: Schema.Struct({ text: Schema.String }),
                  error: Schema.Never,
                  run: ({ text }) =>
                    Effect.gen(function* () {
                      taskRuns++;
                      const task = yield* FeatureTaskContext;
                      expect(task.claim).toMatchObject({
                        attempt: task.claim.taskId === first.taskId ? 2 : 1,
                        generation: "restored-generation",
                      });
                      return completionPlan(task.snapshot, `Completed ${text}`);
                    }),
                }),
              ],
            };
            yield* registry.register(yield* register(restored, "restored-generation"));
            expect(yield* worker.drain()).toBe(2);
            expect(taskRuns).toBe(2);
            expect(decisions).toBe(2);
            expect(Option.getOrThrow(yield* outbox.get(first.taskId))).toMatchObject({
              status: "succeeded",
              attemptCount: 2,
              leaseOwner: null,
            });
            expect(Option.getOrThrow(yield* outbox.get(first.pendingTaskId))).toMatchObject({
              status: "succeeded",
              attemptCount: 1,
              leaseOwner: null,
            });
            expect(yield* commits.snapshot({ pluginId, domainId, scope })).toMatchObject({
              revision: 4,
              state: { count: 4 },
            });
            expect(
              (yield* commits.readCommitted({ pluginId, domainId, scope })).slice(0, 2),
            ).toEqual(first.observations);
            expect(
              yield* commits.readCommitted({
                pluginId,
                domainId,
                scope,
                afterCursor: first.observations[1]!.cursor,
              }),
            ).toMatchObject([
              { revision: 3, event: { localId: "recorded", version: 1, payload: { count: 3 } } },
              { revision: 4, event: { localId: "recorded", version: 1, payload: { count: 4 } } },
            ]);
          }).pipe(
            Effect.provide(
              EffectWorker.layerWithTasksAndOptions({ workerId: "restored-worker" }).pipe(
                Layer.provide(
                  Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
                    execute: (effect) =>
                      Effect.sync(() => {
                        legacyRuns.push(effect.id);
                      }),
                  }),
                ),
              ),
            ),
          );
        }).pipe(Effect.provide(testLayer({ filename })), Effect.scoped);

        yield* Effect.gen(function* () {
          const commits = yield* DomainCommit.DomainCommit;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const sql = yield* SqlClient.SqlClient;
          const [row] = yield* sql<{ receipt_json: string }>`
            SELECT receipt_json FROM plugin_domain_commands
            WHERE plugin_id = ${pluginId} AND domain_id = ${domainId} AND command_id = ${durable.commandId}
          `;
          expect(row?.receipt_json).not.toContain(inputOnly);
          expect(JSON.parse(row!.receipt_json)).toMatchObject({
            fingerprint: expect.stringMatching(/^sha256:v1:[a-f0-9]{64}$/),
            value: { count: 1 },
          });
          expect(yield* commits.snapshot({ pluginId, domainId, scope })).toMatchObject({
            revision: 4,
            state: { count: 4 },
          });
          expect(Option.getOrThrow(yield* outbox.get(first.taskId)).status).toBe("succeeded");
          expect(Option.getOrThrow(yield* outbox.get(first.pendingTaskId)).status).toBe(
            "succeeded",
          );
          expect(
            (yield* commits.readCommitted({ pluginId, domainId, scope })).map(
              ({ revision }) => revision,
            ),
          ).toEqual([1, 2, 3, 4]);
          expect(yield* commits.execute(durable, principal)).toMatchObject({
            value: { count: 1 },
            revision: 1,
            replayed: true,
          });
        }).pipe(Effect.provide(testLayer({ filename })), Effect.scoped);
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect.each(["move", "archive", "move-back"] as const)(
    "rejects an old task outcome after a project %s without a thread event",
    (change) =>
      Effect.gen(function* () {
        const commits = yield* DomainCommit.DomainCommit;
        const registry = yield* TaskRegistry.TaskRegistry;
        const sink = yield* EventSink.EventSinkV2;
        yield* registry.register(yield* register());
        yield* seedThreads;
        yield* commits.execute(command("pending"), principal);
        const claim = yield* claimTask();
        const preparation = yield* commits.prepareTask(claim);
        const time = DateTime.formatIso(now);
        const update = (id: string, patch: { workspaceRoot: string } | { archivedAt: string }) => {
          const commandId = CommandId.make(id);
          return sink.commitProjectCommand({
            commandId,
            projectId,
            commandType: "project.meta.update",
            acceptedAt: now,
            event: {
              eventId: EventId.make(id),
              aggregateKind: "project",
              aggregateId: projectId,
              commandId,
              causationEventId: null,
              correlationId: null,
              metadata: {},
              occurredAt: time,
              type: "project.meta-updated",
              payload: { projectId, updatedAt: time, ...patch },
            },
          });
        };
        yield* update(
          change,
          change === "archive" ? { archivedAt: time } : { workspaceRoot: "/moved" },
        );
        if (change === "move-back")
          yield* update("restore", { workspaceRoot: `/workspace/${projectId}` });
        const before = yield* readOutcome("pending");
        expect(
          yield* commits.completeTask({
            ...preparation,
            claim,
            plan: completionPlan(preparation.snapshot, "From the former workspace"),
          }),
        ).toBe(false);
        expect(yield* readOutcome("pending")).toEqual(before);
      }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );

  it.effect("commits a finalization task before the domain has received any user command", () =>
    Effect.gen(function* () {
      const commits = yield* DomainCommit.DomainCommit;
      const registry = yield* TaskRegistry.TaskRegistry;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* registry.register(yield* register());
      yield* seedThreads;
      yield* outbox.enqueue([
        {
          id: "first-finalization-task",
          commandId: CommandId.make("first-finalization-task"),
          threadId,
          request: {
            type: "plugin.task",
            pluginId,
            releaseId: "domain-v1",
            domainId,
            stateVersion: 1,
            scope,
            task: {
              localId: taskDeclaration.localId,
              version: taskDeclaration.version,
              key: "first-finalization-task",
              serializationKey: "counter-maintenance",
              payload: { text: "Completed result" },
            },
            policy: taskDeclaration,
          },
        },
      ]);
      const claim = yield* claimTask();
      const preparation = yield* commits.prepareTask(claim);
      expect(preparation.snapshot.revision).toBe(0);
      expect(
        yield* commits.completeTask({
          ...preparation,
          claim,
          plan: completionPlan(preparation.snapshot, "First task completed"),
        }),
      ).toBe(true);
      expect(Option.getOrThrow(yield* outbox.get(claim.taskId)).status).toBe("succeeded");
      expect(yield* commits.snapshot({ pluginId, domainId, scope })).toMatchObject({
        revision: 1,
        state: { count: 1 },
      });
      expect(
        yield* commits.completeTask({
          ...preparation,
          claim,
          plan: completionPlan(preparation.snapshot, "Duplicate completion"),
        }),
      ).toBe(false);
      expect(yield* commits.snapshot({ pluginId, domainId, scope })).toMatchObject({
        revision: 1,
        state: { count: 1 },
      });
    }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );

  it.effect(
    "fences stale leases and generations and atomically settles a task with its outcome",
    () =>
      Effect.gen(function* () {
        let failSettlement = false;
        yield* Effect.gen(function* () {
          const commits = yield* DomainCommit.DomainCommit;
          const registry = yield* TaskRegistry.TaskRegistry;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const oldScope = yield* Scope.make();
          yield* registry.register(
            yield* register().pipe(Effect.provideService(Scope.Scope, oldScope)),
          );
          yield* seedThreads;
          yield* commits.execute(command("completion"), principal);
          yield* commits.execute(command("completion-sibling"), principal);
          const oldClaim = yield* claimTask();
          const oldPreparation = yield* commits.prepareTask(oldClaim);
          const before = yield* readOutcome("completion", "completion-sibling");
          expect(
            yield* commits.completeTask({
              ...oldPreparation,
              claim: { ...oldClaim, workerId: "wrong-worker" },
              plan: completionPlan(oldPreparation.snapshot, "Stale worker"),
            }),
          ).toBe(false);
          expect(yield* readOutcome("completion", "completion-sibling")).toEqual(before);

          expect(
            yield* outbox.retry({
              effectId: oldClaim.taskId,
              workerId: oldClaim.workerId,
              attemptCount: oldClaim.attempt,
              delayMs: 0,
              error: "Reclaiming the same worker's lease",
            }),
          ).toBe(true);
          const nextClaim = yield* claimTask();
          expect(nextClaim.taskId).toBe(oldClaim.taskId);
          expect(nextClaim.attempt).toBe(oldClaim.attempt + 1);
          const afterReclaim = yield* readOutcome("completion", "completion-sibling");
          expect(
            yield* commits.completeTask({
              ...oldPreparation,
              claim: oldClaim,
              plan: completionPlan(oldPreparation.snapshot, "Stale attempt"),
            }),
          ).toBe(false);
          expect(yield* readOutcome("completion", "completion-sibling")).toEqual(afterReclaim);

          const nextPreparation = yield* commits.prepareTask(nextClaim);
          yield* Scope.close(oldScope, Exit.void);
          yield* registry.register(yield* register(domain(), "replacement-generation"));
          expect(
            yield* commits.completeTask({
              ...nextPreparation,
              claim: nextClaim,
              plan: completionPlan(nextPreparation.snapshot, "Stale generation"),
            }),
          ).toBe(false);
          expect(yield* readOutcome("completion", "completion-sibling")).toEqual(afterReclaim);
          expect(
            yield* outbox.retry({
              effectId: nextClaim.taskId,
              workerId: nextClaim.workerId,
              attemptCount: nextClaim.attempt,
              delayMs: 0,
              error: "The handler generation was replaced",
            }),
          ).toBe(true);
          const claim = yield* claimTask();
          expect(claim).toMatchObject({
            taskId: oldClaim.taskId,
            generation: "replacement-generation",
            attempt: 3,
          });
          const preparation = yield* commits.prepareTask(claim);
          const normalPlan = completionPlan(preparation.snapshot, "Task committed");
          const completion = {
            ...preparation,
            claim,
            plan: {
              ...normalPlan,
              intents: [...normalPlan.intents, { type: "work.cancel" as const }],
            },
          };
          const beforeCompletion = yield* readOutcome("completion", "completion-sibling");
          failSettlement = true;
          expect((yield* commits.completeTask(completion).pipe(Effect.flip)).reason).toBe(
            "storage",
          );
          expect(yield* readOutcome("completion", "completion-sibling")).toEqual(beforeCompletion);
          expect(yield* commits.completeTask(completion)).toBe(true);
          expect(Option.getOrThrow(yield* outbox.get(claim.taskId)).status).toBe("succeeded");
          const allTasks = [
            ...(yield* outbox.listByCommandId(CommandId.make("completion"))),
            ...(yield* outbox.listByCommandId(CommandId.make("completion-sibling"))),
          ];
          expect(
            allTasks.filter(({ id }) => id !== claim.taskId).map(({ status }) => status),
          ).toEqual(["cancelled"]);
          expect(yield* commits.snapshot({ pluginId, domainId, scope })).toMatchObject({
            revision: 3,
            state: { count: 3 },
          });
          expect(
            (yield* commits.readCommitted({ pluginId, domainId, scope })).map(
              ({ revision }) => revision,
            ),
          ).toEqual([1, 2, 3]);
          const settled = yield* readOutcome("completion", "completion-sibling");
          expect(yield* commits.completeTask(completion)).toBe(false);
          expect(yield* readOutcome("completion", "completion-sibling")).toEqual(settled);
        }).pipe(
          Effect.provide(
            testLayer({
              wrapOutbox: (delegate) => ({
                ...delegate,
                succeedFenced: (fence) =>
                  delegate.succeedFenced(fence).pipe(
                    Effect.tap(() =>
                      Effect.suspend(() => {
                        if (!failSettlement) return Effect.void;
                        failSettlement = false;
                        return Effect.fail(
                          new EffectOutbox.EffectOutboxError({ operation: "fixture-settlement" }),
                        );
                      }),
                    ),
                  ),
              }),
            }),
          ),
        );
      }).pipe(Effect.scoped),
  );

  it.effect("deleting a relation target leaves its surviving owner mutable", () =>
    Effect.gen(function* () {
      const commits = yield* DomainCommit.DomainCommit;
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* register();
      yield* seedThreads;
      const replacementId = ThreadId.make("thread:replacement-related");
      yield* sink.write({
        events: [
          {
            id: EventId.make("replacement-created"),
            type: "thread.created",
            threadId: replacementId,
            occurredAt: now,
            payload: thread(replacementId),
          },
        ],
      });
      yield* commits.execute(command("before-target-delete"), principal);
      yield* sink.commitCommand({
        commandId: CommandId.make("delete-target"),
        threadId: relatedThreadId,
        commandType: "thread.delete",
        acceptedAt: now,
        events: [
          {
            id: EventId.make("target-deleted"),
            type: "thread.deleted",
            threadId: relatedThreadId,
            occurredAt: now,
            payload: { ...thread(relatedThreadId), deletedAt: now },
          },
        ],
        effects: [],
      });
      expect(yield* commits.snapshot({ pluginId, domainId, scope })).toMatchObject({
        revision: 1,
        state: { count: 1 },
        relations: [],
      });
      const result = yield* commits.execute(
        command("after-target-delete", { targetThreadId: replacementId }),
        principal,
      );
      expect(result).toMatchObject({ revision: 2, value: { count: 2 } });
      expect(yield* commits.snapshot({ pluginId, domainId, scope })).toMatchObject({
        relations: [{ localId: "related", targetThreadId: replacementId }],
      });
      expect(yield* outbox.listByCommandId(CommandId.make("before-target-delete"))).toMatchObject([
        { status: "pending", attemptCount: 0 },
      ]);
    }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );

  it.effect(
    "host Stop cancels running and pending work and owned relations without loading the plugin",
    () =>
      Effect.gen(function* () {
        const commits = yield* DomainCommit.DomainCommit;
        const registry = yield* TaskRegistry.TaskRegistry;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sink = yield* EventSink.EventSinkV2;
        const pluginScope = yield* Scope.make();
        yield* registry.register(
          yield* register().pipe(Effect.provideService(Scope.Scope, pluginScope)),
        );
        yield* seedThreads;
        yield* commits.execute(command("running"), principal);
        const running = yield* claimTask();
        const preparation = yield* commits.prepareTask(running);
        yield* commits.execute(command("pending"), principal);
        yield* commits.execute(
          command(
            "unrelated",
            { targetThreadId: threadId },
            {
              scope: { ...scope, threadId: relatedThreadId },
            },
          ),
          principal,
        );
        yield* Scope.close(pluginScope, Exit.void);
        expect(registry.available()).toEqual([]);
        const notified = yield* outbox
          .awaitCancellation(running.taskId)
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const stopped = yield* sink.commitCommand({
          commandId: CommandId.make("host-emergency-stop"),
          threadId,
          commandType: "thread.stop",
          acceptedAt: now,
          events: [],
          effects: [],
        });
        yield* Fiber.join(notified);
        expect(stopped).toMatchObject({ committed: true, cancelledEffectCount: 2 });
        expect(Option.getOrThrow(yield* outbox.get(running.taskId)).status).toBe("cancelled");
        expect(yield* outbox.listByCommandId(CommandId.make("pending"))).toMatchObject([
          { status: "cancelled", attemptCount: 0 },
        ]);
        expect(yield* outbox.listByCommandId(CommandId.make("unrelated"))).toMatchObject([
          { status: "pending", attemptCount: 0 },
        ]);
        expect(
          yield* commits.snapshot({
            pluginId,
            domainId,
            scope: { ...scope, threadId: relatedThreadId },
          }),
        ).toMatchObject({ relations: [{ localId: "related", targetThreadId: threadId }] });
        expect(yield* commits.snapshot({ pluginId, domainId, scope })).toMatchObject({
          revision: 2,
          state: { count: 2 },
          relations: [],
        });
        const stoppedOutcome = yield* readOutcome("running", "pending", "unrelated");
        yield* registry.register(yield* register());
        expect(
          yield* commits.completeTask({
            ...preparation,
            claim: running,
            plan: completionPlan(preparation.snapshot, "Late result after Stop"),
          }),
        ).toBe(false);
        expect(yield* readOutcome("running", "pending", "unrelated")).toEqual(stoppedOutcome);
      }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );

  it.effect(
    "commits the plan of a task whose key is reused after its previous run was pruned",
    () =>
      Effect.gen(function* () {
        const commits = yield* DomainCommit.DomainCommit;
        const registry = yield* TaskRegistry.TaskRegistry;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* registry.register(yield* register());
        yield* seedThreads;
        yield* commits.execute(command("first"), principal);
        const firstClaim = yield* claimTask();
        const firstPreparation = yield* commits.prepareTask(firstClaim);
        expect((yield* commits.prepareTask(firstClaim)).allocatedIds).toEqual(
          firstPreparation.allocatedIds,
        );
        const followOn = (key: string) => ({
          localId: taskDeclaration.localId,
          version: taskDeclaration.version,
          key,
          serializationKey: "counter-maintenance",
          payload: { text: "Follow-on" },
        });
        expect(
          yield* commits.completeTask({
            ...firstPreparation,
            claim: firstClaim,
            plan: {
              ...completionPlan(firstPreparation.snapshot, "First run"),
              jobs: [followOn(firstPreparation.allocatedIds[0]!)],
            },
          }),
        ).toBe(true);
        expect(Option.getOrThrow(yield* outbox.get(firstClaim.taskId)).status).toBe("succeeded");

        yield* TestClock.adjust("1 day");
        const firstChild = yield* claimTask();
        expect(
          yield* outbox.succeedFenced({
            effectId: firstChild.taskId,
            workerId: firstChild.workerId,
            attemptCount: firstChild.attempt,
          }),
        ).toBe(true);
        yield* TestClock.adjust("145 hours");
        expect(yield* outbox.pruneSettled).toBe(1);
        expect(Option.isNone(yield* outbox.get(firstClaim.taskId))).toBe(true);
        expect(Option.getOrThrow(yield* outbox.get(firstChild.taskId)).status).toBe("succeeded");

        yield* commits.execute(command("second", { taskKey: "first" }), principal);
        const secondClaim = yield* claimTask();
        expect(secondClaim.taskId).toBe(firstClaim.taskId);
        const secondPreparation = yield* commits.prepareTask(secondClaim);
        expect(
          yield* commits.completeTask({
            ...secondPreparation,
            claim: secondClaim,
            plan: {
              ...completionPlan(secondPreparation.snapshot, "Second run"),
              jobs: [followOn(secondPreparation.allocatedIds[0]!)],
            },
          }),
        ).toBe(true);
        const secondChild = yield* claimTask();
        expect(secondChild.taskId).not.toBe(firstChild.taskId);
        const afterSecond = yield* readOutcome("first", "second");
        const snapshot = Option.getOrThrow(Option.fromNullishOr(afterSecond.snapshot));
        const notices = afterSecond.events
          .map(({ event }) => event)
          .filter((event) => event.type === "turn-item.updated")
          .map((event) => (event.payload as { message: string }).message);
        expect({
          revision: snapshot.revision,
          notices,
        }).toEqual({
          revision: 4,
          notices: ["Notice first", "First run", "Notice second", "Second run"],
        });
      }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );
});
