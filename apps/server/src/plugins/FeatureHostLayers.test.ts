import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
} from "@t3tools/contracts/baseSchemas";
import type { PluginCommandInput } from "@t3tools/contracts/plugins";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { FeatureContextInvocation } from "@t3tools/plugin-api/feature-context";
import {
  defineFeatureDomainCommand,
  defineFeatureTask,
  type FeatureDomainImplementation,
  type FeatureDomainPlan,
} from "@t3tools/plugin-api/feature-domain";
import { FeatureServiceInvocation } from "@t3tools/plugin-api/feature-services";
import { FeatureEvidence } from "@t3tools/plugin-api/feature-evidence";
import { FeatureFinalizationInput } from "@t3tools/plugin-api/feature-finalization";
import { FeatureGeneration, FeatureGenerationError } from "@t3tools/plugin-api/feature-generation";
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
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { PluginTaskExecution } from "../orchestration-v2/PluginTaskExecution.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as FeatureProviders from "../textGeneration/FeatureProviders.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ContextCoordinator from "./ContextCoordinator.ts";
import * as ContextDeliveryStore from "./ContextDeliveryStore.ts";
import { projectContextTurn } from "./testing/ContextDelivery.fixture.ts";
import { ContextRegistry } from "./ContextRegistry.ts";
import * as DomainCommit from "./DomainCommit.ts";
import * as DomainRegistry from "./DomainRegistry.ts";
import { registerFeatureContributions } from "./FeatureContributions.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as FeatureEvidenceHost from "./FeatureEvidenceHost.ts";
import * as FeatureHostLayers from "./FeatureHostLayers.ts";
import * as PeekabooAccess from "./PeekabooAccess.ts";
import * as FeatureProjectStorageStore from "./FeatureProjectStorageStore.ts";
import { bindFeatureServices } from "./FeatureServiceBindings.ts";
import * as FinalizationContributions from "./FinalizationContributions.ts";
import * as TaskRegistry from "./TaskRegistry.ts";
import {
  receipts,
  release,
  run,
  runEvent,
  seed,
} from "./testing/FinalizationDuplicateEvents.fixture.ts";

const makeLayer = (
  events: typeof FeatureHostLayers.layerEvents,
  providerAnswer?: Effect.Effect<unknown>,
) =>
  EffectWorker.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        EffectOutbox.layer,
        ContextCoordinator.layer,
        Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
          execute: () => Effect.die("Unexpected core effect"),
        }),
        FeatureHostLayers.layerTasks.pipe(
          Layer.provideMerge(RuntimeLayer.layerEventSink),
          Layer.provide(
            Layer.merge(
              Layer.succeed(FeatureProviders.FeatureProviders, {
                models: () => Effect.succeed([]),
                generate: ({ beforeDispatch = Effect.void }) =>
                  beforeDispatch.pipe(
                    Effect.andThen(
                      providerAnswer ??
                        Effect.fail(
                          new FeatureGenerationError({ code: "unavailable", retryable: false }),
                        ),
                    ),
                  ),
                listDispatches: () => Effect.succeed([]),
              }),
              Layer.succeed(TextGenerators.TextGenerators, {
                runner: () => Effect.undefined,
                featureRunner: () => Effect.undefined,
                listModels: () => Effect.succeed({ models: [] }),
              }),
            ),
          ),
        ),
      ),
    ),
    Layer.provideMerge(
      FeatureHostLayers.layerProjects.pipe(
        Layer.provide(WorkspaceEntries.layer),
        Layer.provide(WorkspacePaths.layer),
      ),
    ),
    Layer.provideMerge(events),
    Layer.provide(PeekabooAccess.layerTest(undefined)),
    Layer.provide(ServerConfig.layerTest("/fixture", { prefix: "feature-host-" })),
    Layer.provide(
      ServerSettings.layerTest(
        providerAnswer
          ? {
              pluginGeneration: { [release.pluginId]: { enabled: true } },
            }
          : {},
      ),
    ),
    Layer.provide(VcsProcess.layer),
    Layer.provide(NodeServices.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:finalizations")),
      }),
    ),
  );

const layer = makeLayer(FeatureHostLayers.layerEvents);

if (!release.domains) throw new Error("Expected the finalization fixture");
const task = { ...release.domains[0]!.tasks[0]!, resourceClass: "generation" as const };
const declaration = { ...release.domains[0]!, commands: [], tasks: [task] };
const context = {
  localId: "recall",
  version: 1,
  order: 1,
  policy: "optional",
  maxTokens: 256,
  phases: ["start"],
} as const;
const selected = { ...release, domains: [declaration], contexts: [context] } as const;
const environmentId = EnvironmentId.make("environment:finalizations");
const request = {
  scope: {
    environmentId,
    projectId: ProjectId.make("project:finalizations"),
    threadId: run().threadId,
  },
  runId: RunId.make("run:context-delivery"),
  attemptId: RunAttemptId.make("attempt:test"),
  providerThreadId: ProviderThreadId.make("provider:test"),
  messageId: MessageId.make("message:test"),
  phase: "start",
  text: "test",
} as const;
const prepare = Effect.fn("test.prepareFinalization")(function* (
  generating?: "revoked" | "answered" | "handles-refusal" | "maps-refusal" | "hangs-after-refusal",
  duringRevalidation = Effect.void,
  taskIntents: FeatureDomainPlan["intents"] = [],
) {
  const domains = yield* DomainRegistry.DomainRegistry;
  const tasks = yield* TaskRegistry.TaskRegistry;
  const evidence = yield* FeatureEvidenceHost.FeatureEvidenceHost;
  const contributions = yield* FinalizationContributions.FinalizationContributions;
  const sink = yield* EventSink.EventSinkV2;
  const revoke = contributions.reconcile({ format: 1, plugins: [] }).pipe(Effect.orDie);
  const calls: string[] = [];
  const refused = yield* Deferred.make<void>();
  yield* domains.claimSelection;
  const contexts = yield* ContextRegistry;
  yield* contexts.configure({ format: 1, plugins: [{ enabled: true, release: selected }] });
  const scope = yield* Scope.fork(yield* Effect.scope);
  let published = false;
  const isOpen = () => scope.state._tag !== "Closed";
  const isCurrent = () => published && isOpen();
  const result = yield* registerFeatureContributions({
    release: selected,
    generation: "test-generation",
    isCurrent,
    isOpen,
    services: bindFeatureServices({
      pluginId: release.pluginId,
      environmentId,
      bindings: [],
      activations: new Map(),
      isCurrent,
    }),
    projectStorage: FeatureProjectStorageStore.unavailableProjectStorage,
    queryWorker: undefined,
    bindEvidence: (operationScope, current) =>
      evidence.bind({ scope: operationScope, isCurrent: current }),
    plugin: {
      contexts: [
        {
          declaration: context,
          collect: () =>
            Effect.gen(function* () {
              const invocation = yield* FeatureContextInvocation;
              const identity = yield* FeatureServiceInvocation;
              assert.deepEqual(identity.principal, { runId: request.runId });
              assert.isTrue(Option.isNone(yield* Effect.serviceOption(SqlClient.SqlClient)));
              const score = yield* invocation.readDomainSnapshot(declaration.localId);
              return [
                {
                  localId: "score",
                  sourceId: declaration.localId,
                  sourceRevision: String(score.revision),
                  text: `Score ${score.state}`,
                },
              ];
            }),
          revalidate: () => duringRevalidation.pipe(Effect.as(true)),
        },
      ],
      domains: [
        {
          declaration,
          initialState: 0,
          state: Schema.Int,
          commands: [],
          events: [{ localId: "scored", version: 1, payload: Schema.Int }],
          tasks: [
            defineFeatureTask({
              ...task,
              payload: FeatureFinalizationInput,
              error: Schema.String,
              run: (input) =>
                Effect.gen(function* () {
                  calls.push(input.phase);
                  const workspace = yield* (yield* FeatureEvidence).readWorkspace.pipe(
                    Effect.orDie,
                  );
                  assert.equal(workspace.threadTitle, "Finalization fixture");
                  const generation = yield* FeatureGeneration;
                  assert.isDefined(generation.provider);
                  const models = yield* generation.provider.models.pipe(Effect.orDie);
                  assert.deepEqual(models, []);
                  if (generating !== undefined) {
                    if (generating === "revoked") yield* revoke;
                    const generate = generation.provider.generate({
                      modelSelection: {
                        instanceId: ProviderInstanceId.make("synthetic"),
                        model: "fixture",
                        revision: "fixture-1",
                      },
                      prompt: "Synthetic input",
                      output: Schema.Struct({ score: Schema.Int }),
                    });
                    if (generating === "answered") {
                      const answer = yield* generate.pipe(Effect.result);
                      if (Result.isSuccess(answer)) {
                        const score = answer.success.score;
                        calls.push(String(score));
                        return {
                          state: score,
                          events: [{ localId: "scored", version: 1, payload: score }],
                          intents: taskIntents,
                          jobs: [],
                          result: score,
                        };
                      }
                      calls.push(answer.failure.code);
                      if (answer.failure.code !== "invalid-output")
                        return yield* Effect.fail("not-delivered");
                    } else {
                      const error = yield* generate.pipe(Effect.flip, Effect.orDie);
                      calls.push(error.code);
                      yield* Deferred.succeed(refused, undefined);
                      if (generating === "hangs-after-refusal" && calls.length === 2)
                        return yield* Effect.never;
                      if (generating === "maps-refusal") return yield* Effect.fail("plugin-error");
                    }
                  }
                  return {
                    state: 1,
                    events: [{ localId: "scored", version: 1, payload: 1 }],
                    intents: taskIntents,
                    jobs: [],
                    result: 1,
                  };
                }),
            }),
          ],
        },
      ],
    },
  }).pipe(Scope.provide(scope));
  assert.isEmpty(tasks.available());
  assert.isUndefined(contexts.get(release.pluginId, context.localId));
  assert.isUndefined(domains.get(release.pluginId, declaration.localId));
  published = true;
  yield* result.notify;
  yield* contexts.finish;
  yield* seed;
  yield* sink.write({ events: [runEvent("started", run(), "run.created")] });
  yield* sink.write({ events: [runEvent("completed", run("run:finalization", "completed"))] });
  assert.equal((yield* receipts)[0]?.status, "pending");
  return { revoke, calls, refused, scope, domains, tasks, contexts };
});

it.effect("pins context history and domain reads to an enabled registration until unload", () =>
  Effect.gen(function* () {
    const { scope, domains, tasks, contexts } = yield* prepare();
    const registration = contexts.get(release.pluginId, context.localId);
    assert.isDefined(registration);
    const invocation = registration.invocation(request);
    const read = invocation.readDomainSnapshot(declaration.localId);
    assert.isEmpty(yield* invocation.readDeliveries);
    assert.equal((yield* read).state, 0);
    assert.equal(
      (yield* Effect.flip(invocation.readDomainSnapshot("other"))).reason,
      "unavailable",
    );
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    assert.isTrue(yield* worker.runOnce({ lane: "housekeeping" }));
    assert.equal((yield* read).state, 1);

    yield* contexts.configure({ format: 1, plugins: [] });
    assert.isDefined(domains.get(release.pluginId, declaration.localId));
    assert.equal((yield* Effect.flip(read)).reason, "unavailable");
    assert.equal((yield* Effect.flip(invocation.readDeliveries)).reason, "unavailable");
    yield* contexts.configure({ format: 1, plugins: [{ enabled: true, release: selected }] });
    assert.isDefined(contexts.get(release.pluginId, context.localId));
    yield* Scope.close(scope, Exit.void);
    assert.isUndefined(contexts.get(release.pluginId, context.localId));
    assert.isUndefined(domains.get(release.pluginId, declaration.localId));
    assert.isEmpty(tasks.available());
    assert.equal((yield* Effect.flip(read)).reason, "unavailable");
    assert.equal((yield* Effect.flip(invocation.readDeliveries)).reason, "unavailable");
    assert.equal((yield* Effect.flip(invocation.readNativeSession)).reason, "unavailable");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect(
  "omits a score changed by a task during revalidation and journals the next fresh score",
  () =>
    Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const { contexts, calls } = yield* prepare(
        undefined,
        worker.runOnce({ lane: "housekeeping" }).pipe(Effect.orDie, Effect.asVoid),
      );
      const coordinator = yield* ContextCoordinator.ContextCoordinator;
      yield* projectContextTurn(request);
      const { scope, ...turn } = request;
      const deliver = (messageId: MessageId) =>
        coordinator.deliver(
          {
            turn: { ...turn, messageId, threadId: scope.threadId, projectId: scope.projectId },
            budgetBytes: 4096,
            isCurrent: Effect.succeed(true),
          },
          Effect.succeed,
          () => "unsent",
        );
      assert.equal(yield* deliver(request.messageId), "");
      assert.deepEqual(calls, ["terminal"]);
      const next = MessageId.make("message:fresh");
      assert.include(yield* deliver(next), "Score 1");
      const registration = contexts.get(release.pluginId, context.localId);
      assert.isDefined(registration);
      const journal = yield* registration.invocation(request).queryDeliveries({ messageId: next });
      assert.lengthOf(journal.items, 1);
      assert.equal(journal.items[0]?.receipt.status, "accepted");
      assert.equal(journal.items[0]?.receipt.sources[0]?.sourceRevision, "1");
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("commits the terminal task through the shared server sink, worker and domain store", () =>
  Effect.gen(function* () {
    const { calls } = yield* prepare();
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    assert.isTrue(yield* worker.runOnce({ lane: "housekeeping" }));
    assert.deepEqual(calls, ["terminal"]);
    assert.equal((yield* receipts)[0]?.status, "succeeded");
    const sql = yield* SqlClient.SqlClient;
    assert.lengthOf(yield* sql`SELECT * FROM plugin_domain_commands`, 1);
    assert.lengthOf(yield* sql`SELECT * FROM plugin_domain_events`, 1);
    assert.isFalse(yield* worker.runOnce({ lane: "housekeeping" }));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("cancels a finalization disabled after SQLite claim before invoking its handler", () =>
  Effect.gen(function* () {
    const { calls, revoke } = yield* prepare();
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const execution = yield* PluginTaskExecution;
    const workerId = "claimed-worker";
    const claimed = yield* outbox.claimNext({
      workerId,
      lane: "housekeeping",
      pluginTasks: execution.available(),
    });
    assert.isTrue(Option.isSome(claimed));
    yield* revoke;
    yield* execution.execute(Option.getOrThrow(claimed), workerId);
    assert.deepEqual(calls, []);
    assert.equal((yield* receipts)[0]?.status, "cancelled");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("denies generation and domain settlement when revoked inside a claimed task", () =>
  Effect.gen(function* () {
    const { calls } = yield* prepare("revoked");
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    assert.isTrue(yield* worker.runOnce({ lane: "housekeeping" }));
    assert.deepEqual(calls, ["terminal", "stale"]);
    assert.equal((yield* receipts)[0]?.status, "cancelled");
    const sql = yield* SqlClient.SqlClient;
    assert.isEmpty(yield* sql`SELECT * FROM plugin_domain_commands`);
    assert.isEmpty(yield* sql`SELECT * FROM plugin_domain_events`);
    assert.isEmpty(yield* sql`SELECT * FROM t3_feature_provider_dispatches`);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect.each([
  { generating: "maps-refusal", status: "failed" },
  { generating: "handles-refusal", status: "succeeded" },
  { generating: "hangs-after-refusal", status: "failed" },
] as const)("a task that $generating of its model call runs once and is $status", (scenario) =>
  Effect.gen(function* () {
    const { calls, refused } = yield* prepare(scenario.generating);
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const drained = yield* Effect.forkChild(worker.drain());
    yield* Deferred.await(refused);
    yield* TestClock.adjust(task.timeoutMs);
    yield* Fiber.join(drained);
    assert.deepEqual(calls, ["terminal", "background-off"]);
    assert.equal((yield* receipts)[0]?.status, scenario.status);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect.each([
  { during: "a reply starts", outcome: "2" },
  { during: "the project moves", outcome: "stale" },
  { during: "a reply starts and the model output is invalid", outcome: "invalid-output" },
] as const)("a paid answer is delivered only if still valid when $during", ({ outcome }) => {
  const dispatched = Deferred.makeUnsafe<void>();
  const answered = Deferred.makeUnsafe<void>();
  const providerAnswer = Deferred.succeed(dispatched, undefined).pipe(
    Effect.andThen(Deferred.await(answered)),
    Effect.as({ score: outcome === "invalid-output" ? "invalid" : 2 }),
  );
  return Effect.gen(function* () {
    const { calls } = yield* prepare("answered");
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const running = yield* Effect.forkChild(worker.runOnce({ lane: "housekeeping" }));
    yield* Deferred.await(dispatched);
    const sink = yield* EventSink.EventSinkV2;
    if (outcome !== "stale") {
      yield* sink.write({
        events: [runEvent("reply-started", run("run:reply", "running", null, 2), "run.created")],
      });
    } else {
      const commandId = CommandId.make("move:finalization-project");
      const { projectId } = request.scope;
      yield* sink.commitProjectCommand({
        commandId,
        projectId,
        commandType: "project.meta.update",
        acceptedAt: DateTime.makeUnsafe("2026-11-30T00:00:01.000Z"),
        event: {
          eventId: EventId.make("moved:finalization-project"),
          aggregateKind: "project",
          aggregateId: projectId,
          commandId,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          occurredAt: "2026-11-30T00:00:01.000Z",
          type: "project.meta-updated",
          payload: {
            projectId,
            workspaceRoot: "/fixture/moved",
            updatedAt: "2026-11-30T00:00:01.000Z",
          },
        },
      });
    }
    yield* Deferred.succeed(answered, undefined);
    assert.isTrue(yield* Fiber.join(running));
    const sql = yield* SqlClient.SqlClient;
    assert.deepEqual(calls, ["terminal", outcome]);
    if (outcome === "2") {
      assert.equal((yield* receipts)[0]?.status, "succeeded");
      assert.lengthOf(yield* sql`SELECT * FROM plugin_domain_events`, 1);
    } else {
      assert.notEqual((yield* receipts)[0]?.status, "succeeded");
      assert.isEmpty(yield* sql`SELECT * FROM plugin_domain_events`);
    }
  }).pipe(Effect.scoped, Effect.provide(makeLayer(FeatureHostLayers.layerEvents, providerAnswer)));
});

it.effect("refuses an erasure planned by a background task", () =>
  Effect.gen(function* () {
    const { calls } = yield* prepare(undefined, Effect.void, [
      { type: "context-source.erase", sourceId: "scores" },
    ]);
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    assert.isTrue(yield* worker.runOnce({ lane: "housekeeping" }));
    assert.deepEqual(calls, ["terminal"]);
    assert.notEqual((yield* receipts)[0]?.status, "succeeded");
    const sql = yield* SqlClient.SqlClient;
    assert.isEmpty(yield* sql`SELECT * FROM plugin_context_source_tombstones`);
    assert.isEmpty(yield* sql`SELECT * FROM plugin_domain_commands`);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

const erasable: FeatureDomainImplementation = {
  declaration: {
    localId: "facts",
    stateVersion: 1,
    events: [],
    tasks: [],
    commands: [
      { localId: "save", version: "1" },
      { localId: "erase", version: "1" },
    ],
  },
  state: Schema.Struct({}),
  initialState: {},
  events: [],
  tasks: [],
  commands: [
    defineFeatureDomainCommand({
      localId: "save",
      version: "1",
      input: Schema.Struct({ text: Schema.String }),
      output: Schema.Struct({ text: Schema.String }),
      error: Schema.Never,
      decide: ({ command }) =>
        Result.succeed({
          state: {},
          events: [],
          intents: [],
          jobs: [],
          result: command,
          projectWrites: [
            {
              collectionId: "facts",
              mutationId: "save",
              expectedRevision: 0,
              changes: [{ type: "put", key: "fact", value: command }],
            },
          ],
        }),
    }),
    defineFeatureDomainCommand({
      localId: "erase",
      version: "1",
      input: Schema.Struct({ writesProject: Schema.Boolean }),
      output: Schema.Null,
      error: Schema.Never,
      decide: ({ command }) =>
        Result.succeed({
          state: {},
          events: [],
          intents: [
            { type: "receipt.erase", collectionId: "facts", revision: 1, retainResultFor: [] },
            { type: "context-source.erase", sourceId: "facts/1" },
          ],
          jobs: [],
          result: null,
          ...(command.writesProject && {
            projectWrites: [
              {
                collectionId: "facts",
                mutationId: "erase",
                expectedRevision: 1,
                changes: [{ type: "delete", key: "fact" }],
              },
            ] as const,
          }),
        }),
    }),
  ],
};
const withoutJournal = Layer.effect(
  EventSink.FeatureCommitHooks,
  Effect.map(
    EventSink.FeatureCommitHooks,
    ({ eraseProjectSource: _eraseProjectSource, ...hooks }) => hooks,
  ),
).pipe(Layer.provideMerge(FeatureHostLayers.layerEvents));

it.effect.each([
  {
    journal: "available",
    projectWrite: "present",
    events: FeatureHostLayers.layerEvents,
    refusal: undefined,
  },
  {
    journal: "available",
    projectWrite: "missing",
    events: FeatureHostLayers.layerEvents,
    refusal: "invalid-input",
  },
  {
    journal: "missing",
    projectWrite: "present",
    events: withoutJournal,
    refusal: "unavailable",
  },
  {
    journal: "failing",
    projectWrite: "present",
    events: FeatureHostLayers.layerEvents,
    refusal: "internal",
  },
] as const)(
  "erases a record, its receipt and its delivered context together ($journal journal, $projectWrite project write)",
  ({ journal, projectWrite, events, refusal }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const commits = yield* DomainCommit.DomainCommit;
      const deliveries = yield* ContextDeliveryStore.ContextDeliveryStore;
      const storage = yield* FeatureProjectStorageStore.FeatureProjectStorageStore;
      const { pluginId, releaseId } = release;
      const generation = "erasure-generation";
      yield* (yield* DomainRegistry.DomainRegistry).register({
        pluginId,
        releaseId,
        generation,
        domain: erasable,
        projectStorage: storage.bind({
          pluginId,
          environmentId,
          isCurrent: () => true,
          collections: [
            {
              declaration: {
                localId: "facts",
                schemaVersion: 1,
                minimumReaderVersion: 1,
                migrations: [],
              },
              schema: Schema.Struct({ text: Schema.String }),
              migrations: [],
            },
          ],
        }),
      });
      yield* seed;
      const command = (
        commandName: string,
        input: PluginCommandInput["input"],
      ): PluginCommandInput => ({
        pluginId,
        releaseId,
        generation,
        domainId: "facts",
        commandName,
        commandVersion: "1",
        commandId: CommandId.make(`command:${commandName}`),
        requestId: `request:${commandName}`,
        scope: request.scope,
        input,
      });
      const execute = (input: PluginCommandInput) =>
        commits.execute(input, {
          sessionId: "session:erasure",
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        });
      const save = command("save", { text: "private fact" });
      const erase = command("erase", { writesProject: projectWrite === "present" });
      yield* execute(save);
      yield* projectContextTurn(request);
      yield* deliveries.begin(request, [
        {
          pluginId,
          releaseId,
          generation,
          contributorId: "recall",
          contributorVersion: 1,
          items: [
            { localId: "fact", sourceId: "facts/1", sourceRevision: "1", text: "private fact" },
          ],
        },
      ]);
      const durable = Effect.all({
        records: sql`SELECT * FROM plugin_project_records`,
        collections: sql`SELECT * FROM plugin_project_collections`,
        commits: sql`SELECT * FROM plugin_project_commits ORDER BY revision`,
        aggregates: sql`SELECT * FROM plugin_domain_aggregates`,
        receipts: sql`SELECT * FROM plugin_domain_commands ORDER BY command_id`,
        deliveries: sql`SELECT * FROM plugin_context_deliveries`,
        tombstones: sql`SELECT * FROM plugin_context_source_tombstones`,
      });
      const before = yield* durable;
      assert.include(JSON.stringify(before.records), "private fact");
      assert.include(JSON.stringify(before.receipts), "private fact");
      assert.include(JSON.stringify(before.deliveries), "private fact");

      if (journal === "failing")
        yield* sql`CREATE TRIGGER fail_erasure BEFORE INSERT ON plugin_context_source_tombstones
          BEGIN SELECT RAISE(ABORT, 'erasure fixture failure'); END`;
      if (refusal !== undefined) {
        assert.strictEqual((yield* Effect.flip(execute(erase))).code, refusal);
        assert.deepEqual(yield* durable, before);
        assert.deepEqual((yield* execute(save)).value, { text: "private fact" });
        if (journal !== "failing") return;
        // Retry the identical command after the journal recovers.
        yield* sql`DROP TRIGGER fail_erasure`;
      }
      yield* execute(erase);
      const after = yield* durable;
      assert.isEmpty(after.records);
      assert.lengthOf(after.tombstones, 1);
      assert.notInclude(JSON.stringify(after), "private fact");
      assert.strictEqual((yield* Effect.flip(execute(save))).code, "erased");
    }).pipe(Effect.scoped, Effect.provide(makeLayer(events))),
);
