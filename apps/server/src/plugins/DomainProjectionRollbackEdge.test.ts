import * as NodeUtil from "node:util";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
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
  defineFeatureDomainCommand,
  defineFeatureTask,
  type FeatureDomainImplementation,
  type FeatureDomainPlan,
  type FeatureDomainSnapshot,
  type FeatureTaskClaim,
} from "@t3tools/plugin-api/feature-domain";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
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

const environmentId = EnvironmentId.make("environment:task-projection");
const projectId = ProjectId.make("project:task-projection");
const threadId = ThreadId.make("thread:task-projection");
const pluginId = "example/task-projection";
const domainId = "counter";
const releaseId = "task-projection-v1";
const generation = "task-projection-generation";
const scope = { environmentId, projectId, threadId };
const identity = { pluginId, domainId, scope };
const principal = {
  sessionId: "session:task-projection",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};
const now = DateTime.makeUnsafe("2026-11-30T00:00:00.000Z");
const Counter = Schema.Struct({ count: Schema.Int });
const decodeCounter = Schema.decodeUnknownSync(Counter);
const task = {
  localId: "maintain",
  version: 1,
  lane: "maintenance",
  recovery: "replay-safe",
  maxAttempts: 3,
  timeoutMs: 5_000,
  retryDelayMs: 0,
} as const;

const job = (key: string) => ({
  localId: task.localId,
  version: task.version,
  key,
  serializationKey: "counter-maintenance",
  payload: {},
});

const domain: FeatureDomainImplementation = {
  declaration: {
    localId: domainId,
    stateVersion: 1,
    commands: [{ localId: "record", version: "1" }],
    events: [{ localId: "recorded", version: 1 }],
    tasks: [task],
  },
  state: Counter,
  initialState: { count: 0 },
  commands: [
    defineFeatureDomainCommand({
      localId: "record",
      version: "1",
      input: Schema.Struct({}),
      output: Counter,
      error: Schema.Never,
      decide: () =>
        Result.succeed({
          state: { count: 1 },
          events: [{ localId: "recorded", version: 1, payload: { count: 1 } }],
          intents: [],
          jobs: [job("initial")],
          result: { count: 1 },
        }),
    }),
  ],
  events: [{ localId: "recorded", version: 1, payload: Counter }],
  tasks: [
    defineFeatureTask({
      ...task,
      payload: Schema.Struct({}),
      error: Schema.Never,
      run: () => Effect.die("The fixture completes the claim directly"),
    }),
  ],
};

const command: PluginCommandInput = {
  ...identity,
  releaseId,
  generation,
  commandName: "record",
  commandVersion: "1",
  commandId: CommandId.make("record:task-projection"),
  requestId: "request:task-projection",
  input: {},
};

const seedThreads = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const projectCommandId = CommandId.make("create:task-projection");
  yield* sink.commitProjectCommand({
    commandId: projectCommandId,
    projectId,
    commandType: "project.create",
    acceptedAt: now,
    event: {
      eventId: EventId.make("created:project:task-projection"),
      aggregateKind: "project",
      aggregateId: projectId,
      commandId: projectCommandId,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      occurredAt: DateTime.formatIso(now),
      type: "project.created",
      payload: {
        projectId,
        title: "Task projection rollback",
        workspaceRoot: "/workspace/task-projection",
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
      },
    },
  });
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Task projection rollback",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
  };
  yield* sink.write({
    events: [
      {
        id: EventId.make("created:thread:task-projection"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      },
    ],
  });
});

function testLayer(filename: string, publishedNotices: Array<string>) {
  const database = SqlitePersistence.layerFromPath(filename).pipe(
    Layer.provide(NodeServices.layer),
  );
  const eventStore = Layer.effect(
    EventStore.EventStoreV2,
    Effect.map(EventStore.EventStoreV2, (store) => ({
      ...store,
      publishCommitted: (events) =>
        store.publishCommitted(events).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              for (const stored of events) {
                if (
                  "event" in stored &&
                  stored.event.type === "turn-item.updated" &&
                  stored.event.payload.type === "system_notice"
                ) {
                  publishedNotices.push(stored.event.payload.message);
                }
              }
            }),
          ),
        ),
    })),
  ).pipe(Layer.provide(EventStore.layer));
  const stores = Layer.mergeAll(
    DomainStore.layer,
    EffectOutbox.layer,
    CommandReceiptStore.layer,
    eventStore,
    ProjectStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ThreadViewers.layer,
    TurnItemPositionStore.layer,
  ).pipe(Layer.provideMerge(database));
  return DomainCommit.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        stores,
        EventSink.layerFromStoresWithDomains.pipe(Layer.provide(stores)),
        DomainRegistry.layer,
        TaskRegistry.layer,
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
    ),
  );
}

const claimTask = Effect.gen(function* () {
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const registry = yield* TaskRegistry.TaskRegistry;
  const workerId = "task-projection-worker";
  const claimed = Option.getOrThrow(
    yield* outbox.claimNext({ workerId, pluginTasks: registry.available() }),
  );
  if (claimed.request.type !== "plugin.task" || claimed.pluginTaskGeneration === undefined) {
    return yield* Effect.die("The fixture expected an admitted plugin task");
  }
  return {
    taskId: claimed.id,
    commandId: claimed.commandId,
    workerId,
    attempt: claimed.attemptCount,
    pluginId: claimed.request.pluginId,
    domainId: claimed.request.domainId,
    scope: claimed.request.scope,
    generation: claimed.pluginTaskGeneration,
  } satisfies FeatureTaskClaim;
});

function completionPlan(snapshot: FeatureDomainSnapshot, text: string): FeatureDomainPlan {
  const count = decodeCounter(snapshot.state).count + 1;
  return {
    state: { count },
    events: [{ localId: "recorded", version: 1, payload: { count } }],
    intents: [{ type: "notice.publish", text }],
    jobs: [job("successor")],
    result: { count },
  };
}

it.effect("preserves a claimed task on projection failure and completes that claim once", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "task-projection-rollback-" });
    const publishedNotices: Array<string> = [];
    const notice = "Task completion notice";

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const commits = yield* DomainCommit.DomainCommit;
      const domains = yield* DomainRegistry.DomainRegistry;
      const tasks = yield* TaskRegistry.TaskRegistry;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* tasks.register(yield* domains.register({ pluginId, releaseId, generation, domain }));
      yield* seedThreads;
      expect(yield* commits.execute(command, principal)).toMatchObject({ revision: 1 });
      const claim = yield* claimTask;
      const preparation = yield* commits.prepareTask(claim);
      const completion = {
        ...preparation,
        claim,
        plan: completionPlan(preparation.snapshot, notice),
      };
      const readRows = Effect.gen(function* () {
        return {
          events: yield* sql`SELECT * FROM orchestration_events ORDER BY sequence`,
          outbox: yield* sql`SELECT * FROM orchestration_v2_effect_outbox ORDER BY effect_id`,
          items:
            yield* sql`SELECT * FROM orchestration_v2_projection_turn_items ORDER BY turn_item_id`,
        };
      });
      const snapshot = yield* commits.snapshot(identity);
      const observations = yield* commits.readCommitted(identity);
      const before = yield* readRows;
      const claimed = Option.getOrThrow(yield* outbox.get(claim.taskId));
      expect(claimed).toMatchObject({ status: "running", attemptCount: claim.attempt });
      expect(before.outbox).toHaveLength(1);
      expect(before.items).toEqual([]);

      // The notice is an INSERT ... ON CONFLICT upsert of a new turn item.
      yield* sql`
        CREATE TRIGGER fail_task_projection BEFORE INSERT ON orchestration_v2_projection_turn_items
        BEGIN SELECT RAISE(ABORT, 'task projection fixture failure'); END
      `;
      const failure = yield* commits.completeTask(completion).pipe(Effect.flip);
      expect(failure).toMatchObject({ operation: "commit", reason: "storage" });
      expect(NodeUtil.inspect(failure.cause, { depth: 8 })).toContain(
        "task projection fixture failure",
      );
      expect(yield* outbox.get(claim.taskId)).toEqual(Option.some(claimed));
      expect(yield* commits.snapshot(identity)).toEqual(snapshot);
      expect(yield* commits.readCommitted(identity)).toEqual(observations);
      expect(yield* readRows).toEqual(before);
      expect(publishedNotices).toEqual([]);

      yield* sql`DROP TRIGGER fail_task_projection`;
      expect(yield* commits.completeTask(completion)).toBe(true);
      expect(Option.getOrThrow(yield* outbox.get(claim.taskId))).toMatchObject({
        status: "succeeded",
        attemptCount: claim.attempt,
      });
      const settledSnapshot = yield* commits.snapshot(identity);
      expect(settledSnapshot).toMatchObject({
        revision: snapshot.revision + 1,
        state: { count: 2 },
      });
      const settledObservations = yield* commits.readCommitted(identity);
      expect(settledObservations.map(({ revision }) => revision)).toEqual([1, 2]);
      const settled = yield* readRows;
      expect(settled.outbox).toHaveLength(before.outbox.length + 1);
      expect(settled.events).toHaveLength(before.events.length + 1);
      expect(settled.items).toHaveLength(1);

      expect(yield* commits.completeTask(completion)).toBe(false);
      expect(yield* commits.snapshot(identity)).toEqual(settledSnapshot);
      expect(yield* commits.readCommitted(identity)).toEqual(settledObservations);
      expect(yield* readRows).toEqual(settled);
      expect(publishedNotices).toEqual([notice]);
    }).pipe(Effect.provide(testLayer(path.join(root, "state.sqlite"), publishedNotices)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
