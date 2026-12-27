import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { FeatureContextDeclaration } from "@t3tools/plugin-api/feature-context";
import {
  FEATURE_PLUGIN_API_VERSION,
  type FeaturePluginRelease,
} from "@t3tools/plugin-api/feature-release";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import effectPackageJson from "effect/package.json" with { type: "json" };

import { makeControlledProvider } from "../../testkit/ControlledProvider.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { awaitProviderTurn, awaitRunStatus } from "../../testkit/ThreadPolicyChildWorkFixture.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ContextCoordinator from "../plugins/ContextCoordinator.ts";
import * as ContextDeliveryStore from "../plugins/ContextDeliveryStore.ts";
import * as ContextRegistry from "../plugins/ContextRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";

const environmentId = EnvironmentId.make("context-delivery-environment");
const projectId = ProjectId.make("context-delivery-project");
const threadId = ThreadId.make("context-delivery-thread");
const modelSelection = {
  instanceId: ProviderInstanceId.make("context-delivery-provider"),
  model: "context-delivery-model",
};
const NOTE = "Project note: keep changes small.";
const declaration: FeatureContextDeclaration = {
  localId: "note",
  version: 1,
  order: 0,
  policy: "required",
  maxTokens: 4_096,
  phases: ["start", "steer"],
};
const release: FeaturePluginRelease = {
  format: 25,
  pluginId: "example/context-delivery",
  releaseId: "context-v1",
  hostApiVersion: FEATURE_PLUGIN_API_VERSION,
  effectVersion: effectPackageJson.version,
  reactVersion: "19.2.4",
  operations: [],
  contributions: [],
  artifacts: { node: { entry: "https://plugins.example.test/mf-manifest.json", expose: "./f" } },
  contexts: [declaration],
};

/** One host process with the real coordinator, receipts and outbox over the given database. */
const layerHost = (filename: string, providers: ProviderLayer, hasPlugin = true) => {
  const database = SqlitePersistence.layerFromPath(filename).pipe(
    Layer.provide(NodeServices.layer),
    Layer.orDie,
  );
  const identity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  });
  const registry = Layer.effect(
    ContextRegistry.ContextRegistry,
    Effect.gen(function* () {
      const contexts = yield* ContextRegistry.ContextRegistry;
      yield* contexts.configure({
        format: 1,
        plugins: hasPlugin ? [{ enabled: true, release }] : [],
      });
      if (hasPlugin)
        yield* contexts.register({
          pluginId: release.pluginId,
          releaseId: release.releaseId,
          generation: "generation-1",
          declaration,
          implementation: {
            declaration,
            collect: () =>
              Effect.succeed([
                { localId: "note", sourceId: "project-note", sourceRevision: "7", text: NOTE },
              ]),
            revalidate: () => Effect.succeed(true),
          },
          invocation: ({ scope }) => ({
            scope,
            readNativeSession: Effect.die("This contributor reads no native session."),
            readDeliveries: Effect.die("This contributor reads no receipts."),
            queryDeliveries: () => Effect.die("This contributor reads no receipts."),
            readDeliveryObservations: () => Effect.die("This contributor reads no receipts."),
            readDomainSnapshot: () => Effect.die("This contributor reads no domain."),
          }),
          isCurrent: () => true,
        });
      yield* contexts.finish;
      return contexts;
    }),
  ).pipe(Layer.provide(ContextRegistry.layer), Layer.orDie);
  const deliveries = ContextDeliveryStore.layer.pipe(
    Layer.provide(SecureRandom.layerWebCrypto),
    Layer.provide(database),
  );
  return ProviderReplayHarness.layerWithRegistry({ name: "context-delivery" }, providers, {
    databaseLayer: database,
    runEffectWorker: false,
    continueThreadsAfterServerUpdate: true,
    // The worker drops a steer's follow-up when its provider instance is disabled.
    settings: {
      providerInstances: {
        [modelSelection.instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
    },
  }).pipe(
    Layer.provideMerge(
      ContextCoordinator.layer.pipe(
        Layer.provide(registry),
        Layer.provideMerge(Layer.mergeAll(deliveries, identity)),
      ),
    ),
    Layer.provideMerge(database),
  );
};
type Provider = Effect.Success<ReturnType<typeof makeControlledProvider>>;
type ProviderLayer = Provider["layer"];

const createThread = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const api = yield* Orchestrator.OrchestratorV2;
  const now = yield* DateTime.now;
  const occurredAt = DateTime.formatIso(now);
  const commandId = CommandId.make("context-delivery:project");
  yield* sink.commitProjectCommand({
    commandId,
    commandType: "project.create",
    projectId,
    acceptedAt: now,
    event: {
      eventId: EventId.make("context-delivery:project-created"),
      aggregateKind: "project",
      aggregateId: projectId,
      commandId,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      occurredAt,
      type: "project.created",
      payload: {
        projectId,
        title: "Context delivery",
        workspaceRoot: "/fixture/context-delivery",
        defaultModelSelection: null,
        scripts: [],
        createdAt: occurredAt,
        updatedAt: occurredAt,
      },
    },
  });
  yield* api.dispatch({
    type: "thread.create",
    commandId: CommandId.make("context-delivery:create"),
    threadId,
    projectId,
    createdBy: "user",
    creationSource: "web",
    title: "Context delivery",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  });
});

const send = (
  id: string,
  text: string,
  overrides: Partial<Extract<OrchestrationV2Command, { type: "message.dispatch" }>> = {},
) =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make(`${id}:send`),
    threadId,
    createdBy: "user",
    creationSource: "web",
    messageId: MessageId.make(`${id}:message`),
    text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    ...overrides,
  }) satisfies OrchestrationV2Command;

const drain = EffectWorker.OrchestrationEffectWorkerV2.use((worker) => worker.drain());

/** Drains the outbox and proves nothing is left that a worker could claim later. */
const settle = Effect.gen(function* () {
  yield* drain;
  const sql = yield* SqlClient.SqlClient;
  assert.isEmpty(
    yield* sql`SELECT effect_type, status, attempt_count FROM orchestration_v2_effect_outbox
      WHERE status IN ('pending', 'running') OR lease_owner IS NOT NULL`,
  );
});

const effectsOf = (commandId: CommandId, type: string) =>
  EffectOutbox.EffectOutboxV2.use((outbox) => outbox.listByCommandId(commandId)).pipe(
    Effect.map((rows) => rows.filter((row) => row.request.type === type)),
  );

const receiptStatuses = ContextDeliveryStore.ContextDeliveryStore.use((store) =>
  store.read({ environmentId, projectId, threadId }),
).pipe(Effect.map((rows) => rows.map((row) => [row.request.messageId, row.status] as const)));

const temporaryDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return `${yield* fs.makeTempDirectoryScoped()}/state.sqlite`;
}).pipe(Effect.provide(NodeServices.layer));

const lostStart = (input: ProviderAdapter.ProviderAdapterTurnInput) =>
  new ProviderAdapter.ProviderAdapterTurnStartError({
    driver: input.providerThread.driver,
    threadId: input.threadId,
    providerThreadId: input.providerThread.id,
    runId: input.runId,
    cause: "The start acknowledgement was lost.",
  });

it.effect("never repeats a consumed prompt whose start acknowledgement was lost", () =>
  Effect.gen(function* () {
    const filename = yield* temporaryDatabase;
    const consumed: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
    const provider = yield* makeControlledProvider(modelSelection.instanceId, {
      beforeStart: (input) =>
        Effect.suspend(() => {
          consumed.push(input);
          return consumed.length === 1 ? Effect.fail(lostStart(input)) : Effect.void;
        }),
    });
    const command = send("lost", "Review this exact request.");
    const before = yield* Effect.gen(function* () {
      const api = yield* Orchestrator.OrchestratorV2;
      yield* createThread;
      const receipt = yield* api.dispatch(command);
      yield* settle;
      const projection = yield* api.getThreadProjection(threadId);
      const [effect, ...others] = yield* effectsOf(command.commandId, "provider-turn.start");
      assert.isEmpty(others);
      assert.deepInclude(effect, { status: "succeeded", attemptCount: 1, leaseOwner: null });
      assert.isNotNull(effect?.completedAt ?? null);
      assert.lengthOf(consumed, 1);
      assert.include(consumed[0]!.message.text, NOTE);
      assert.isTrue(consumed[0]!.message.text.endsWith(command.text));
      assert.deepEqual(
        projection.runs.map((run) => run.status),
        ["failed"],
      );
      assert.deepEqual(
        projection.messages.map(({ id, role, text }) => ({ id, role, text })),
        [{ id: command.messageId, role: "user", text: command.text }],
      );
      assert.isTrue(
        projection.visibleTurnItems.some(
          ({ item }) => item.type === "error" && item.status === "failed",
        ),
      );
      assert.deepEqual(yield* receiptStatuses, [[command.messageId, "uncertain"]]);

      const replay = yield* api.dispatch(command);
      assert.deepInclude(replay, { sequence: receipt.sequence, replayed: true });
      yield* settle;
      assert.lengthOf(consumed, 1);
      return { receipt, projection };
    }).pipe(Effect.provide(layerHost(filename, provider.layer)), Effect.scoped);

    yield* Effect.gen(function* () {
      const api = yield* Orchestrator.OrchestratorV2;
      yield* (yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService).recover;
      yield* api.resumeQueuedRuns;
      yield* settle;
      const replay = yield* api.dispatch(command);
      assert.deepInclude(replay, { sequence: before.receipt.sequence, replayed: true });
      yield* settle;
      const projection = yield* api.getThreadProjection(threadId);
      assert.deepEqual(projection.runs, before.projection.runs);
      assert.deepEqual(projection.messages, before.projection.messages);
      assert.deepEqual(yield* receiptStatuses, [[command.messageId, "uncertain"]]);
      assert.lengthOf(consumed, 1);

      yield* api.dispatch(send("again", command.text));
      yield* drain;
      assert.deepEqual(
        consumed.map((input) => input.message.messageId),
        [command.messageId, MessageId.make("again:message")],
      );
    }).pipe(Effect.provide(layerHost(filename, provider.layer)), Effect.scoped);
  }).pipe(Effect.scoped),
);

it.effect("runs a grouped command without plugin context and records none as sent", () =>
  Effect.gen(function* () {
    const filename = yield* temporaryDatabase;
    const consumed: Array<string> = [];
    const provider = yield* makeControlledProvider(modelSelection.instanceId, {
      beforeStart: (input) =>
        Effect.suspend(() => {
          consumed.push(input.message.text);
          return Effect.fail(lostStart(input));
        }),
    });
    const command = send("command", "/git/hello world");
    const path = send("path", "/src/app is broken");
    yield* Effect.gen(function* () {
      const api = yield* Orchestrator.OrchestratorV2;
      yield* createThread;
      yield* api.dispatch(command);
      yield* settle;
      assert.deepEqual(consumed, [command.text]);
      assert.isEmpty(yield* receiptStatuses);

      yield* api.dispatch(path);
      yield* settle;
      assert.include(consumed[1], NOTE);
      assert.isTrue(consumed[1]!.endsWith(path.text));
      assert.deepEqual(yield* receiptStatuses, [[path.messageId, "uncertain"]]);
    }).pipe(Effect.provide(layerHost(filename, provider.layer)), Effect.scoped);
  }).pipe(
    Effect.provideServiceEffect(
      ProviderRegistry.ProviderRegistry,
      Effect.map(ProviderRegistry.ProviderRegistry, (registry) => ({
        ...registry,
        getProviders: Effect.succeed([
          {
            instanceId: modelSelection.instanceId,
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: null,
            status: "ready" as const,
            auth: { status: "authenticated" as const },
            checkedAt: "2026-12-25T00:00:00.000Z",
            models: [],
            slashCommands: [{ name: "git/hello" }],
            skills: [],
          },
        ]),
      })).pipe(Effect.provide(ProviderRegistry.layerEmpty)),
    ),
    Effect.scoped,
  ),
);

it.effect.each([
  ["lost as the turn completes", true],
  ["unread as the turn completes", true],
  ["lost while the turn runs", false],
  ["declined", true],
] as const)(
  "sends a %s steer again only when the provider did not take it",
  ([scenario, hasPlugin]) =>
    Effect.gen(function* () {
      const filename = yield* temporaryDatabase;
      const started: Array<string> = [];
      const steered: Array<string> = [];
      let completeTurn: Effect.Effect<void> = Effect.void;
      const provider: Provider = yield* makeControlledProvider(modelSelection.instanceId, {
        beforeStart: ({ message }) => Effect.sync(() => void started.push(message.messageId)),
        onSteer: (input) =>
          Effect.gen(function* () {
            steered.push(input.message.messageId);
            const target = {
              driver: input.providerThread.driver,
              providerThreadId: input.providerThread.id,
              providerTurnId: input.providerTurnId,
            };
            if (scenario === "declined") {
              return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError(target);
            }
            if (scenario === "unread as the turn completes") {
              yield* completeTurn;
              return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError(target);
            }
            if (scenario === "lost as the turn completes") yield* completeTurn;
            return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
              ...target,
              deliveryUnknown: true,
            });
          }),
      });
      yield* Effect.gen(function* () {
        const api = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        yield* createThread;
        const first = send("first", "Start here.");
        yield* api.dispatch(first);
        yield* drain;
        const run = (yield* api.getThreadProjection(threadId)).runs[0]!;
        yield* awaitProviderTurn(threadId, run.id);
        completeTurn = provider.finish(run.id, "completed").pipe(
          Effect.andThen(
            sink.stream({ threadId, afterSequence: 0, eventType: "provider-turn.updated" }).pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "provider-turn.updated" && event.payload.status === "completed",
              ),
              Stream.runHead,
            ),
          ),
          Effect.orDie,
          Effect.asVoid,
        );
        const steer = send("steer", "Also check the tests.", {
          dispatchMode: { type: "steer_active", targetRunId: run.id },
        });
        yield* api.dispatch(steer);
        if (scenario.endsWith("as the turn completes")) yield* drain;
        else {
          yield* settle;
          yield* completeTurn;
        }
        yield* awaitRunStatus(threadId, run.id, "completed", 0);
        yield* settle;
        yield* api.resumeQueuedRuns;
        yield* settle;
        assert.deepEqual(steered, [steer.messageId]);
        const projection = yield* api.getThreadProjection(threadId);
        if (scenario === "declined" || scenario === "unread as the turn completes") {
          assert.deepEqual(started, [first.messageId, steer.messageId]);
          assert.isFalse(
            projection.visibleTurnItems.some(({ item }) => item.type === "system_notice"),
          );
          return;
        }
        assert.deepEqual(started, [first.messageId]);
        assert.lengthOf(projection.runs, 1);
        assert.deepEqual(
          projection.visibleTurnItems.flatMap(({ item }) =>
            item.type === "user_message"
              ? [item.text]
              : item.type === "system_notice"
                ? [item.title]
                : [],
          ),
          [first.text, steer.text, "Steer delivery not confirmed"],
        );
        const statuses = new Map(yield* receiptStatuses);
        assert.equal(statuses.get(steer.messageId), hasPlugin ? "uncertain" : undefined);
      }).pipe(Effect.provide(layerHost(filename, provider.layer, hasPlugin)), Effect.scoped);
    }).pipe(Effect.scoped),
);

it.live.each(["running", "queued", "starting", "missing", "unreadable", "never sent"] as const)(
  "checks typed prompt history after an older server left it %s",
  (state) =>
    Effect.gen(function* () {
      const filename = yield* temporaryDatabase;
      const handedOver = yield* Deferred.make<void>();
      const starts: string[] = [];
      const provider = yield* makeControlledProvider(modelSelection.instanceId, {
        beforeStart: ({ message }) =>
          Effect.gen(function* () {
            starts.push(message.messageId);
            yield* Deferred.succeed(handedOver, undefined);
            return yield* Effect.never;
          }),
      });
      const command = send("crash", "Review this exact request.");
      const host = layerHost(filename, provider.layer, false);
      yield* Effect.gen(function* () {
        yield* createThread;
        yield* (yield* Orchestrator.OrchestratorV2).dispatch(command);
        if (state !== "never sent") {
          const worker = yield* drain.pipe(Effect.forkChild);
          yield* Deferred.await(handedOver);
          yield* Fiber.interrupt(worker);
        }
        if (state === "running") return;
        // Old shutdown rewound the run, losing the only evidence in the projection.
        const sql = yield* SqlClient.SqlClient;
        const status = state === "starting" ? "starting" : "queued";
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = ${status},
        payload_json = json_set(payload_json, '$.status', ${status}, '$.startedAt', NULL, '$.queueHeld', json('true'))
        WHERE thread_id = ${threadId}`;
        if (state === "missing")
          yield* sql`DELETE FROM orchestration_events WHERE stream_id = ${threadId} AND event_type IN ('run.created','run.updated')`;
        if (state === "unreadable")
          yield* sql`UPDATE orchestration_events SET payload_json = 'broken' WHERE stream_id = ${threadId} AND event_type = 'run.updated'`;
      }).pipe(Effect.provide(host), Effect.scoped);

      for (let restart = 0; restart < 2; restart++)
        yield* Effect.gen(function* () {
          const api = yield* Orchestrator.OrchestratorV2;
          yield* (yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService).recover;
          yield* api.resumeQueuedRuns;
          const view = yield* api.getThreadProjection(threadId);
          if (state === "never sent") {
            assert.equal(view.runs[0]?.status, "queued");
            assert.isTrue(view.runs[0]?.queueHeld);
            assert.isEmpty(view.turnItems.filter((item) => item.type === "system_notice"));
            if (restart === 1) {
              yield* api.dispatch({
                type: "queue.resume",
                threadId,
                commandId: CommandId.make("resume"),
              });
              const worker = yield* drain.pipe(Effect.forkChild);
              yield* Deferred.await(handedOver);
              yield* Fiber.interrupt(worker);
              assert.deepEqual(starts, [command.messageId]);
            }
            return;
          }
          assert.deepEqual(
            view.runs.map((run) => run.status),
            ["cancelled"],
          );
          assert.lengthOf(
            view.visibleTurnItems.filter(
              ({ item }) => item.type === "system_notice" && item.message.includes(command.text),
            ),
            1,
          );
          assert.deepEqual(starts, [command.messageId]);
        }).pipe(Effect.provide(host), Effect.scoped);
    }).pipe(Effect.scoped),
);
