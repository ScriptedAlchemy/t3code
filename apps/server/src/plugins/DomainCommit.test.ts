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
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type { PluginCommandInput } from "@t3tools/contracts/plugins";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  implementFeatureProjectCommand,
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
import { FeatureProjectStorageWriter } from "@t3tools/plugin-api/feature-project-storage";
import {
  FeatureProjectWorker,
  FeatureProjectWorkerError,
} from "@t3tools/plugin-api/feature-project-workers";
import { FeatureServiceInvocation } from "@t3tools/plugin-api/feature-services";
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
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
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
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as DomainCommit from "./DomainCommit.ts";
import * as DomainRegistry from "./DomainRegistry.ts";
import * as DomainStore from "./DomainStore.ts";
import * as TaskRegistry from "./TaskRegistry.ts";
import * as ProjectRepositories from "./FeatureProjectRepositories.ts";
import * as FeatureProjectWorkers from "./FeatureProjectWorkers.ts";
import * as WorkerResources from "./FeatureWorkerResources.ts";
import * as FeatureProjectStorageStore from "./FeatureProjectStorageStore.ts";
import { BeforeCommit, pausableSql } from "./testing/pausableCommit.fixture.ts";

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
    claimCommit: () => () => {},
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
    readonly pausable?: boolean;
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
  ).pipe(
    Layer.provideMerge(options.pausable ? pausableSql.pipe(Layer.provide(database)) : database),
  );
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
      claimId: task.claimId,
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

// One command writes the next count to two project collections. Each input
// is the revision that command expects its collection to be at.
const registerProjectWrites = Effect.gen(function* () {
  const registry = yield* DomainRegistry.DomainRegistry;
  const storage = yield* FeatureProjectStorageStore.FeatureProjectStorageStore;
  const implementation = domain();
  yield* registry.register({
    pluginId,
    releaseId: "domain-v1",
    generation,
    projectStorage: storage.bind({
      pluginId,
      environmentId,
      isCurrent: () => true,
      collections: ["first", "second"].map((localId) => ({
        declaration: { localId, schemaVersion: 1, minimumReaderVersion: 1, migrations: [] },
        schema: Counter,
        migrations: [],
      })),
    }),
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
              intents: [],
              jobs: [],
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
});

const writeProjects = (id: string, first: number, second: number) =>
  DomainCommit.DomainCommit.pipe(
    Effect.flatMap((commits) =>
      commits.execute(
        command(id, {}, { commandName: "project-write", input: { first, second } }),
        principal,
      ),
    ),
  );

// Everything a project-write command can change: domain state, observations,
// events and receipts, plus the collection revisions, records and mutation receipts.
const readProjectWrites = Effect.fn("DomainCommitTest.readProjectWrites")(function* (
  ...commandIds: string[]
) {
  const sql = yield* SqlClient.SqlClient;
  return {
    domain: yield* readOutcome(...commandIds),
    collections: yield* sql`SELECT collection_id, revision FROM plugin_project_collections
      ORDER BY collection_id`,
    records: yield* sql`SELECT collection_id, record_key, value_json FROM plugin_project_records
      ORDER BY collection_id`,
    commits: yield* sql`SELECT collection_id, command_id, actor_session_id, revision
      FROM plugin_project_commits ORDER BY collection_id, revision`,
  };
});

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

  it.effect("a validator reads only a repository registered for its own thread", () =>
    Effect.gen(function* () {
      const commits = yield* DomainCommit.DomainCommit;
      const registry = yield* DomainRegistry.DomainRegistry;
      const pluginScope = yield* Scope.fork(yield* Effect.scope);
      const bound: unknown[] = [];
      const asked: string[] = [];
      const implementation = validatedDomain(({ command, queryProjectWorker }) =>
        Effect.gen(function* () {
          const held = yield* queryProjectWorker("index", "facts", "lookup", command.text);
          if (held !== true) return yield* Effect.fail("conflict" as const);
        }),
      );
      const register = (withRepositories: boolean) =>
        registry
          .register({
            pluginId,
            releaseId: "domain-v1",
            generation,
            domain: implementation,
            getQueryWorker: () => () =>
              Effect.die("A named repository never reaches the thread checkout"),
            ...(withRepositories && {
              bindThreadRepositoryQuery: ({ scope: threadScope, workspaceRoot, worktreePath }) => {
                bound.push({ threadScope, workspaceRoot, worktreePath });
                return (_worker, _resource, _value, repositoryId) => {
                  asked.push(repositoryId);
                  // T3 lists only the thread's own repositories. Any other ID selects none.
                  return repositoryId === "repository-a"
                    ? Effect.succeed(true)
                    : Effect.fail(new FeatureProjectWorkerError({ reason: "unavailable" }));
                };
              },
            }),
          })
          .pipe(Scope.provide(pluginScope));
      yield* seedThreads;
      yield* register(true);
      expect(
        yield* commits.execute(
          command("named-repository", { text: "repository-a" }),
          validationPrincipal,
        ),
      ).toMatchObject({ revision: 1, replayed: false });
      expect(bound).toEqual([
        { threadScope: scope, workspaceRoot: `/workspace/${projectId}`, worktreePath: null },
      ]);
      const foreign = yield* commits
        .execute(command("foreign-repository", { text: "repository-b" }), validationPrincipal)
        .pipe(Effect.flip);
      expect(foreign.code).toBe("unavailable");
      expect(asked).toEqual(["repository-a", "repository-b"]);
      yield* Scope.close(pluginScope, Exit.void);
    }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );

  it.effect("a host that cannot list repositories refuses a named one", () =>
    Effect.gen(function* () {
      const commits = yield* DomainCommit.DomainCommit;
      const registry = yield* DomainRegistry.DomainRegistry;
      const pluginScope = yield* Scope.fork(yield* Effect.scope);
      const implementation = validatedDomain(({ command, queryProjectWorker }) =>
        queryProjectWorker("index", "facts", "lookup", command.text).pipe(Effect.asVoid),
      );
      yield* registry
        .register({
          pluginId,
          releaseId: "domain-v1",
          generation,
          domain: implementation,
          getQueryWorker: () => () =>
            Effect.die("A named repository never reaches the thread checkout"),
        })
        .pipe(Scope.provide(pluginScope));
      yield* seedThreads;
      const refused = yield* commits
        .execute(command("unlisted-repository", { text: "repository-a" }), validationPrincipal)
        .pipe(Effect.flip);
      expect(refused.code).toBe("unavailable");
      yield* Scope.close(pluginScope, Exit.void);
    }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );

  it.effect("refuses another session's receipt for the same command", () =>
    Effect.gen(function* () {
      const commits = yield* DomainCommit.DomainCommit;
      yield* seedThreads;
      yield* register();
      const request = command("session-bound");
      expect(yield* commits.execute(request, principal)).toMatchObject({
        revision: 1,
        replayed: false,
      });
      expect(
        yield* commits
          .execute(request, { ...principal, sessionId: "session:other" })
          .pipe(Effect.flip),
      ).toMatchObject({ code: "command-conflict" });
      expect(yield* commits.execute(request, principal)).toMatchObject({
        revision: 1,
        replayed: true,
      });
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

  it.effect("saves and forgets a project record without a thread", () =>
    Effect.gen(function* () {
      const registry = yield* DomainRegistry.DomainRegistry;
      const commits = yield* DomainCommit.DomainCommit;
      const store = yield* DomainStore.DomainStore;
      const sql = yield* SqlClient.SqlClient;
      const projectStorage = bindValidationStorage(
        yield* FeatureProjectStorageStore.FeatureProjectStorageStore,
      );
      let duringValidation: Effect.Effect<void> = Effect.void;
      const definition = {
        version: "1",
        scope: "project",
        input: Schema.Struct({ revision: Schema.Int }),
        output: Schema.Null,
        error: Schema.Never,
      } as const;
      const commands = [
        implementFeatureProjectCommand(
          { ...definition, localId: "save-fact" },
          ({ command }) =>
            Result.succeed({
              result: null,
              projectWrites: [
                {
                  collectionId: "facts",
                  mutationId: "save",
                  expectedRevision: command.revision,
                  changes: [{ type: "put", key: "entry", value: { count: command.revision } }],
                },
              ],
            }),
          ({ command, readProjectRecord }) =>
            Effect.gen(function* () {
              const read = yield* readProjectRecord!("facts", "entry");
              yield* duringValidation;
              if (read.revision !== command.revision)
                return yield* Effect.fail("conflict" as const);
            }),
        ),
        implementFeatureProjectCommand({ ...definition, localId: "forget-fact" }, ({ command }) =>
          Result.succeed({
            result: null,
            intents: [
              {
                type: "receipt.erase",
                collectionId: "facts",
                revision: command.revision,
                retainResultFor: [],
              },
            ],
            projectWrites: [
              {
                collectionId: "facts",
                mutationId: "forget",
                expectedRevision: command.revision,
                changes: [{ type: "delete", key: "entry" }],
              },
            ],
          }),
        ),
      ];
      const original = domain();
      const declaration = {
        ...original.declaration,
        commands: commands.map(({ localId, version, scope }) => ({ localId, version, scope })),
      };
      yield* registry.register({
        pluginId,
        releaseId: "domain-v1",
        generation,
        projectStorage,
        domain: validateFeatureDomainImplementation(
          { ...original, declaration, commands },
          declaration,
        ),
      });
      yield* seedThreads;
      const run = (
        id: string,
        commandName: string,
        revision: number,
        caller = validationPrincipal,
      ) =>
        commits.execute(
          command(
            id,
            {},
            {
              commandName,
              scope: { type: "project", environmentId, projectId },
              input: { revision },
            },
          ),
          caller,
        );
      const code = (effect: ReturnType<typeof run>) =>
        effect.pipe(
          Effect.flip,
          Effect.map((error) => error.code),
        );
      const archive = (archivedAt: string | null) =>
        sql`UPDATE projection_projects SET archived_at = ${archivedAt}
          WHERE project_id = ${projectId}`.pipe(Effect.asVoid, Effect.orDie);

      // Validation reads the project's records and files, so operating alone is not enough.
      expect(yield* code(run("unread", "save-fact", 0, principal))).toBe("forbidden");
      expect(yield* run("save", "save-fact", 0)).toMatchObject({ revision: 0, replayed: false });
      expect(yield* code(run("stale", "save-fact", 0))).toBe("conflict");

      duringValidation = archive("2026-12-01T00:00:00.000Z");
      expect(yield* code(run("archived-during", "save-fact", 1))).toBe("unavailable");
      expect(yield* code(run("archived", "save-fact", 1))).toBe("invalid-scope");
      yield* archive(null);

      yield* run("forget", "forget-fact", 1);
      expect(yield* store.receipt(pluginId, domainId, "save")).toMatchObject({
        value: null,
        erased: true,
        scope: { type: "project", projectId },
      });
      expect(yield* sql`SELECT record_key FROM plugin_project_records`).toEqual([]);
      expect(yield* sql`SELECT thread_id FROM plugin_domain_aggregates`).toEqual([]);
    }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );

  it.effect.each(["thread", "project"] as const)(
    "a %s command saves a thread wake with its write, once per key",
    (kind) =>
      Effect.gen(function* () {
        const registry = yield* DomainRegistry.DomainRegistry;
        const commits = yield* DomainCommit.DomainCommit;
        const sql = yield* SqlClient.SqlClient;
        const projectStorage = bindValidationStorage(
          yield* FeatureProjectStorageStore.FeatureProjectStorageStore,
        );
        const senders: unknown[] = [];
        const WakeInput = Schema.Struct({
          target: ThreadId,
          key: Schema.String,
          revision: Schema.Int,
        });
        const plan = ({ target, key, revision }: typeof WakeInput.Type) => ({
          result: null,
          intents: [
            {
              type: "thread.wake" as const,
              threadId: target,
              key,
              summary: "Work is left",
              text: "Go on.",
            },
          ],
          projectWrites: [
            {
              collectionId: "facts",
              mutationId: `save-${revision}`,
              expectedRevision: revision,
              changes: [{ type: "put" as const, key: "entry", value: { count: revision } }],
            },
          ] as const,
        });
        const definition = {
          localId: "wake",
          version: "1",
          input: WakeInput,
          output: Schema.Null,
          error: Schema.Never,
        } as const;
        const wake =
          kind === "project"
            ? implementFeatureProjectCommand(
                { ...definition, scope: "project" },
                ({ command, principal }) => {
                  senders.push(principal);
                  return Result.succeed(plan(command));
                },
              )
            : defineFeatureDomainCommand({
                ...definition,
                decide: ({ command, principal, snapshot }) => {
                  senders.push(principal);
                  return Result.succeed({
                    ...plan(command),
                    state: snapshot.state,
                    events: [],
                    jobs: [],
                  });
                },
              });
        const original = domain();
        const declaration = {
          ...original.declaration,
          commands: [
            {
              localId: "wake",
              version: "1",
              ...(kind === "project" ? { scope: "project" as const } : {}),
            },
          ],
        };
        const registerWake = (wakesThreads: boolean) =>
          registry.register({
            pluginId,
            releaseId: "domain-v1",
            generation,
            projectStorage,
            wakesThreads,
            domain: validateFeatureDomainImplementation(
              { ...original, declaration, commands: [wake] },
              declaration,
            ),
          });
        yield* seedThreads;
        const run = (
          id: string,
          input: typeof WakeInput.Type,
          caller: Parameters<typeof commits.execute>[1] = principal,
          options?: Parameters<typeof commits.execute>[2],
        ) =>
          commits.execute(
            command(
              id,
              {},
              {
                commandName: "wake",
                input,
                ...(kind === "project"
                  ? { scope: { type: "project" as const, environmentId, projectId } }
                  : {}),
              },
            ),
            caller,
            options,
          );
        const saved = Effect.gen(function* () {
          const wakes = yield* sql<{ thread_id: string; payload_json: string }>`
            SELECT thread_id, payload_json FROM orchestration_v2_effect_outbox
            WHERE effect_type = 'plugin.wake' ORDER BY rowid`;
          const [collection] = yield* sql<{ revision: number }>`
            SELECT revision FROM plugin_project_collections WHERE collection_id = 'facts'`;
          return {
            revision: collection?.revision ?? 0,
            wakes: wakes.map(({ thread_id, payload_json }) => {
              // No thread waits behind the row, so a version that cannot read it blocks nothing.
              expect(thread_id).toMatch(/^plugin-wake:/);
              return JSON.parse(payload_json) as Record<string, unknown>;
            }),
          };
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* registerWake(false);
            const undeclared = { target: relatedThreadId, key: "a", revision: 0 };
            expect(yield* run("undeclared", undeclared).pipe(Effect.flip)).toMatchObject({
              code: "invalid-input",
            });
          }),
        );
        yield* registerWake(true);
        expect(
          yield* run("elsewhere", { target: otherThreadId, key: "a", revision: 0 }).pipe(
            Effect.flip,
          ),
        ).toMatchObject({ code: "invalid-scope" });
        expect(yield* saved).toEqual({ revision: 0, wakes: [] });

        // An agent's command, then a person's, then the agent's key again.
        const agent = { ...principal, callerThreadId: otherThreadId };
        yield* run("agent", { target: relatedThreadId, key: "a", revision: 0 }, agent);
        yield* run("person", { target: relatedThreadId, key: "b", revision: 1 }, principal, {
          requestedByPerson: true,
        });
        yield* run("again", { target: relatedThreadId, key: "a", revision: 2 }, agent);
        const request = {
          type: "plugin.wake",
          threadId: relatedThreadId,
          projectId,
          pluginId,
          summary: "Work is left",
          text: "Go on.",
          requestedAt: expect.any(String),
        };
        expect(yield* saved).toEqual({
          revision: 3,
          wakes: [request, { ...request, requestedByPerson: true }],
        });
        const { sessionId } = principal;
        expect(senders.slice(-3)).toEqual([
          { sessionId, threadId: otherThreadId },
          { sessionId },
          { sessionId, threadId: otherThreadId },
        ]);
      }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );

  it.effect("a command can refuse when its plugin has no such record", () =>
    Effect.gen(function* () {
      const registry = yield* DomainRegistry.DomainRegistry;
      const commits = yield* DomainCommit.DomainCommit;
      const projectStorage = bindValidationStorage(
        yield* FeatureProjectStorageStore.FeatureProjectStorageStore,
      );
      const seen: Array<number | null> = [];
      const original = domain();
      const declaration = {
        ...original.declaration,
        commands: [{ localId: "forget", version: "1" }],
      };
      yield* registry.register({
        pluginId,
        releaseId: "domain-v1",
        generation,
        projectStorage,
        domain: validateFeatureDomainImplementation(
          {
            ...original,
            declaration,
            commands: [
              defineFeatureDomainCommand({
                localId: "forget",
                version: "1",
                input: Schema.Struct({ key: Schema.String }),
                output: Schema.Null,
                error: Schema.Literal("no such fact"),
                reads: ({ key }) => [{ collectionId: "facts", key }],
                decide: ({ command, records, snapshot }) => {
                  const [stored] = records!;
                  seen.push(stored!.record === null ? null : stored!.revision);
                  if (stored!.record === null) return Result.fail("no such fact" as const);
                  return Result.succeed({
                    state: snapshot.state,
                    events: [],
                    intents: [],
                    jobs: [],
                    result: null,
                    projectWrites: [
                      {
                        collectionId: "facts",
                        mutationId: "forget",
                        expectedRevision: stored!.revision,
                        changes: [{ type: "delete", key: command.key }],
                      },
                    ],
                  });
                },
              }),
            ],
          },
          declaration,
        ),
      });
      yield* seedThreads;
      yield* putValidationRecord(projectStorage, pluginId, projectId, 1);
      const forget = (id: string, key: string) =>
        commits.execute(command(id, {}, { commandName: "forget", input: { key } }), principal);
      expect(yield* forget("wrong", "missing").pipe(Effect.flip)).toMatchObject({
        code: "refused",
        pluginError: "no such fact",
      });
      yield* forget("right", "entry");
      expect(yield* forget("again", "entry").pipe(Effect.flip)).toMatchObject({ code: "refused" });
      expect(seen).toEqual([null, 1, null]);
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

  it.effect(
    "commits project collections with the domain receipt and rolls both back when the second conflicts",
    () =>
      Effect.gen(function* () {
        yield* seedThreads;
        yield* registerProjectWrites;
        expect(yield* writeProjects("project-initial", 0, 0)).toMatchObject({
          revision: 1,
          value: { count: 1 },
          replayed: false,
        });
        const initial = yield* readProjectWrites("project-initial", "project-conflict");
        expect(initial.domain.snapshot).toMatchObject({ revision: 1, state: { count: 1 } });
        expect(initial.domain.commands[0]!.receipt).not.toBeNull();
        expect(initial.collections).toEqual([
          { collection_id: "first", revision: 1 },
          { collection_id: "second", revision: 1 },
        ]);
        expect(initial.records).toEqual([
          { collection_id: "first", record_key: "value", value_json: '{"count":1}' },
          { collection_id: "second", record_key: "value", value_json: '{"count":1}' },
        ]);
        expect(initial.commits).toEqual(
          ["first", "second"].map((collection_id) => ({
            collection_id,
            command_id: "project-initial",
            actor_session_id: principal.sessionId,
            revision: 1,
          })),
        );

        // "first" is current at revision 1, but "second" is still expected at 0.
        expect(yield* writeProjects("project-conflict", 1, 0).pipe(Effect.flip)).toMatchObject({
          code: "conflict",
        });
        expect(yield* readProjectWrites("project-initial", "project-conflict")).toEqual(initial);

        // Nothing from the failed attempt is left to block or replay a corrected retry.
        expect(yield* writeProjects("project-conflict", 1, 1)).toMatchObject({
          revision: 2,
          value: { count: 2 },
          replayed: false,
        });
        const retried = yield* readProjectWrites("project-initial", "project-conflict");
        expect(retried.domain.snapshot).toMatchObject({ revision: 2, state: { count: 2 } });
        expect(retried.domain.commands[1]!.receipt).not.toBeNull();
        expect(retried.collections).toEqual([
          { collection_id: "first", revision: 2 },
          { collection_id: "second", revision: 2 },
        ]);
        expect(retried.records).toEqual([
          { collection_id: "first", record_key: "value", value_json: '{"count":2}' },
          { collection_id: "second", record_key: "value", value_json: '{"count":2}' },
        ]);

        expect(yield* writeProjects("project-conflict", 1, 1)).toMatchObject({
          revision: 2,
          value: { count: 2 },
          replayed: true,
        });
        expect(yield* readProjectWrites("project-initial", "project-conflict")).toEqual(retried);
      }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );

  it.effect(
    "rolls back project collections when the command fails after its domain receipt is persisted",
    () => {
      let failPersist = false;
      return Effect.gen(function* () {
        yield* seedThreads;
        yield* registerProjectWrites;
        yield* writeProjects("project-initial", 0, 0);
        const before = yield* readProjectWrites("project-initial", "project-late-failure");

        failPersist = true;
        expect(yield* writeProjects("project-late-failure", 1, 1).pipe(Effect.flip)).toMatchObject({
          code: "internal",
        });
        expect(yield* readProjectWrites("project-initial", "project-late-failure")).toEqual(before);

        failPersist = false;
        expect(yield* writeProjects("project-late-failure", 1, 1)).toMatchObject({
          revision: 2,
          value: { count: 2 },
          replayed: false,
        });
        expect(
          (yield* readProjectWrites("project-initial", "project-late-failure")).collections,
        ).toEqual([
          { collection_id: "first", revision: 2 },
          { collection_id: "second", revision: 2 },
        ]);
      }).pipe(
        Effect.provide(
          testLayer({
            wrapStore: (store) => ({
              ...store,
              persist: (write, sequence) =>
                store.persist(write, sequence).pipe(
                  Effect.filterOrFail(
                    () => !failPersist,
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
      );
    },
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
                    yield* outbox.cancelFenced(EffectOutbox.claimFence(job!, workerId));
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
        expect(calls).toEqual(
          absent
            ? []
            : [[projectId, "/worktree", "index", "facts", "foo", undefined, expect.anything()]],
        );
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

  it.effect("queues work with a replayable receipt without invalidating an active task", () =>
    Effect.gen(function* () {
      const commits = yield* DomainCommit.DomainCommit;
      const queue: FeatureDomainPlan = {
        enqueueOnly: true,
        state: { count: 1 },
        events: [],
        intents: [],
        jobs: [
          {
            localId: taskDeclaration.localId,
            version: 1,
            key: "next",
            serializationKey: "counter-maintenance",
            payload: { text: "next" },
          },
        ],
        result: { count: 1 },
      };
      const implementation = domain(undefined, {
        queue: () => Result.succeed(queue),
        mutate: () => Result.succeed({ ...queue, state: { count: 2 } }),
        notify: () =>
          Result.succeed({ ...queue, intents: [{ type: "notice.publish", text: "no" }] }),
      });
      yield* (yield* TaskRegistry.TaskRegistry).register(yield* register(implementation));
      yield* seedThreads;
      yield* commits.execute(command("pending"), principal);
      const claim = yield* claimTask();
      const preparation = yield* commits.prepareTask(claim);
      const changed = yield* commits.watchTaskSources(claim);
      const run = (commandName: string) =>
        commits.execute(command(commandName, {}, { commandName, input: {} }), principal);
      for (const name of ["mutate", "notify"]) {
        expect(yield* run(name).pipe(Effect.flip)).toMatchObject({ code: "invalid-input" });
      }
      expect(yield* run("queue")).toMatchObject({ revision: 1, replayed: false });
      expect(yield* run("queue")).toMatchObject({ revision: 1, replayed: true });
      expect(Deferred.isDoneUnsafe(changed)).toBe(false);
      expect((yield* readOutcome("queue")).commands[0]?.jobs).toHaveLength(1);
      expect(
        yield* commits.completeTask({
          ...preparation,
          claim,
          plan: completionPlan(preparation.snapshot, "done"),
        }),
      ).toBe(true);
      expect(Deferred.isDoneUnsafe(changed)).toBe(true);
      const next = yield* claimTask();
      expect(next.attempt).toBe(1);
      expect((yield* commits.prepareTask(next)).snapshot).toMatchObject({
        revision: 2,
        state: { count: 2 },
      });
    }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );

  it.effect("prepares a task from one read of its thread's revision", () => {
    let commitBetweenReads: Effect.Effect<void> = Effect.void;
    return Effect.gen(function* () {
      const commits = yield* DomainCommit.DomainCommit;
      const sink = yield* EventSink.EventSinkV2;
      yield* (yield* TaskRegistry.TaskRegistry).register(yield* register());
      yield* seedThreads;
      yield* commits.execute(command("pending"), principal);
      const claim = yield* claimTask();
      commitBetweenReads = sink
        .write({
          events: [
            {
              id: EventId.make("reply-started"),
              type: "thread.metadata-updated",
              threadId,
              occurredAt: now,
              payload: thread(threadId),
            },
          ],
        })
        .pipe(Effect.orDie, Effect.asVoid);
      const { commandScopeFence, coreRevisions } = yield* commits.prepareTask(claim);
      expect(coreRevisions.find((entry) => entry.threadId === threadId)?.revision).toBe(
        commandScopeFence.threadRevision,
      );
    }).pipe(
      Effect.provide(
        testLayer({
          wrapStore: (store) => ({
            ...store,
            coreRevisions: (ids) =>
              Effect.suspend(() => {
                const commit = commitBetweenReads;
                commitBetweenReads = Effect.void;
                return commit;
              }).pipe(Effect.andThen(store.coreRevisions(ids))),
          }),
        }),
      ),
      Effect.scoped,
    );
  });

  it.effect.each(["host action", "related thread", "thread wake"] as const)(
    "keeps the %s guard when a model answer can outlive its own thread revision",
    (guard) =>
      Effect.gen(function* () {
        const commits = yield* DomainCommit.DomainCommit;
        const sink = yield* EventSink.EventSinkV2;
        const registry = yield* DomainRegistry.DomainRegistry;
        yield* (yield* TaskRegistry.TaskRegistry).register(
          yield* registry.register({
            pluginId,
            releaseId: "domain-v1",
            generation,
            domain: domain(),
            wakesThreads: true,
          }),
        );
        yield* seedThreads;
        yield* commits.execute(command("pending"), principal);
        const claim = yield* claimTask();
        const preparation = yield* commits.prepareTask(claim);
        const changed = guard === "related thread" ? relatedThreadId : threadId;
        yield* sink.write({
          events: [
            {
              id: EventId.make("after-delivery"),
              type: "thread.metadata-updated",
              threadId: changed,
              occurredAt: now,
              payload: { ...thread(changed), title: "Changed after delivery" },
            },
          ],
        });
        const plan = completionPlan(preparation.snapshot, "Should not appear");
        const wake = {
          type: "thread.wake",
          threadId,
          key: "left",
          summary: "Work is left",
          text: "Go on.",
        } as const;
        const complete = commits.completeTask({
          ...preparation,
          claim,
          allowThreadAdvance: true,
          plan:
            guard === "host action"
              ? plan
              : { ...plan, intents: guard === "related thread" ? [] : [wake] },
        });
        if (guard === "thread wake") {
          // A wake writes nothing in the task's own thread, so that thread may have moved on.
          expect(yield* complete).toBe(true);
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const saved = Option.getOrThrow(
            yield* outbox.claimNext({ workerId: "w", lane: "turns" }),
          );
          expect(saved.request).toMatchObject({ type: "plugin.wake", threadId, pluginId });
          expect(saved.request).not.toHaveProperty("requestedByPerson");
          return;
        }
        if (guard === "host action") expect(yield* complete).toBe(false);
        else expect(yield* complete.pipe(Effect.flip)).toMatchObject({ reason: "conflict" });
        expect((yield* commits.snapshot({ pluginId, domainId, scope })).revision).toBe(1);
      }).pipe(Effect.provide(testLayer()), Effect.scoped),
  );

  it.effect.each([
    "new-event",
    "later-event",
    "moved",
    "intent",
    "related",
    "related-changed",
  ] as const)(
    "pins one fresh thread read for a data task while keeping the other guards (%s)",
    (change) =>
      Effect.gen(function* () {
        const commits = yield* DomainCommit.DomainCommit;
        const registry = yield* TaskRegistry.TaskRegistry;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sink = yield* EventSink.EventSinkV2;
        const original = domain();
        const related = change === "related" || change === "related-changed";
        const changedThreadId = change === "related-changed" ? relatedThreadId : threadId;
        const update = (id: string) =>
          sink.write({
            events: [
              {
                id: EventId.make(id),
                type: "thread.metadata-updated",
                threadId: changedThreadId,
                occurredAt: now,
                payload: {
                  ...thread(changedThreadId),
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
                  intents: related ? plan.intents : [],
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
        expect(refreshed).toEqual([change !== "moved" && change !== "related-changed", false]);
        expect((yield* commits.snapshot({ pluginId, domainId, scope })).revision).toBe(
          change === "new-event" || change === "related" ? 2 : 1,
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

  const heldCommit = Effect.fnUntraced(function* (
    reached: "COMMIT" | "the last check",
    then: Effect.Effect<void, SqlError.SqlError> = Effect.void,
  ) {
    const waiting = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const hold = Deferred.succeed(waiting, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
      Effect.uninterruptible,
    );
    return {
      hold,
      waiting: Deferred.await(waiting),
      release: Deferred.succeed(release, undefined),
      wrapSink: (sink: EventSink.EventSinkV2["Service"]): EventSink.EventSinkV2["Service"] => ({
        ...sink,
        commitFeatureCommand: (input) =>
          reached === "COMMIT"
            ? sink
                .commitFeatureCommand(input)
                .pipe(Effect.provideService(BeforeCommit, Effect.andThen(hold, then)))
            : Effect.andThen(hold, sink.commitFeatureCommand(input)),
      }),
    };
  });
  /** Sends the same command again until a commit that was held has settled. */
  const retryUntilSettled = (request: PluginCommandInput) =>
    Effect.flatMap(DomainCommit.DomainCommit, (commits) =>
      TestClock.withLive(
        commits.execute(request, principal).pipe(
          Effect.retry({
            while: (error) => error.code === "cancelled",
            schedule: Schedule.spaced("10 millis"),
            times: 200,
          }),
        ),
      ),
    );
  // Readers need a database file: in memory they would wait behind the held COMMIT.
  const databaseFile = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return path.join(
      yield* fs.makeTempDirectoryScoped({ prefix: "domain-commit-" }),
      "state.sqlite",
    );
  });

  it.effect.each(["stuck", "slow", "refused"] as const)(
    "turning a plugin off answers its command truthfully (%s)",
    (database) =>
      Effect.gen(function* () {
        const held = yield* heldCommit(database === "refused" ? "the last check" : "COMMIT");
        yield* Effect.gen(function* () {
          const commits = yield* DomainCommit.DomainCommit;
          const plugin = yield* Scope.fork(yield* Effect.scope, "sequential");
          yield* seedThreads;
          yield* register().pipe(Scope.provide(plugin));
          const running = yield* Effect.forkChild(
            Effect.result(commits.execute(command("held"), principal)),
          );
          yield* held.waiting;
          // Runs before the plugin turns off, so a failed test never waits on its own held COMMIT.
          yield* Effect.addFinalizer(() => held.release);
          const closing = yield* Effect.forkChild(Scope.close(plugin, Exit.void));
          yield* TestClock.adjust("4 seconds");
          expect(closing.pollUnsafe()).toBeUndefined();
          if (database === "stuck") {
            yield* TestClock.adjust("1 second");
            const closed = yield* TestClock.withLive(
              Effect.timeoutOption(Fiber.join(closing), "5 seconds"),
            );
            expect(Option.isSome(closed)).toBe(true);
          } else yield* held.release;
          const answer = yield* Fiber.join(running);
          yield* held.release;
          yield* Fiber.join(closing);
          yield* register(domain(), "domain-generation-2");
          const retry = yield* retryUntilSettled(
            command("held", {}, { generation: "domain-generation-2" }),
          );
          expect(retry).toMatchObject({ revision: 1, replayed: database !== "refused" });
          expect(Result.isSuccess(answer) ? answer.success : answer.failure).toMatchObject(
            {
              stuck: { code: "cancelled", retryable: true },
              slow: { revision: 1, replayed: false },
              refused: { code: "unavailable", retryable: false },
            }[database],
          );
        }).pipe(
          Effect.provide(
            testLayer({
              filename: yield* databaseFile,
              pausable: true,
              wrapSink: held.wrapSink,
            }),
          ),
          Effect.scoped,
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect.each([1, 2, 4])(
    "turning a plugin off takes five seconds however many commands wait (%i)",
    (count) =>
      Effect.gen(function* () {
        const held = yield* heldCommit("COMMIT");
        const allArrived = yield* Deferred.make<void>();
        let arrived = 0;
        yield* Effect.gen(function* () {
          const commits = yield* DomainCommit.DomainCommit;
          const plugin = yield* Scope.fork(yield* Effect.scope, "sequential");
          yield* seedThreads;
          yield* register().pipe(Scope.provide(plugin));
          const ids = Array.from({ length: count }, (_, index) => `held-${index}`);
          const running = yield* Effect.forEach(ids, (id) =>
            Effect.forkChild(Effect.result(commits.execute(command(id), principal))),
          );
          yield* held.waiting;
          yield* Effect.addFinalizer(() => held.release);
          // Lets the others reach the database writer, which the first one holds.
          for (let step = 0; step < 200; step++) yield* Effect.yieldNow;
          const closing = yield* Effect.forkChild(Scope.close(plugin, Exit.void));
          yield* TestClock.adjust("4 seconds");
          expect(closing.pollUnsafe()).toBeUndefined();
          yield* TestClock.adjust("1 second");
          const closed = yield* TestClock.withLive(
            Effect.timeoutOption(Fiber.join(closing), "3 seconds"),
          );
          // An old wait would need more time on the clock; let it end so the test can clean up.
          if (Option.isNone(closed)) yield* TestClock.adjust("30 seconds");
          const answers = yield* Effect.forEach(running, Fiber.join);
          yield* held.release;
          expect(Option.isSome(closed)).toBe(true);
          for (const answer of answers)
            expect(Result.isFailure(answer) ? answer.failure.code : "saved").toMatch(
              /^(cancelled|unavailable)$/,
            );
          expect(answers.filter(Result.isFailure).map(({ failure }) => failure)).toContainEqual(
            expect.objectContaining({ code: "cancelled", retryable: true }),
          );
          // Only the command that had reached COMMIT is saved. The others run for the first time.
          yield* register(domain(), "domain-generation-2");
          const retries = yield* Effect.forEach(ids, (id) =>
            retryUntilSettled(command(id, {}, { generation: "domain-generation-2" })),
          );
          expect(retries.filter(({ replayed }) => replayed)).toHaveLength(1);
          expect((yield* commits.snapshot({ pluginId, domainId, scope })).revision).toBe(count);
        }).pipe(
          Effect.provide(
            testLayer({
              filename: yield* databaseFile,
              pausable: true,
              wrapSink: (sink) => ({
                ...sink,
                commitFeatureCommand: (input) =>
                  Effect.gen(function* () {
                    arrived += 1;
                    const position = arrived;
                    if (position > count) return yield* sink.commitFeatureCommand(input);
                    if (position === count) yield* Deferred.succeed(allArrived, undefined);
                    yield* Deferred.await(allArrived);
                    // The first takes the writer; the rest queue behind it.
                    if (position === 1)
                      return yield* held.wrapSink(sink).commitFeatureCommand(input);
                    yield* held.waiting;
                    return yield* sink.commitFeatureCommand(input);
                  }),
              }),
            }),
          ),
          Effect.scoped,
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect.each(["worker", "task", "command"] as const)(
    "a plugin's workers, tasks and commands together turn off in five seconds (stuck: %s)",
    (stuck) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cacheRoot = yield* fs.makeTempDirectoryScoped({ prefix: "domain-commit-cache-" });
        const held = yield* heldCommit("COMMIT");
        let turningOff = false;
        let queued = 0;
        const allQueued = yield* Deferred.make<void>();
        const saveFact = (key: string) =>
          Effect.flatMap(FeatureProjectStorageWriter, (writer) =>
            writer.commit("facts", {
              mutationId: key,
              expectedRevision: 0,
              changes: [{ type: "put", key, value: { count: 1 } }],
            }),
          ).pipe(Effect.provideService(BeforeCommit, held.hold));
        yield* Effect.gen(function* () {
          const commits = yield* DomainCommit.DomainCommit;
          const effects = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const tasks = yield* TaskRegistry.TaskRegistry;
          const workers = yield* FeatureProjectWorkers.FeatureProjectWorkers;
          const storage = bindValidationStorage(
            yield* FeatureProjectStorageStore.FeatureProjectStorageStore,
          );
          const plugin = yield* Scope.fork(yield* Effect.scope, "sequential");
          const start = yield* Deferred.make<void>();
          const workerRuns = yield* Deferred.make<void>();
          const taskRuns = yield* Deferred.make<void>();
          yield* seedThreads;
          yield* workers
            .register({
              pluginId,
              releaseId: "domain-v1",
              hostApiVersion: "1",
              resourceRoot: undefined,
              state: {
                get snapshot(): never {
                  throw new Error("This test uses no feature state.");
                },
              },
              projectStorage: storage,
              isCurrent: () => true,
              workers: [
                {
                  declaration: { localId: "index", version: 1 },
                  run: Effect.gen(function* () {
                    const { project } = yield* FeatureProjectWorker;
                    if (project.projectId === projectId) {
                      yield* Deferred.succeed(workerRuns, undefined);
                      yield* Deferred.await(start);
                      if (stuck === "worker") yield* Effect.forkDetach(saveFact("worker"));
                    }
                    return yield* Effect.never;
                  }),
                },
              ],
            })
            .pipe(Scope.provide(plugin));
          const original = domain();
          const registration = yield* register({
            ...original,
            tasks: [
              defineFeatureTask({
                ...taskDeclaration,
                payload: Schema.Struct({ text: Schema.String }),
                error: Schema.Never,
                run: () =>
                  Effect.gen(function* () {
                    yield* Deferred.succeed(taskRuns, undefined);
                    yield* Deferred.await(start);
                    if (stuck === "task") yield* Effect.forkDetach(saveFact("task"));
                    return yield* Effect.never;
                  }),
              }),
            ],
          }).pipe(Scope.provide(plugin));
          yield* tasks.register(registration, undefined, undefined, storage);
          yield* commits.execute(command("before"), principal);
          yield* Effect.forkChild(Effect.exit(effects.runOnce()));
          yield* Deferred.await(workerRuns);
          yield* Deferred.await(taskRuns);

          turningOff = true;
          const ids = ["one", "two"];
          const running = yield* Effect.forEach(ids, (id) =>
            Effect.forkChild(Effect.result(commits.execute(command(id), principal))),
          );
          yield* Effect.addFinalizer(() => held.release);
          yield* Deferred.await(allQueued);
          yield* Deferred.succeed(start, undefined);
          yield* held.waiting;
          // Lets the rest reach the database writer, which the stuck save holds.
          for (let step = 0; step < 400; step++) yield* Effect.yieldNow;
          const closing = yield* Effect.forkChild(Scope.close(plugin, Exit.void));
          yield* TestClock.adjust("4 seconds");
          expect(closing.pollUnsafe()).toBeUndefined();
          yield* TestClock.adjust("1 second");
          const closed = yield* TestClock.withLive(
            Effect.timeoutOption(Fiber.join(closing), "3 seconds"),
          );
          // A wait that is not shared would need more time on the clock; let it end to clean up.
          if (Option.isNone(closed)) yield* TestClock.adjust("30 seconds");
          const answers = yield* Effect.forEach(running, Fiber.join);
          yield* held.release;
          expect(Option.isSome(closed)).toBe(true);
          for (const answer of answers) expect(Result.isFailure(answer)).toBe(true);
          // Only what had reached COMMIT is saved.
          yield* register(domain(), "domain-generation-2");
          const retries = yield* Effect.forEach(ids, (id) =>
            retryUntilSettled(command(id, {}, { generation: "domain-generation-2" })),
          );
          expect(retries.filter(({ replayed }) => replayed)).toHaveLength(
            stuck === "command" ? 1 : 0,
          );
          const sql = yield* SqlClient.SqlClient;
          expect(yield* sql`SELECT record_key AS "key" FROM plugin_project_records`).toEqual(
            stuck === "command" ? [] : [{ key: stuck }],
          );
        }).pipe(
          Effect.provide(
            EffectWorker.layerWithTasksAndOptions().pipe(
              Layer.provide(
                Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
                  execute: () => Effect.void,
                }),
              ),
              Layer.provideMerge(
                FeatureProjectWorkers.layerFromCacheRoot(cacheRoot).pipe(
                  Layer.provide(
                    Layer.mergeAll(WorkerResources.layer, ProjectRepositories.layer).pipe(
                      Layer.provideMerge(
                        Layer.mergeAll(
                          TaskFolderStore.layer,
                          VcsProcess.layer,
                          SecureRandom.layerWebCrypto,
                          NodeCrypto.layerDigest,
                        ),
                      ),
                    ),
                  ),
                  Layer.provideMerge(OrchestrationEventStore.layer),
                ),
              ),
              Layer.provideMerge(
                testLayer({
                  filename: yield* databaseFile,
                  pausable: true,
                  wrapSink: (sink) => ({
                    ...sink,
                    commitFeatureCommand: (input) =>
                      Effect.gen(function* () {
                        if (!turningOff) return yield* sink.commitFeatureCommand(input);
                        queued += 1;
                        const first = queued === 1;
                        if (queued === 2) yield* Deferred.succeed(allQueued, undefined);
                        // Both need the writer to get here, so neither may hold it before that.
                        yield* Deferred.await(allQueued);
                        if (stuck === "command" && first)
                          return yield* held.wrapSink(sink).commitFeatureCommand(input);
                        yield* held.waiting;
                        return yield* sink.commitFeatureCommand(input);
                      }),
                  }),
                }),
              ),
            ),
          ),
          Effect.scoped,
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("a command whose stuck COMMIT fails can be sent again and runs once", () =>
    Effect.gen(function* () {
      const held = yield* heldCommit(
        "COMMIT",
        Effect.fail(
          new SqlError.SqlError({
            reason: new SqlError.UnknownError({ cause: "The disk is full" }),
          }),
        ),
      );
      let first = true;
      yield* Effect.gen(function* () {
        const commits = yield* DomainCommit.DomainCommit;
        const plugin = yield* Scope.fork(yield* Effect.scope, "sequential");
        yield* seedThreads;
        yield* register().pipe(Scope.provide(plugin));
        const running = yield* Effect.forkChild(
          Effect.flip(commits.execute(command("failed"), principal)),
        );
        yield* held.waiting;
        yield* Effect.addFinalizer(() => held.release);
        const closing = yield* Effect.forkChild(Scope.close(plugin, Exit.void));
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(closing);
        expect(yield* Fiber.join(running)).toMatchObject({ code: "cancelled", retryable: true });
        first = false;
        yield* held.release;
        yield* register(domain(), "domain-generation-2");
        // It is only unknown until the COMMIT settles, not until the server restarts.
        expect(
          yield* retryUntilSettled(command("failed", {}, { generation: "domain-generation-2" })),
        ).toMatchObject({ revision: 1, replayed: false });
      }).pipe(
        Effect.provide(
          testLayer({
            filename: yield* databaseFile,
            pausable: true,
            wrapSink: (sink) => ({
              ...sink,
              commitFeatureCommand: (input) =>
                (first ? held.wrapSink(sink) : sink).commitFeatureCommand(input),
            }),
          }),
        ),
        Effect.scoped,
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("a deadline is answered while the command's COMMIT is stuck", () =>
    Effect.gen(function* () {
      const held = yield* heldCommit("COMMIT");
      yield* Effect.gen(function* () {
        const commits = yield* DomainCommit.DomainCommit;
        yield* seedThreads;
        yield* register();
        const running = yield* Effect.forkChild(
          Effect.flip(commits.execute(command("late", {}, { deadlineMs: 1_000 }), principal)),
        );
        yield* held.waiting;
        yield* Effect.addFinalizer(() => held.release);
        yield* TestClock.adjust("6 seconds");
        const answer = yield* TestClock.withLive(
          Effect.timeoutOption(Fiber.join(running), "5 seconds"),
        );
        expect(Option.getOrUndefined(answer)).toMatchObject({ code: "deadline", retryable: true });
        // A retry is not told "unavailable", even without the plugin, while the first may be saved.
        for (const generationSent of [generation, null])
          expect(
            yield* Effect.flip(
              commits.execute(command("late", {}, { generation: generationSent }), principal),
            ),
          ).toMatchObject({ code: "cancelled", retryable: true });
        yield* held.release;
        expect(yield* retryUntilSettled(command("late"))).toMatchObject({
          revision: 1,
          replayed: true,
        });
      }).pipe(
        Effect.provide(
          testLayer({ filename: yield* databaseFile, pausable: true, wrapSink: held.wrapSink }),
        ),
        Effect.scoped,
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("a stuck task result lets its plugin turn off and still settles the task once", () =>
    Effect.gen(function* () {
      const held = yield* heldCommit("COMMIT");
      let holding = false;
      yield* Effect.gen(function* () {
        const commits = yield* DomainCommit.DomainCommit;
        const tasks = yield* TaskRegistry.TaskRegistry;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const plugin = yield* Scope.fork(yield* Effect.scope, "sequential");
        const original = domain();
        yield* seedThreads;
        const registration = yield* register({
          ...original,
          tasks: [
            defineFeatureTask({
              ...taskDeclaration,
              payload: Schema.Struct({ text: Schema.String }),
              error: Schema.Never,
              run: () =>
                Effect.gen(function* () {
                  const task = yield* FeatureTaskContext;
                  holding = true;
                  return { ...completionPlan(task.snapshot, ""), intents: [] };
                }),
            }),
          ],
        }).pipe(Scope.provide(plugin));
        yield* tasks.register(registration);
        yield* commits.execute(command("before"), principal);
        const running = yield* Effect.forkChild(Effect.exit(worker.runOnce()));
        yield* held.waiting;
        yield* Effect.addFinalizer(() => held.release);
        const closing = yield* Effect.forkChild(Scope.close(plugin, Exit.void));
        yield* TestClock.adjust("5 seconds");
        const closed = yield* TestClock.withLive(
          Effect.timeoutOption(Fiber.join(closing), "5 seconds"),
        );
        yield* held.release;
        expect(Option.isSome(closed)).toBe(true);
        yield* Fiber.join(running);
        const outcome = yield* readOutcome("before");
        expect(outcome.snapshot?.revision).toBe(2);
        expect(outcome.commands[0]?.jobs).toMatchObject([{ status: "succeeded" }]);
      }).pipe(
        Effect.provide(
          EffectWorker.layerWithTasksAndOptions().pipe(
            Layer.provide(
              Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
                execute: () => Effect.void,
              }),
            ),
            Layer.provideMerge(
              testLayer({
                filename: yield* databaseFile,
                pausable: true,
                wrapSink: (sink) => ({
                  ...sink,
                  commitFeatureCommand: (input) =>
                    (holding ? held.wrapSink(sink) : sink).commitFeatureCommand(input),
                }),
              }),
            ),
          ),
        ),
        Effect.scoped,
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
