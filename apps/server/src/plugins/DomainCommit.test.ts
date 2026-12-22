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
  ProjectId,
  ProviderInstanceId,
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
import { FeatureServiceInvocation } from "@t3tools/plugin-api/feature-services";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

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
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DomainCommit from "./DomainCommit.ts";
import * as DomainRegistry from "./DomainRegistry.ts";
import * as DomainStore from "./DomainStore.ts";
import * as TaskRegistry from "./TaskRegistry.ts";
import * as FeatureProjectWorkers from "./FeatureProjectWorkers.ts";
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

const Summary = Schema.NullOr(
  Schema.Struct({ source: Schema.Struct({ revision: Schema.Int }), text: Schema.String }),
);
const summaryDomain = (localId: string, derived = true): FeatureDomainImplementation => ({
  declaration: {
    localId,
    stateVersion: 1,
    commands: [{ localId: "summarize", version: "1" }],
    events: [],
    tasks: [],
  },
  ...(derived && {
    projectDerivation: { collectionId: "facts", revisionPath: ["source", "revision"] as const },
  }),
  state: Summary,
  initialState: null,
  commands: [
    defineFeatureDomainCommand({
      localId: "summarize",
      version: "1",
      input: Schema.Struct({ revision: Schema.Int }),
      output: Schema.Null,
      error: Schema.Never,
      decide: ({ command }) =>
        Result.succeed({
          state: { source: command, text: `Summary of ${command.revision}` },
          events: [],
          intents: [],
          jobs: [],
          result: null,
        }),
    }),
  ],
  events: [],
  tasks: [],
});

const RetractInput = Schema.Struct({
  target: Schema.String,
  receiptRevision: Schema.Int,
  change: Schema.Literals(["delete", "put"]),
});
const sourceDomain: FeatureDomainImplementation = {
  declaration: {
    localId: domainId,
    stateVersion: 1,
    commands: [
      { localId: "save", version: "1" },
      { localId: "retract", version: "1" },
    ],
    events: [],
    tasks: [],
  },
  projectDerivation: { collectionId: "facts", revisionPath: ["count"] },
  state: Counter,
  initialState: { count: 0 },
  commands: [
    defineFeatureDomainCommand({
      localId: "save",
      version: "1",
      input: Schema.Struct({ revision: Schema.Int }),
      output: Counter,
      error: Schema.Never,
      decide: ({ command }) =>
        Result.succeed({
          state: { count: command.revision },
          events: [],
          intents: [],
          jobs: [],
          projectWrites: [
            {
              collectionId: "facts",
              mutationId: `save-${command.revision}`,
              expectedRevision: command.revision - 1,
              changes: [{ type: "put", key: "entry", value: { count: command.revision } }],
            },
          ],
          result: { count: command.revision },
        }),
    }),
    defineFeatureDomainCommand({
      localId: "retract",
      version: "1",
      input: RetractInput,
      output: Counter,
      error: Schema.Never,
      decide: ({ command }) =>
        Result.succeed({
          state: { count: 0 },
          events: [],
          intents: [
            {
              type: "receipt.erase",
              collectionId: "facts",
              revision: command.receiptRevision,
              retainResultFor: [],
            },
            {
              type: "derived-state.erase",
              domainId: command.target,
              collectionId: "facts",
              revision: 1,
            },
          ],
          jobs: [],
          projectWrites: [
            {
              collectionId: "facts",
              mutationId: "retract",
              expectedRevision: 2,
              changes: [
                command.change === "delete"
                  ? { type: "delete", key: "entry" }
                  : { type: "put", key: "entry", value: { count: 3 } },
              ],
            },
          ],
          result: { count: 0 },
        }),
    }),
  ],
  events: [],
  tasks: [],
};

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
      const query: FeatureProjectWorkers.QueryProjectWorker = (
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

  it.effect(
    "retracting a source resets its summaries with the receipt and fences late writes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "domain-retraction-" });
        const host = testLayer({ filename: `${directory}/state.sqlite` });
        const registerAll = Effect.gen(function* () {
          const registry = yield* DomainRegistry.DomainRegistry;
          const projectStorage = bindValidationStorage(
            yield* FeatureProjectStorageStore.FeatureProjectStorageStore,
          );
          for (const domain of [
            sourceDomain,
            summaryDomain("summary"),
            summaryDomain("notes", false),
          ])
            yield* registry.register({
              pluginId,
              releaseId: "domain-v1",
              generation,
              domain,
              projectStorage,
            });
          return yield* DomainCommit.DomainCommit;
        });
        const run = (id: string, commandName: string, input: PluginCommandInput["input"]) =>
          command(id, {}, { commandName, input });
        const summarize = (threadScope: typeof scope, revision: number, expectedRevision = 0) =>
          command(
            `summarize:${threadScope.threadId}:${expectedRevision}`,
            {},
            {
              domainId: "summary",
              commandName: "summarize",
              scope: threadScope,
              input: { revision },
              expectedRevision,
            },
          );
        const current = { ...scope, threadId: relatedThreadId };
        const foreign = { environmentId, projectId: otherProjectId, threadId: otherThreadId };
        const summaries = Effect.gen(function* () {
          const commits = yield* DomainCommit.DomainCommit;
          return yield* Effect.forEach([scope, current, foreign], (target) =>
            commits
              .snapshot({ pluginId, domainId: "summary", scope: target })
              .pipe(Effect.map(({ revision, state }) => ({ revision, state }))),
          );
        });
        const summary = (revision: number) => ({
          revision: 1,
          state: { source: { revision }, text: `Summary of ${revision}` },
        });
        const retract = { target: "summary", receiptRevision: 1, change: "delete" };

        yield* Effect.gen(function* () {
          yield* seedThreads;
          const commits = yield* registerAll;
          const store = yield* DomainStore.DomainStore;
          yield* commits.execute(run("save-1", "save", { revision: 1 }), principal);
          yield* commits.execute(run("save-2", "save", { revision: 2 }), principal);
          yield* commits.execute(summarize(scope, 1), principal);
          yield* commits.execute(summarize(current, 2), principal);
          yield* commits.execute(summarize(foreign, 1), principal);
          const saved = yield* store.receipt(pluginId, domainId, "save-1");

          for (const [reason, invalid] of Object.entries({
            "unregistered target": { ...retract, target: "missing" },
            "target without a declared source": { ...retract, target: "notes" },
            "its own domain": { ...retract, target: domainId },
            "another revision's receipt": { ...retract, receiptRevision: 2 },
            "a source that is not deleted": { ...retract, change: "put" },
          })) {
            const refused = yield* commits
              .execute(run(`refused:${reason}`, "retract", invalid), principal)
              .pipe(Effect.flip);
            expect(refused.code, reason).toBe("invalid-input");
          }
          expect(yield* summaries).toEqual([summary(1), summary(2), summary(1)]);
          expect(yield* store.receipt(pluginId, domainId, "save-1")).toEqual(saved);

          yield* commits.execute(run("retract", "retract", retract), principal);
          expect(yield* summaries).toEqual([{ revision: 2, state: null }, summary(2), summary(1)]);
          expect(yield* store.receipt(pluginId, domainId, "save-1")).toMatchObject({
            value: null,
            erased: true,
          });
        }).pipe(Effect.provide(host), Effect.scoped);

        yield* Effect.gen(function* () {
          const commits = yield* registerAll;
          expect(
            yield* commits.execute(summarize(scope, 1, 1), principal).pipe(Effect.flip),
          ).toMatchObject({ code: "conflict" });
          expect(yield* summaries).toEqual([{ revision: 2, state: null }, summary(2), summary(1)]);
        }).pipe(Effect.provide(host), Effect.scoped);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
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
});
