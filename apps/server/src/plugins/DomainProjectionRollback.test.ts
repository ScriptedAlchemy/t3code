import * as NodeUtil from "node:util";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "effect-rstest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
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
  defineFeatureDomainCommand,
  defineFeatureTask,
  type FeatureDomainImplementation,
  type FeatureDomainPlan,
} from "@t3tools/plugin-api/feature-domain";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Scheduler from "effect/Scheduler";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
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

const environmentId = EnvironmentId.make("environment:projection-rollback");
const projectId = ProjectId.make("project:projection-rollback");
const threadId = ThreadId.make("thread:projection-rollback");
const pluginId = "example/projection-rollback";
const domainId = "counter";
const generation = "projection-rollback-generation-1";
const scope = { environmentId, projectId, threadId };
const principal = {
  sessionId: "session:projection-rollback",
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};
const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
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
      input: Schema.Struct({ text: Schema.String }),
      output: Counter,
      error: Schema.Never,
      decide: (input) => {
        const count = decodeCounter(input.snapshot.state).count + 1;
        return Result.succeed({
          state: { count },
          events: [{ localId: "recorded", version: 1, payload: { count } }],
          intents: [{ type: "notice.publish", text: input.command.text }],
          jobs: [
            {
              localId: task.localId,
              version: task.version,
              key: "follow-up",
              serializationKey: "counter-maintenance",
              payload: { text: input.command.text },
            },
          ],
          result: { count },
        } satisfies FeatureDomainPlan);
      },
    }),
  ],
  events: [{ localId: "recorded", version: 1, payload: Counter }],
  tasks: [
    defineFeatureTask({
      ...task,
      payload: Schema.Struct({ text: Schema.String }),
      error: Schema.Never,
      run: () => Effect.die("The rollback fixture does not run its queued task"),
    }),
  ],
};

const request = {
  pluginId,
  releaseId: "projection-rollback-v1",
  generation,
  domainId,
  commandName: "record",
  commandVersion: "1",
  commandId: CommandId.make("record:projection-rollback"),
  requestId: "request:projection-rollback",
  scope,
  input: { text: "Projected notice" },
} satisfies PluginCommandInput;

const thread: OrchestrationV2AppThread = {
  createdBy: "user",
  creationSource: "web",
  id: threadId,
  projectId,
  title: "Projection rollback",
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

const seed = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const commandId = CommandId.make("create:projection-rollback");
  yield* sink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.create",
    acceptedAt: now,
    event: {
      eventId: EventId.make("created:project:projection-rollback"),
      aggregateKind: "project",
      aggregateId: projectId,
      commandId,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      occurredAt: DateTime.formatIso(now),
      type: "project.created",
      payload: {
        projectId,
        title: "Projection rollback",
        workspaceRoot: "/workspace/projection-rollback",
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(now),
        updatedAt: DateTime.formatIso(now),
      },
    },
  });
  yield* sink.write({
    events: [
      {
        id: EventId.make("created:thread:projection-rollback"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      },
    ],
  });
});

function scratchLayer(
  filename: string,
  sinkFailures: Array<string>,
  publication?: {
    readonly onEnqueue: Effect.Effect<void>;
    readonly onNotify: Effect.Effect<void>;
    readonly onPublish: Effect.Effect<void>;
  },
) {
  const database = SqlitePersistence.layerFromPath(filename).pipe(
    Layer.provide(NodeServices.layer),
  );
  const stores = Layer.mergeAll(
    DomainStore.layer,
    EffectOutbox.layer,
    CommandReceiptStore.layer,
    EventStore.layer,
    ProjectStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ThreadViewers.layer,
    TurnItemPositionStore.layer,
  ).pipe(Layer.provideMerge(database));
  return DomainCommit.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        stores,
        Layer.effect(
          EventSink.EventSinkV2,
          Effect.map(EventSink.EventSinkV2, (sink) => ({
            ...sink,
            commitFeatureCommand: (input) =>
              sink
                .commitFeatureCommand(input)
                .pipe(
                  Effect.tapError((error) =>
                    Effect.sync(() => sinkFailures.push(NodeUtil.inspect(error, { depth: 8 }))),
                  ),
                ),
          })),
        ).pipe(
          Layer.provide(
            EventSink.layerFromStoresWithDomains.pipe(
              Layer.updateService(EffectOutbox.EffectOutboxV2, (outbox) => ({
                ...outbox,
                enqueue: (effects) =>
                  outbox
                    .enqueue(effects)
                    .pipe(
                      Effect.andThen(
                        effects.some((effect) => effect.commandId === request.commandId)
                          ? (publication?.onEnqueue ?? Effect.void)
                          : Effect.void,
                      ),
                    ),
                notifyAvailable: (lanes, count) =>
                  (publication?.onNotify ?? Effect.void).pipe(
                    Effect.andThen(outbox.notifyAvailable(lanes, count)),
                  ),
              })),
              Layer.updateService(EventStore.EventStoreV2, (store) => ({
                ...store,
                publishCommitted: (events) =>
                  store
                    .publishCommitted(events)
                    .pipe(
                      Effect.andThen(
                        events.length > 0 ? (publication?.onPublish ?? Effect.void) : Effect.void,
                      ),
                    ),
              })),
            ),
          ),
          Layer.provide(stores),
        ),
        DomainRegistry.layer,
        TaskRegistry.layer,
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(environmentId),
        }),
      ),
    ),
  );
}

const durableRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    aggregates: yield* sql`SELECT * FROM plugin_domain_aggregates ORDER BY thread_id`,
    receipts: yield* sql`SELECT * FROM plugin_domain_commands ORDER BY command_id`,
    observations: yield* sql`SELECT * FROM plugin_domain_events ORDER BY cursor`,
    revisions: yield* sql`SELECT * FROM plugin_domain_core_revisions ORDER BY thread_id`,
    outbox: yield* sql`SELECT * FROM orchestration_v2_effect_outbox ORDER BY effect_id`,
    events: yield* sql`SELECT * FROM orchestration_events ORDER BY sequence`,
    items: yield* sql`SELECT * FROM orchestration_v2_projection_turn_items ORDER BY turn_item_id`,
    positions: yield* sql`SELECT * FROM orchestration_v2_turn_item_positions ORDER BY turn_item_id`,
  };
});

describe("domain command projection rollback", () => {
  it.effect.each(["publication wait", "outer batch"])(
    "rejects a generation retired during the %s without publishing or scheduling work",
    (mode) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "domain-generation-" });
        const held = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const enqueued = yield* Deferred.make<void>();
        let notifications = 0;
        let publications = 0;
        const stores = scratchLayer(path.join(root, "state.sqlite"), [], {
          onEnqueue: Deferred.succeed(enqueued, undefined).pipe(Effect.asVoid),
          onNotify: Effect.gen(function* () {
            notifications++;
            yield* Deferred.succeed(held, undefined);
            yield* Deferred.await(release);
          }),
          onPublish: Effect.sync(() => {
            publications++;
          }),
        });
        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const commits = yield* DomainCommit.DomainCommit;
          const registry = yield* DomainRegistry.DomainRegistry;
          let current = true;
          yield* registry.register({
            pluginId,
            releaseId: request.releaseId,
            generation,
            domain,
            isAdmitted: () => current,
          });
          yield* seed;
          const block =
            mode === "publication wait"
              ? yield* sink
                  .writeWithEffects({
                    events: [],
                    effects: [
                      {
                        id: "hold-publication",
                        commandId: CommandId.make("hold-publication"),
                        threadId,
                        request: { type: "terminal.cleanup" },
                      },
                    ],
                  })
                  .pipe(Effect.forkScoped)
              : undefined;
          if (block) yield* Deferred.await(held);
          const before = yield* durableRows;
          const published = publications;
          const notified = notifications;
          const commit = commits.execute(request, principal);
          if (block) {
            const writer = yield* commit.pipe(
              Effect.provideService(Scheduler.MaxOpsBeforeYield, Number.POSITIVE_INFINITY),
              Effect.forkScoped,
            );
            yield* Deferred.await(enqueued);
            yield* Effect.yieldNow;
            current = false;
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(block);
            expect(yield* Fiber.join(writer).pipe(Effect.flip)).toMatchObject({
              code: "unavailable",
            });
          } else {
            yield* Deferred.succeed(release, undefined);
            const result = yield* sink
              .withProviderBatch(
                Effect.gen(function* () {
                  expect((yield* commit).replayed).toBe(false);
                  current = false;
                }),
              )
              .pipe(Effect.exit);
            expect(Exit.isFailure(result)).toBe(true);
          }
          expect(yield* durableRows).toEqual(before);
          expect(notifications).toBe(notified);
          expect(publications).toBe(published);
          current = true;
          expect(yield* commit).toMatchObject({ revision: 1, replayed: false });
          const after = yield* durableRows;
          expect(after.receipts).toHaveLength(1);
          expect(after.outbox).toHaveLength(before.outbox.length + 1);
          current = false;
          expect(
            yield* commits.execute(
              { ...request, generation: null, scope: { ...request.scope, type: "thread" } },
              principal,
            ),
          ).toMatchObject({ revision: 1, replayed: true });
          expect(yield* durableRows).toEqual(after);
        }).pipe(Effect.provide(stores));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("rolls back a durable domain command when its EventSink projection fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "domain-projection-rollback-" });
      const sinkFailures: Array<string> = [];

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const commits = yield* DomainCommit.DomainCommit;
        const registry = yield* DomainRegistry.DomainRegistry;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* registry.register({
          pluginId,
          releaseId: request.releaseId,
          generation,
          domain,
        });
        yield* seed;
        const before = yield* durableRows;
        const receiptOnly = {
          ...request,
          generation: null,
          scope: { ...request.scope, type: "thread" as const },
        };
        expect(yield* commits.execute(receiptOnly, principal).pipe(Effect.flip)).toMatchObject({
          code: "unavailable",
        });
        expect(yield* durableRows).toEqual(before);
        expect(
          yield* commits.execute(request, { ...principal, scopes: [] }).pipe(Effect.flip),
        ).toMatchObject({ code: "forbidden" });
        expect(
          yield* commits
            .execute(
              { ...request, scope: { ...scope, projectId: ProjectId.make("other-project") } },
              principal,
            )
            .pipe(Effect.flip),
        ).toMatchObject({ code: "invalid-scope" });
        expect(yield* durableRows).toEqual(before);

        // A real SQLite failure inside the projection write, not a wrapped service.
        yield* sql`
          CREATE TRIGGER fail_turn_item_projection
          BEFORE INSERT ON orchestration_v2_projection_turn_items
          BEGIN SELECT RAISE(ABORT, 'projection fixture failure'); END
        `;
        const failed = yield* commits.execute(request, principal).pipe(Effect.exit);
        expect(Exit.isFailure(failed)).toBe(true);
        // The public error is redacted; the sink's own failure must be the projection trigger.
        expect(sinkFailures).toHaveLength(1);
        expect(sinkFailures[0]).toContain("projection fixture failure");
        expect(yield* durableRows).toEqual(before);
        expect(yield* outbox.listByCommandId(request.commandId)).toEqual([]);
        expect(yield* commits.readCommitted({ pluginId, domainId, scope })).toEqual([]);

        yield* sql`DROP TRIGGER fail_turn_item_projection`;
        expect(yield* commits.execute(request, principal)).toMatchObject({
          value: { count: 1 },
          revision: 1,
          replayed: false,
        });
        expect(yield* commits.execute(request, principal)).toMatchObject({
          value: { count: 1 },
          revision: 1,
          replayed: true,
        });
        expect(yield* commits.execute(receiptOnly, principal)).toMatchObject({
          commandId: request.commandId,
          revision: 1,
          replayed: true,
          value: { count: 1 },
        });
        expect(
          yield* commits
            .execute(request, { ...principal, sessionId: "other-session" })
            .pipe(Effect.flip),
        ).toMatchObject({ code: "command-conflict" });
        const after = yield* durableRows;
        expect(after.receipts).toHaveLength(1);
        expect(after.observations).toHaveLength(1);
        expect(after.items).toHaveLength(1);
        expect(after.events).toHaveLength(before.events.length + 1);
        expect(yield* outbox.listByCommandId(request.commandId)).toMatchObject([
          { status: "pending", attemptCount: 0, request: { type: "plugin.task", pluginId } },
        ]);
      }).pipe(Effect.provide(scratchLayer(path.join(root, "state.sqlite"), sinkFailures)));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
