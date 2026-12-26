import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CheckpointId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type FeaturePluginRelease,
  type FeaturePluginSelection,
} from "@t3tools/plugin-api/feature-release";
import * as Context from "effect/Context";
import * as Ref from "effect/Ref";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../../orchestration-v2/TurnItemPositionStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as DomainStore from "../DomainStore.ts";
import * as FinalizationContributions from "../FinalizationContributions.ts";

const environmentId = EnvironmentId.make("environment:finalizations");
const projectId = ProjectId.make("project:finalizations");
const threadId = ThreadId.make("thread:finalizations");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "fixture-model" };
const now = DateTime.makeUnsafe("2026-11-30T00:00:00.000Z");
const task = {
  localId: "score",
  version: 1,
  lane: "maintenance",
  recovery: "replay-safe",
  maxAttempts: 3,
  timeoutMs: 30_000,
  retryDelayMs: 0,
} as const;
export const release: FeaturePluginRelease = {
  format: 4,
  pluginId: "example/finalization",
  releaseId: "fixture-v1",
  hostApiVersion: "1",
  effectVersion: "4.2.0",
  reactVersion: "19.2.0",
  operations: [{ localId: "read", version: "1", scope: "thread", access: "read" }],
  contributions: [{ localId: "score", kind: "toolbar", order: 1 }],
  domains: [
    {
      localId: "scores",
      stateVersion: 1,
      commands: [{ localId: "clear", version: "1" }],
      events: [{ localId: "scored", version: 1 }],
      tasks: [task],
    },
  ],
  finalizations: [
    {
      localId: "terminal",
      version: 1,
      phase: "terminal",
      domainId: "scores",
      taskId: task.localId,
      taskVersion: task.version,
      statuses: ["completed"],
    },
    {
      localId: "checkpoint",
      version: 1,
      phase: "checkpoint-ready",
      domainId: "scores",
      taskId: task.localId,
      taskVersion: task.version,
      statuses: ["completed"],
    },
  ],
  artifacts: {
    node: { entry: "/fixture/not-loaded.js", expose: "./plugin" },
    web: { entry: "/fixture/not-loaded.json", expose: "./plugin" },
  },
};

export const selection: FeaturePluginSelection = {
  format: 1,
  plugins: [{ enabled: true, release }],
};

const prepared = Context.Service<
  Ref.Ref<ReadonlyArray<FinalizationContributions.FinalizationTrigger>>
>("test/FinalizationDuplicateEvents/prepared");

export function finalizationLayer(filename: string) {
  const database = SqlitePersistence.layerFromPath(filename).pipe(
    Layer.provide(NodeServices.layer),
  );
  const stores = Layer.mergeAll(
    EffectOutbox.layer,
    DomainStore.layer,
    CommandReceiptStore.layer,
    EventStore.layer,
    ProjectStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ThreadViewers.layer,
    TurnItemPositionStore.layer,
    Layer.effect(
      prepared,
      Ref.make<ReadonlyArray<FinalizationContributions.FinalizationTrigger>>([]),
    ),
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  ).pipe(Layer.provideMerge(database));
  const hooks = Layer.effect(
    EventSink.FeatureCommitHooks,
    Effect.gen(function* () {
      const contributions = yield* FinalizationContributions.FinalizationContributions;
      const batch = yield* prepared;
      return EventSink.FeatureCommitHooks.of({
        prepareFinalization: (events) =>
          contributions
            .prepare(events)
            .pipe(
              Effect.map((triggers) =>
                contributions.enqueue(triggers).pipe(Effect.andThen(Ref.set(batch, triggers))),
              ),
            ),
      });
    }),
  ).pipe(Layer.provideMerge(FinalizationContributions.layer), Layer.provideMerge(stores));
  return EventSink.layerFromStoresWithDomains.pipe(Layer.provideMerge(hooks));
}

export const commit = Effect.fn("test.commitFinalization")(function* (
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  const sink = yield* EventSink.EventSinkV2;
  const batch = yield* prepared;
  yield* Ref.set(batch, []);
  yield* sink.write({ events });
  return yield* Ref.get(batch);
});

export const receipts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ phase: string; effectId: string; status: string | null }>`
    SELECT r.phase, r.task_id AS effectId, o.status
    FROM plugin_finalization_receipts r
    LEFT JOIN orchestration_v2_effect_outbox o ON o.effect_id = r.task_id
    ORDER BY r.phase
  `;
});

const thread: OrchestrationV2AppThread = {
  id: threadId,
  projectId,
  title: "Finalization fixture",
  createdBy: "user",
  creationSource: "web",
  providerInstanceId,
  modelSelection,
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

export const seed = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const commandId = CommandId.make("create:finalization-project");
  yield* sink.commitProjectCommand({
    commandId,
    projectId,
    commandType: "project.create",
    acceptedAt: now,
    event: {
      eventId: EventId.make("created:finalization-project"),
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
        title: "Finalization fixture",
        workspaceRoot: "/fixture/finalizations",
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
        id: EventId.make("created:finalization-thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      },
    ],
  });
});

export function run(
  id = "run:finalization",
  status: OrchestrationV2Run["status"] = "running",
  checkpointId: CheckpointId | null = null,
  ordinal = 1,
): OrchestrationV2Run {
  return {
    id: RunId.make(id),
    threadId,
    ordinal,
    providerInstanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`${id}:user`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: now,
    startedAt: now,
    completedAt: status === "running" ? null : now,
    checkpointId,
    contextHandoffId: null,
  };
}

export const runEvent = (
  id: string,
  payload: OrchestrationV2Run,
  type: "run.created" | "run.updated" = "run.updated",
): OrchestrationV2DomainEvent => ({
  id: EventId.make(id),
  type,
  threadId,
  runId: payload.id,
  occurredAt: now,
  payload,
});
