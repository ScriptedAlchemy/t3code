import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "effect-rstest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  EventId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  PluginProjectCollectionWatchInput,
  PluginSubscriptionInput,
} from "@t3tools/contracts/plugins";
import {
  defineFeatureDomainCommand,
  validateFeatureDomainImplementation,
} from "@t3tools/plugin-api/feature-domain";
import { ThreadReadEvidence } from "@t3tools/plugin-api/feature-evidence";
import { FeatureProjectStorage } from "@t3tools/plugin-api/feature-project-storage";
import { implementFeatureOperation } from "@t3tools/plugin-api/feature-server";
import { FeatureServiceInvocation } from "@t3tools/plugin-api/feature-services";
import { FEATURE_PLUGIN_API_VERSION } from "@t3tools/plugin-api/feature-release";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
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
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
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
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DomainCommit from "./DomainCommit.ts";
import * as DomainRegistry from "./DomainRegistry.ts";
import * as DomainStore from "./DomainStore.ts";
import * as ProjectStorage from "./FeatureProjectStorageStore.ts";
import * as FeatureStateStore from "./FeatureStateStore.ts";
import { FeatureRuntime, layerFromSelection } from "./FeatureRuntime.ts";
import { contributions, currentContributors } from "./NativeEvidence.ts";
import * as TaskRegistry from "./TaskRegistry.ts";

const environmentId = EnvironmentId.make("environment:subscriptions");
const projectId = ProjectId.make("project:subscriptions");
const threadId = ThreadId.make("thread:subscriptions");
const writerThread = ThreadId.make("thread:writer");
const otherProject = ProjectId.make("project:unrelated");
const otherThread = ThreadId.make("thread:unrelated");
const collections = ["facts", "decisions"].map((localId) => ({
  declaration: { localId, schemaVersion: 1, minimumReaderVersion: 1, migrations: [] },
  schema: Schema.String,
  migrations: [],
}));
const write = (collectionId: string, mutationId: string, expectedRevision: number) => ({
  collectionId,
  mutationId,
  expectedRevision,
  changes: [{ type: "put", key: "private-key", value: "private-value" }] as const,
});
const now = DateTime.makeUnsafe("2026-11-01T00:00:00.000Z");
const reader = { sessionId: "session:read", scopes: [AuthOrchestrationReadScope] };
const operator = { sessionId: "session:operate", scopes: [AuthOrchestrationOperateScope] };
const declaration = {
  localId: "counter",
  stateVersion: 1,
  commands: [
    { localId: "add", version: "1" },
    { localId: "save", version: "1" },
  ],
  tasks: [],
  events: [{ localId: "added", version: 1 }],
};
const domain = validateFeatureDomainImplementation(
  {
    declaration,
    initialState: 0,
    state: Schema.Int,
    events: [{ localId: "added", version: 1, payload: Schema.Int }],
    tasks: [],
    commands: [
      defineFeatureDomainCommand({
        localId: "add",
        version: "1",
        input: Schema.Struct({}),
        output: Schema.Int,
        error: Schema.Never,
        decide: ({ snapshot }) => {
          const count = (snapshot.state as number) + 1;
          return Result.succeed({
            state: count,
            events: [{ localId: "added", version: 1, payload: count }],
            intents: [],
            jobs: [],
            result: count,
          });
        },
      }),
      defineFeatureDomainCommand({
        localId: "save",
        version: "1",
        input: Schema.Struct({ expectedRevision: Schema.Int, rollback: Schema.Boolean }),
        output: Schema.Int,
        error: Schema.Never,
        decide: ({ command, snapshot }) =>
          Result.succeed({
            state: snapshot.state,
            events: [],
            intents: [],
            jobs: [],
            result: command.expectedRevision + 1,
            projectWrites: [
              write("facts", "facts-mutation", command.expectedRevision),
              ...(command.rollback ? [write("decisions", "decisions-mutation", 100)] : []),
            ],
          }),
      }),
    ],
  },
  declaration,
);
const subscription = { localId: "progress", version: "1", domainId: declaration.localId };
const release = {
  format: 29,
  pluginId: "example/progress",
  releaseId: "progress-v1",
  hostApiVersion: FEATURE_PLUGIN_API_VERSION,
  effectVersion: effectPackageJson.version,
  reactVersion: "19.2.4",
  artifacts: {
    node: { entry: "https://plugins.example.test/progress/mf-manifest.json", expose: "./feature" },
  },
  operations: [
    { localId: ThreadReadEvidence.localId, version: "1", scope: "thread", access: "read" },
  ],
  contributions: [],
  domains: [declaration],
  subscriptions: [subscription],
  projectStorage: collections.map(({ declaration }) => declaration),
  projectStorageWatch: "1",
} as const;
const module = {
  featurePlugin: {
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    hostApiVersion: release.hostApiVersion,
    target: "node",
    domains: [domain],
    projectStorage: collections,
    activate: Effect.succeed([
      implementFeatureOperation(ThreadReadEvidence, () =>
        FeatureProjectStorage.use((storage) => storage.read("facts", "private-key")).pipe(
          Effect.orDie,
          Effect.as({ summaries: [] }),
        ),
      ),
    ]),
  },
};

const stores = Layer.mergeAll(
  DomainStore.layer,
  FeatureStateStore.layer,
  OrchestrationEventStore.layer,
  EffectOutbox.layer,
  CommandReceiptStore.layer,
  EventStore.layer,
  ProjectStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ThreadViewers.layer,
  TurnItemPositionStore.layer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const storage = ProjectStorage.layer.pipe(Layer.provideMerge(stores));
const host = DomainCommit.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      EventSink.layerFromStoresWithDomains.pipe(Layer.provideMerge(storage)),
      DomainRegistry.layer,
      TaskRegistry.layer,
      SecureRandom.layerWebCrypto,
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
  ),
);

const seedProject = Effect.fn("test.seedProject")(function* (
  projectId: ProjectId,
  threadId: ThreadId,
) {
  const sink = yield* EventSink.EventSinkV2;
  const commandId = CommandId.make(`create:${projectId}`);
  const at = DateTime.formatIso(now);
  yield* sink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.create",
    acceptedAt: now,
    event: {
      eventId: EventId.make(`created:${projectId}`),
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
        title: "Subscriptions",
        workspaceRoot: `/${projectId}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: at,
        updatedAt: at,
      },
    },
  });
  yield* sink.write({
    events: [threadCreatedEvent(`created:${threadId}`, makeThread(threadId, now, { projectId }))],
  });
});

const seed = seedProject(projectId, threadId);

const activate = Effect.fn("test.activate")(function* (scope: Scope.Scope) {
  const context = yield* Layer.buildWithScope(
    layerFromSelection({ format: 1, plugins: [{ enabled: true, release }] }, () =>
      Promise.resolve(module),
    ),
    scope,
  );
  return Context.get(context, FeatureRuntime);
});

const request = (
  runtime: FeatureRuntime["Service"],
  patch: Partial<PluginSubscriptionInput> = {},
): PluginSubscriptionInput => ({
  pluginId: release.pluginId,
  releaseId: release.releaseId,
  generation: runtime.catalog[0]?.generation ?? "unavailable",
  subscriptionId: subscription.localId,
  subscriptionVersion: subscription.version,
  requestId: "request:progress",
  scope: { environmentId, projectId, threadId },
  ...patch,
});

describe("FeatureRuntime subscriptions", () => {
  it.effect("streams committed domain changes and rejects mismatched requests", () =>
    Effect.gen(function* () {
      yield* seed;
      const runtime = yield* activate(yield* Effect.scope);
      expect(runtime.catalog[0]).toMatchObject({ available: true, subscriptions: [subscription] });
      const commits = yield* DomainCommit.DomainCommit;
      const pull = yield* Stream.toPull(runtime.subscribe(request(runtime), reader));
      const revoked = { ...reader, scopes: [...reader.scopes] };
      const other = yield* Stream.toPull(runtime.subscribe(request(runtime), revoked));
      expect((yield* other)[0].type).toBe("snapshot");
      revoked.scopes.length = 0;
      expect((yield* pull)[0]).toMatchObject({
        type: "snapshot",
        snapshot: { revision: 0, state: 0 },
        events: [],
      });
      yield* commits.execute(
        {
          pluginId: release.pluginId,
          releaseId: release.releaseId,
          generation: runtime.catalog[0]!.generation!,
          domainId: declaration.localId,
          commandName: "add",
          commandVersion: "1",
          requestId: "request:add",
          commandId: CommandId.make("command:add"),
          scope: { environmentId, projectId, threadId },
          input: {},
        },
        operator,
      );
      expect((yield* pull)[0]).toMatchObject({
        type: "update",
        snapshot: { revision: 1, state: 1 },
        events: [{ event: { localId: "added", payload: 1 } }],
      });

      expect(yield* Effect.flip(other)).toMatchObject({ code: "forbidden" });
      const failure = (input: PluginSubscriptionInput, principal = reader) =>
        runtime.subscribe(input, principal).pipe(Stream.runDrain, Effect.flip);
      for (const patch of [
        { releaseId: "progress-v2" },
        { generation: "obsolete" },
        { subscriptionVersion: "2" },
        { subscriptionId: "undeclared" },
      ])
        expect(yield* failure(request(runtime, patch))).toMatchObject({ code: "incompatible" });
      expect(yield* failure(request(runtime), { ...reader, scopes: [] })).toMatchObject({
        code: "forbidden",
      });
      expect(
        yield* failure(
          request(runtime, {
            scope: { environmentId, projectId, threadId: ThreadId.make("thread:missing") },
          }),
        ),
      ).toMatchObject({ code: "invalid-scope" });
    }).pipe(Effect.provide(host), Effect.scoped),
  );

  it.effect(
    "watches committed project revisions across conversations and fences revoked readers",
    () =>
      Effect.gen(function* () {
        yield* seed;
        yield* seedProject(otherProject, otherThread);
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [
            threadCreatedEvent("created:writer", makeThread(writerThread, now, { projectId })),
          ],
        });
        const lifetime = yield* Effect.scope;
        const runtime = yield* activate(lifetime);
        expect(runtime.catalog[0]).toMatchObject({ projectStorageWatch: ["facts", "decisions"] });
        const store = yield* ProjectStorage.FeatureProjectStorageStore;
        const commits = yield* DomainCommit.DomainCommit;
        const { pluginId, releaseId, generation, scope } = request(runtime);
        const watched: PluginProjectCollectionWatchInput = {
          pluginId,
          releaseId,
          generation,
          scope,
          collectionId: "facts",
          requestId: "request:facts",
        };
        const watch = (input = watched, principal = reader) =>
          runtime.watchProjectCollection(input, principal);
        const pull = yield* Stream.toPull(watch());
        const read = (input = watched) =>
          Stream.runHead(watch(input)).pipe(Effect.map(Option.getOrThrow));
        const initial = (yield* pull)[0];
        expect(initial).toEqual({
          type: "snapshot",
          requestId: watched.requestId,
          revision: 0,
          cursor: expect.any(String),
        });

        const save = (id: string, expectedRevision: number, rollback = false) =>
          commits.execute(
            {
              pluginId,
              releaseId,
              generation,
              scope: { environmentId, projectId, threadId: writerThread },
              domainId: declaration.localId,
              commandName: "save",
              commandVersion: "1",
              commandId: CommandId.make(id),
              requestId: `request:${id}`,
              input: { expectedRevision, rollback },
            },
            operator,
          );
        // A native read must retain its original collection revision across a remote invocation.
        const sql = yield* SqlClient.SqlClient;
        const replies = yield* contributions(
          runtime,
          ThreadReadEvidence,
          scope,
          { runIds: [RunId.make("run:read")] },
          reader,
        );
        expect(replies[0]?.reads).toEqual([
          { pluginId, projectId, collectionId: "facts", revision: 0 },
        ]);
        expect((yield* currentContributors(runtime, replies, sql)).has(pluginId)).toBe(true);
        // The writer can revoke consent while the host awaits its final session check.
        const checkSession = save("save", 0).pipe(
          Effect.tap((result) => Effect.sync(() => expect(result.replayed).toBe(false))),
          Effect.as(true),
          Effect.orDie,
        );
        expect(
          (yield* currentContributors(runtime, replies, sql, checkSession)).has(pluginId),
        ).toBe(false);
        const committed = (yield* pull)[0];
        expect(committed).toEqual({
          type: "update",
          requestId: watched.requestId,
          revision: 1,
          cursor: expect.any(String),
        });
        expect(yield* save("save", 0)).toMatchObject({ replayed: true });
        expect(yield* save("rollback", 1, true).pipe(Effect.flip)).toMatchObject({
          code: "conflict",
        });
        expect(yield* read()).toMatchObject({ revision: 1 });

        const binding = store.bind({ pluginId, environmentId, collections, isCurrent: () => true });
        const workerWrite = (projectId: ProjectId, expectedRevision: number) => {
          const worker = {
            projectId,
            workerId: "worker",
            generation,
            scope: lifetime,
            isCurrent: Effect.succeed(true),
            claimCommit: () => () => {},
          };
          return binding.writer
            .commit("facts", write("facts", "worker-mutation", expectedRevision))
            .pipe(
              Effect.provideService(ProjectStorage.ProjectStorageWorker, worker),
              Effect.provideService(FeatureServiceInvocation, {
                scope: { type: "project", environmentId, projectId },
                principal: { workerId: worker.workerId, generation },
                pluginId,
                consumerPluginId: pluginId,
              }),
            );
        };
        const revokedReader = { ...reader, scopes: [...reader.scopes] };
        const revoked = yield* Stream.toPull(watch(watched, revokedReader));
        expect((yield* revoked)[0]).toMatchObject({ revision: 1 });
        revokedReader.scopes.length = 0;
        const unrelated = {
          ...watched,
          scope: { environmentId, projectId: otherProject, threadId: otherThread },
        };
        const other = yield* Stream.toPull(watch(unrelated));
        expect((yield* other)[0]).toMatchObject({ revision: 0 });
        yield* workerWrite(otherProject, 0);
        expect((yield* other)[0]).toMatchObject({ type: "update", revision: 1 });
        yield* workerWrite(projectId, 1);
        expect((yield* pull)[0]).toMatchObject({ type: "update", revision: 2 });
        expect(yield* Effect.flip(revoked)).toMatchObject({ code: "forbidden" });
        expect(yield* workerWrite(projectId, 1)).toEqual({ replayed: true, revision: 2 });

        if (committed.type === "resync") throw new Error("Expected collection cursor");
        expect(yield* read({ ...watched, cursor: committed.cursor })).toMatchObject({
          type: "resume",
          revision: 2,
        });
        expect(yield* read({ ...unrelated, cursor: committed.cursor })).toMatchObject({
          type: "resync",
          reason: "invalid-cursor",
        });
        for (const rejected of [
          { ...watched, scope: { environmentId, projectId: otherProject, threadId } },
          {
            ...watched,
            scope: { environmentId: EnvironmentId.make("wrong"), projectId, threadId },
          },
        ]) {
          expect(yield* watch(rejected).pipe(Stream.runDrain, Effect.flip)).toMatchObject({
            code: "invalid-scope",
          });
        }
        expect(
          yield* watch({ ...watched, collectionId: "undeclared" }).pipe(
            Stream.runDrain,
            Effect.flip,
          ),
        ).toMatchObject({ code: "incompatible" });
        expect(
          yield* read({ ...watched, scope: { type: "project", environmentId, projectId } }),
        ).toMatchObject({ type: "snapshot", revision: 2 });
      }).pipe(Effect.provide(host)),
  );

  it.effect("ends an idle feed when its activation closes", () =>
    Effect.gen(function* () {
      yield* seed;
      const activation = yield* Scope.make();
      const runtime = yield* activate(activation);
      const observed = yield* Deferred.make<void>();
      const observer = yield* runtime.subscribe(request(runtime), reader).pipe(
        Stream.tap(() => Deferred.succeed(observed, undefined)),
        Stream.runDrain,
        Effect.forkChild,
      );
      yield* Deferred.await(observed);
      yield* Scope.close(activation, Exit.void);
      yield* Fiber.join(observer);
      expect(
        yield* runtime.subscribe(request(runtime), reader).pipe(Stream.runDrain, Effect.flip),
      ).toMatchObject({ code: "unavailable" });
    }).pipe(Effect.provide(host), Effect.scoped),
  );
});
