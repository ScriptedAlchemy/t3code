import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  PLUGIN_OPERATION_MAX_BYTES,
  PluginOperationJson,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import {
  FEATURE_FINALIZATION_RESULT_MAX_LENGTH,
  FeatureFinalizationInput,
} from "@t3tools/plugin-api/feature-finalization";
import {
  decodeFeaturePluginSelection,
  type FeaturePluginRelease,
} from "@t3tools/plugin-api/feature-release";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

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
import * as DomainStore from "./DomainStore.ts";
import * as FinalizationContributions from "./FinalizationContributions.ts";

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
const release: FeaturePluginRelease = {
  format: 4,
  pluginId: "example/finalization",
  releaseId: "fixture-v1",
  hostApiVersion: "1",
  effectVersion: "4.0.0-beta.53",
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
const metadataOnlyRelease: FeaturePluginRelease = {
  ...release,
  pluginId: "example/finalization-metadata",
  releaseId: "fixture-metadata-v2",
  finalizations: [{ ...release.finalizations![0]!, version: 2, includeResultText: false }],
};

function testLayer(
  wrapOutbox?: (
    outbox: EffectOutbox.EffectOutboxV2["Service"],
  ) => EffectOutbox.EffectOutboxV2["Service"],
  filename?: string,
) {
  const database =
    filename === undefined
      ? SqlitePersistence.layerMemory
      : SqlitePersistence.layerFromPath(filename).pipe(Layer.provide(NodeServices.layer));
  const outbox =
    wrapOutbox === undefined
      ? EffectOutbox.layer
      : Layer.effect(
          EffectOutbox.EffectOutboxV2,
          Effect.map(EffectOutbox.EffectOutboxV2, wrapOutbox),
        ).pipe(Layer.provide(EffectOutbox.layer));
  const stores = Layer.mergeAll(
    outbox,
    DomainStore.layer,
    CommandReceiptStore.layer,
    EventStore.layer,
    ProjectStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ThreadViewers.layer,
    TurnItemPositionStore.layer,
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  ).pipe(Layer.provideMerge(database));
  const infrastructure = FinalizationContributions.layer.pipe(Layer.provideMerge(stores));
  return EventSink.layerFromStoresWithFeatures.pipe(Layer.provideMerge(infrastructure));
}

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

const seed = Effect.gen(function* () {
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

function run(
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

const runEvent = (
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

function answerEvent(
  id: string,
  runId: RunId,
  text: string,
  ordinal = 1,
  flags: { readonly streaming?: boolean; readonly delivery?: "async" } = {},
): OrchestrationV2DomainEvent {
  return {
    id: EventId.make(`event:${id}`),
    type: "turn-item.updated",
    threadId,
    runId,
    occurredAt: now,
    payload: {
      id: TurnItemId.make(id),
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "assistant_message",
      messageId: MessageId.make(`message:${id}`),
      phase: "final_answer",
      text,
      streaming: false,
      ...flags,
    },
  };
}

const decodeInput = Schema.decodeUnknownSync(FeatureFinalizationInput);
const isPluginJson = Schema.is(PluginOperationJson);
const pending = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const rows = yield* sql<{ task_id: string }>`
    SELECT task_id FROM plugin_finalization_receipts ORDER BY run_id, phase
  `;
  return yield* Effect.forEach(rows, ({ task_id }) =>
    Effect.gen(function* () {
      const value = yield* outbox.get(task_id);
      if (Option.isNone(value) || value.value.request.type !== "plugin.task")
        return yield* Effect.die("A finalization receipt must have an atomic plugin task.");
      return {
        effect: value.value,
        request: value.value.request,
        payload: decodeInput(value.value.request.task.payload),
      };
    }),
  );
});

it.effect(
  "separates terminal and checkpoint-ready triggers and captures committed final evidence",
  () =>
    Effect.gen(function* () {
      const contributions = yield* FinalizationContributions.FinalizationContributions;
      const sink = yield* EventSink.EventSinkV2;
      yield* seed;
      yield* contributions.install(release, () => true);
      const initial = run();
      yield* sink.write({ events: [runEvent("started", initial, "run.created")] });
      assert.deepEqual(yield* pending, []);
      const terminal = { ...initial, status: "completed" as const, completedAt: now };
      yield* sink.write({
        events: [
          runEvent("completed", terminal),
          answerEvent("old-answer", initial.id, "Old answer"),
          answerEvent("final-answer", initial.id, "Committed final evidence", 2),
          answerEvent("async-answer", initial.id, "Async evidence is unrelated", 3, {
            delivery: "async",
          }),
          answerEvent("streaming-answer", initial.id, "Unfinished evidence", 4, {
            streaming: true,
          }),
        ],
      });
      const terminalTasks = yield* pending;
      assert.equal(terminalTasks.length, 1);
      assert.deepEqual(terminalTasks[0]?.payload, {
        phase: "terminal",
        runId: initial.id,
        checkpointId: null,
        status: "completed",
        completedAt: DateTime.formatIso(now),
        resultText: "Committed final evidence",
        resultTruncated: false,
      });
      yield* sink.write({ events: [runEvent("completed-repeat", terminal)] });
      assert.equal((yield* pending).length, 1);

      const checkpoint = { ...terminal, checkpointId: CheckpointId.make("checkpoint:ready") };
      const largeAnswer = "x".repeat(FEATURE_FINALIZATION_RESULT_MAX_LENGTH + 17);
      yield* sink.write({
        events: [
          runEvent("checkpoint-ready", checkpoint),
          answerEvent("checkpoint-answer", initial.id, largeAnswer, 5),
        ],
      });
      const all = yield* pending;
      assert.equal(all.length, 2);
      const ready = all.find(({ payload }) => payload.phase === "checkpoint-ready");
      assert.equal(ready?.payload.checkpointId, checkpoint.checkpointId);
      assert.equal(
        ready?.payload.resultText,
        largeAnswer.slice(0, FEATURE_FINALIZATION_RESULT_MAX_LENGTH),
      );
      assert.isTrue(ready?.payload.resultTruncated);
      assert.deepEqual(ready?.request.scope, { environmentId, projectId, threadId });
      assert.deepEqual(ready?.request.policy, task);
      yield* sink.withProviderBatch(
        Effect.gen(function* () {
          yield* sink.write({ events: [runEvent("checkpoint-repeat-1", checkpoint)] });
          yield* sink.write({ events: [runEvent("checkpoint-repeat-2", checkpoint)] });
        }),
      );
      assert.deepEqual(
        (yield* pending).map(({ effect }) => effect.id),
        all.map(({ effect }) => effect.id),
      );
    }).pipe(Effect.provide(testLayer())),
);

it.effect.each([
  { order: "arrives with its checkpoint", checkpointFirst: false },
  { order: "finishes after its checkpoint arrives", checkpointFirst: true },
])("schedules both phases once when a run $order", ({ checkpointFirst }) =>
  Effect.gen(function* () {
    const contributions = yield* FinalizationContributions.FinalizationContributions;
    const sink = yield* EventSink.EventSinkV2;
    yield* seed;
    yield* contributions.install(release, () => true);
    const checkpointId = CheckpointId.make("checkpoint:imported");
    const complete = run("run:imported", "completed", checkpointId);
    if (checkpointFirst) {
      yield* sink.write({
        events: [
          runEvent(
            "started-with-checkpoint",
            run("run:imported", "running", checkpointId),
            "run.created",
          ),
        ],
      });
      assert.deepEqual(yield* pending, []);
    }
    yield* sink.write({
      events: [runEvent("imported", complete, checkpointFirst ? "run.updated" : "run.created")],
    });
    assert.deepEqual(
      (yield* pending).map(({ payload }) => payload.phase),
      ["checkpoint-ready", "terminal"],
    );
    yield* sink.write({ events: [runEvent("imported-repeat", complete)] });
    const failed = run("run:failed", "failed", CheckpointId.make("checkpoint:failed"), 2);
    yield* sink.write({ events: [runEvent("failed", failed, "run.created")] });
    assert.equal((yield* pending).length, 2);
  }).pipe(Effect.provide(testLayer())),
);

it.effect.each([
  { name: "CJK text", text: "界".repeat(FEATURE_FINALIZATION_RESULT_MAX_LENGTH) },
  {
    name: "escaped and control text",
    text: '"\\\n\u0000'.repeat(FEATURE_FINALIZATION_RESULT_MAX_LENGTH / 4),
  },
  { name: "surrogate pairs", text: "🙂".repeat(FEATURE_FINALIZATION_RESULT_MAX_LENGTH / 2) },
])("commits checkpoint tasks with $name inside the complete JSON byte budget", (sample) =>
  Effect.gen(function* () {
    const contributions = yield* FinalizationContributions.FinalizationContributions;
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* seed;
    yield* contributions.install(release, () => true);
    const initial = run();
    yield* sink.write({ events: [runEvent("started", initial, "run.created")] });
    const checkpointId = CheckpointId.make("checkpoint:bounded");
    yield* sink.write({
      events: [
        answerEvent("bounded-answer", initial.id, sample.text),
        runEvent("ready", { ...initial, status: "completed", completedAt: now, checkpointId }),
      ],
    });
    assert.equal((yield* projections.getRun(threadId, initial.id))?.checkpointId, checkpointId);
    const tasks = yield* pending;
    assert.equal(tasks.length, 2);
    const utf8 = new TextEncoder();
    for (const { payload } of tasks) {
      assert.isTrue(isPluginJson(payload));
      assert.isAtMost(utf8.encode(JSON.stringify(payload)).byteLength, PLUGIN_OPERATION_MAX_BYTES);
      assert.isAtMost(payload.resultText.length, FEATURE_FINALIZATION_RESULT_MAX_LENGTH);
      assert.isTrue(payload.resultTruncated);
      assert.isBelow(payload.resultText.length, sample.text.length);
      assert.isTrue(sample.text.startsWith(payload.resultText));
      assert.equal(new TextDecoder().decode(utf8.encode(payload.resultText)), payload.resultText);
      const nextCharacter = String.fromCodePoint(
        sample.text.codePointAt(payload.resultText.length)!,
      );
      if (
        payload.resultText.length + nextCharacter.length <=
        FEATURE_FINALIZATION_RESULT_MAX_LENGTH
      ) {
        assert.isAbove(
          utf8.encode(
            JSON.stringify({ ...payload, resultText: payload.resultText + nextCharacter }),
          ).byteLength,
          PLUGIN_OPERATION_MAX_BYTES,
        );
      }
    }
  }).pipe(Effect.provide(testLayer())),
);

it.effect("skips finalization when the run has no surviving thread", () =>
  Effect.gen(function* () {
    const contributions = yield* FinalizationContributions.FinalizationContributions;
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* contributions.install(release, () => true);
    assert.isNull(yield* projections.getThreadShell(threadId));
    const complete = run(
      "run:missing-thread",
      "completed",
      CheckpointId.make("checkpoint:missing-thread"),
    );
    yield* sink.write({ events: [runEvent("missing-thread", complete, "run.created")] });
    assert.deepEqual(yield* pending, []);
  }).pipe(Effect.provide(testLayer())),
);

it.effect(
  "rolls back run projection, evidence, receipt, and outbox together when enqueue fails",
  () => {
    let failEnqueue = false;
    let notifications = 0;
    return Effect.gen(function* () {
      const contributions = yield* FinalizationContributions.FinalizationContributions;
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      yield* seed;
      yield* contributions.install(release, () => true);
      const initial = run();
      yield* sink.write({ events: [runEvent("started", initial, "run.created")] });
      const previousSequence = yield* sink.latestSequence();
      failEnqueue = true;
      const complete = { ...initial, status: "completed" as const, completedAt: now };
      const events = [
        runEvent("completed", complete),
        answerEvent("answer", initial.id, "Atomic evidence"),
      ];
      const error = yield* sink.write({ events }).pipe(Effect.flip);
      assert.instanceOf(error, EventSink.EventSinkWriteError);
      assert.equal((yield* projections.getRun(threadId, initial.id))?.status, "running");
      assert.deepEqual(
        (yield* projections.getThreadRecords(threadId, ["turnItems"])).turnItems,
        [],
      );
      assert.deepEqual(yield* pending, []);
      assert.deepEqual(yield* sql`SELECT effect_id FROM orchestration_v2_effect_outbox`, []);
      assert.equal(yield* sink.latestSequence(), previousSequence);
      assert.equal(notifications, 0);
      failEnqueue = false;
      yield* sink.write({ events });
      assert.equal((yield* projections.getRun(threadId, initial.id))?.status, "completed");
      assert.equal((yield* pending).length, 1);
      assert.equal(notifications, 1);
    }).pipe(
      Effect.provide(
        testLayer((outbox) => ({
          ...outbox,
          enqueue: (effects) =>
            outbox.enqueue(effects).pipe(
              Effect.andThen(
                Effect.suspend(() =>
                  failEnqueue
                    ? Effect.fail(
                        new EffectOutbox.EffectOutboxError({
                          operation: "fixture-injected-enqueue",
                        }),
                      )
                    : Effect.void,
                ),
              ),
            ),
          notifyAvailable: (count) =>
            Effect.sync(() => {
              notifications++;
            }).pipe(Effect.andThen(outbox.notifyAvailable(count))),
        })),
      ),
    );
  },
);

it.effect(
  "restores matching persisted metadata without code and parks work until a matching handler is available",
  () =>
    Effect.gen(function* () {
      const contributions = yield* FinalizationContributions.FinalizationContributions;
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* seed;
      yield* contributions.install(release, () => true);
      const reloaded = yield* FinalizationContributions.FinalizationContributions.pipe(
        Effect.provide(Layer.fresh(FinalizationContributions.layer)),
      );
      const selected = { ...release, releaseId: "fixture-code-absent" };
      const unknown = { ...release, pluginId: "example/not-validated" };
      yield* reloaded.reconcile({
        format: 1,
        plugins: [
          { enabled: true, release: selected },
          { enabled: true, release: unknown },
        ],
      });
      const complete = run(
        "run:without-code",
        "completed",
        CheckpointId.make("checkpoint:without-code"),
      );
      yield* sink.write({ events: [runEvent("without-code", complete, "run.created")] });
      const tasks = yield* pending;
      assert.equal(tasks.length, 2);
      assert.deepEqual(
        tasks.map(({ request }) => ({ pluginId: request.pluginId, releaseId: request.releaseId })),
        [
          { pluginId: release.pluginId, releaseId: selected.releaseId },
          { pluginId: release.pluginId, releaseId: selected.releaseId },
        ],
      );
      assert.isTrue(
        Option.isNone(yield* outbox.claimNext({ workerId: "absent-worker", pluginTasks: [] })),
      );
      assert.isTrue((yield* pending).every(({ effect }) => effect.status === "pending"));
      const restored = yield* outbox.claimNext({
        workerId: "restored-worker",
        pluginTasks: [
          {
            pluginId: release.pluginId,
            domainId: "scores",
            stateVersion: 1,
            generation: "restored-generation",
            policy: task,
          },
        ],
      });
      assert.isTrue(Option.isSome(restored));
      if (Option.isSome(restored))
        assert.equal(restored.value.pluginTaskGeneration, "restored-generation");
    }).pipe(Effect.provide(testLayer())),
);

it.effect(
  "writes each subscriber's result policy to the outbox and receipt for the same answer",
  () =>
    Effect.gen(function* () {
      const contributions = yield* FinalizationContributions.FinalizationContributions;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      yield* seed;
      yield* contributions.install(release, () => true);
      yield* contributions.install(metadataOnlyRelease, () => true);
      const initial = run();
      yield* sink.write({ events: [runEvent("started", initial, "run.created")] });
      const answer = "Completion answer for the default subscriber";
      yield* sink.write({
        events: [
          answerEvent("committed-answer", initial.id, answer),
          runEvent("completed", { ...initial, status: "completed", completedAt: now }),
        ],
      });
      const metadata = {
        phase: "terminal",
        runId: initial.id,
        checkpointId: null,
        status: "completed",
        completedAt: DateTime.formatIso(now),
        resultTruncated: false,
      };
      const expected = {
        [release.pluginId]: { ...metadata, resultText: answer },
        [metadataOnlyRelease.pluginId]: { ...metadata, resultText: "", resultOmitted: true },
      };
      assert.deepEqual(
        Object.fromEntries(
          (yield* pending).map(({ request }) => [request.pluginId, request.task.payload]),
        ),
        expected,
      );
      const receipts = yield* sql<{ plugin_id: string; payload_json: string }>`
        SELECT plugin_id, payload_json FROM plugin_finalization_receipts
      `;
      assert.deepEqual(
        Object.fromEntries(receipts.map((row) => [row.plugin_id, JSON.parse(row.payload_json)])),
        expected,
      );
    }).pipe(Effect.provide(testLayer())),
);

it.effect(
  "restores metadata-only subscriptions from disk and finalizes without reading the transcript",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "feature-finalization-" });
      const filename = path.join(directory, "statev2.sqlite");
      const initial = run();
      const selected = decodeFeaturePluginSelection({
        format: 1,
        plugins: [{ enabled: true, release: metadataOnlyRelease }],
      });
      yield* Effect.gen(function* () {
        const contributions = yield* FinalizationContributions.FinalizationContributions;
        const sink = yield* EventSink.EventSinkV2;
        yield* seed;
        yield* contributions.install(
          { ...release, pluginId: metadataOnlyRelease.pluginId },
          () => true,
        );
        yield* contributions.install(selected.plugins[0]!.release, () => true);
        yield* sink.write({
          events: [
            runEvent("started", initial, "run.created"),
            answerEvent("committed-answer", initial.id, "Stored answer that must stay unread"),
          ],
        });
      }).pipe(Effect.provide(testLayer(undefined, filename)), Effect.scoped);

      yield* Effect.gen(function* () {
        const contributions = yield* FinalizationContributions.FinalizationContributions;
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        yield* contributions.reconcile(selected);
        let answerReads = 0;
        yield* sink
          .write({
            events: [runEvent("completed", { ...initial, status: "completed", completedAt: now })],
          })
          .pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) => {
              const [query] = statement.compile();
              if (
                /FROM\s+orchestration_v2_projection_turn_items\b/i.test(query) &&
                query.includes("'assistant_message'")
              ) {
                answerReads++;
              }
              return Effect.succeed(statement);
            }),
          );
        assert.equal(answerReads, 0);
        const tasks = yield* pending;
        assert.lengthOf(tasks, 1);
        assert.deepEqual(tasks[0]?.payload, {
          phase: "terminal",
          runId: initial.id,
          checkpointId: null,
          status: "completed",
          completedAt: DateTime.formatIso(now),
          resultText: "",
          resultTruncated: false,
          resultOmitted: true,
        });
        const definitions = yield* sql<{ definition_json: string; version: number }>`
          SELECT definition_json, version FROM plugin_finalization_definitions WHERE enabled = 1
        `;
        assert.lengthOf(definitions, 1);
        assert.equal(definitions[0]?.version, 2);
        assert.equal(
          JSON.parse(definitions[0]!.definition_json).declaration.includeResultText,
          false,
        );
      }).pipe(Effect.provide(testLayer(undefined, filename)), Effect.scoped);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "suppresses disabled and omitted selections without backfilling an already terminal run",
  () =>
    Effect.gen(function* () {
      const contributions = yield* FinalizationContributions.FinalizationContributions;
      const sink = yield* EventSink.EventSinkV2;
      yield* seed;
      yield* contributions.install(release, () => true);
      yield* contributions.reconcile({ format: 1, plugins: [{ enabled: false, release }] });
      const disabled = run("run:disabled", "completed", CheckpointId.make("checkpoint:disabled"));
      yield* sink.write({ events: [runEvent("disabled", disabled, "run.created")] });
      assert.deepEqual(yield* pending, []);
      yield* contributions.reconcile({ format: 1, plugins: [{ enabled: true, release }] });
      yield* sink.write({ events: [runEvent("disabled-repeat", disabled)] });
      assert.deepEqual(yield* pending, []);
      const enabled = run("run:enabled", "completed", CheckpointId.make("checkpoint:enabled"), 2);
      yield* sink.write({ events: [runEvent("enabled", enabled, "run.created")] });
      assert.equal((yield* pending).length, 2);
      yield* contributions.reconcile({ format: 1, plugins: [] });
      const omitted = run("run:omitted", "completed", CheckpointId.make("checkpoint:omitted"), 3);
      yield* sink.write({ events: [runEvent("omitted", omitted, "run.created")] });
      assert.equal((yield* pending).length, 2);
    }).pipe(Effect.provide(testLayer())),
);

it.effect.each([
  {
    change: "task retry policy",
    override: { domains: [{ ...release.domains![0]!, tasks: [{ ...task, maxAttempts: 4 }] }] },
  },
  {
    change: "result text policy",
    override: {
      finalizations: [
        { ...release.finalizations![0]!, includeResultText: false as const },
        release.finalizations![1]!,
      ],
    },
  },
] as const)(
  "rejects a changed $change at the same declaration version and rolls back the previous selection",
  ({ override }) =>
    Effect.gen(function* () {
      const contributions = yield* FinalizationContributions.FinalizationContributions;
      const sink = yield* EventSink.EventSinkV2;
      yield* seed;
      yield* contributions.install(release, () => true);
      const changed: FeaturePluginRelease = {
        ...release,
        releaseId: "fixture-v2",
        ...override,
      };
      const incompatible = yield* contributions.install(changed, () => true).pipe(Effect.flip);
      assert.equal(incompatible.reason, "incompatible");
      const completed = run("run:original-definition", "completed");
      yield* sink.write({ events: [runEvent("original-definition", completed, "run.created")] });
      assert.deepEqual(
        (yield* pending).map(({ payload, request }) => ({
          runId: payload.runId,
          releaseId: request.releaseId,
          maxAttempts: request.policy.maxAttempts,
        })),
        [{ runId: completed.id, releaseId: release.releaseId, maxAttempts: 3 }],
      );
      yield* contributions.reconcile({ format: 1, plugins: [{ enabled: true, release: changed }] });
      const suppressed = run("run:incompatible-definition", "completed", null, 2);
      yield* sink.write({
        events: [runEvent("incompatible-definition", suppressed, "run.created")],
      });
      assert.deepEqual(
        (yield* pending).map(({ payload }) => payload.runId),
        [completed.id],
      );
    }).pipe(Effect.provide(testLayer())),
);

it.effect(
  "rejects closed admission and rolls back when it closes during metadata installation",
  () =>
    Effect.gen(function* () {
      const contributions = yield* FinalizationContributions.FinalizationContributions;
      const sink = yield* EventSink.EventSinkV2;
      yield* seed;
      const closed = yield* contributions.install(release, () => false).pipe(Effect.flip);
      assert.equal(closed.reason, "unavailable");
      const blocked = run("run:closed", "completed");
      yield* sink.write({ events: [runEvent("closed", blocked, "run.created")] });
      assert.deepEqual(yield* pending, []);
      yield* contributions.install(release, () => true);
      let active = true;
      const interrupted = yield* contributions
        .install({ ...release, releaseId: "not-admitted" }, () => {
          const wasActive = active;
          active = false;
          return wasActive;
        })
        .pipe(Effect.flip);
      assert.equal(interrupted.reason, "unavailable");
      const retained = run("run:retained", "completed", null, 2);
      yield* sink.write({ events: [runEvent("retained", retained, "run.created")] });
      assert.deepEqual(
        (yield* pending).map(({ payload, request }) => [payload.runId, request.releaseId]),
        [[retained.id, release.releaseId]],
      );
    }).pipe(Effect.provide(testLayer())),
);

it.effect("finalizes a long run without loading every assistant message under the write lock", () =>
  Effect.gen(function* () {
    const contributions = yield* FinalizationContributions.FinalizationContributions;
    const sink = yield* EventSink.EventSinkV2;
    yield* seed;
    yield* contributions.install(release, () => true);
    const initial = run();
    yield* sink.write({ events: [runEvent("started", initial, "run.created")] });
    const messageCount = 400;
    const filler = "x".repeat(4_096);
    const history = Array.from({ length: messageCount }, (_, index) =>
      answerEvent(`history-${index}`, initial.id, filler, index + 1),
    );
    const complete = { ...initial, status: "completed" as const, completedAt: now };
    let turnItemPayloadBytes = 0;
    let turnItemRows = 0;
    yield* sink
      .write({
        events: [
          ...history,
          answerEvent("final-answer", initial.id, "Committed final evidence", messageCount + 1),
          runEvent("completed", complete),
        ],
      })
      .pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          const [query] = statement.compile();
          if (!query.includes("FROM orchestration_v2_projection_turn_items")) {
            return Effect.succeed(statement);
          }
          // The driver hands every decoded row batch to the statement's row transform.
          const observed = statement as unknown as {
            transformRows: ((rows: ReadonlyArray<object>) => ReadonlyArray<object>) | undefined;
          };
          const transformRows = observed.transformRows;
          observed.transformRows = (rows) => {
            for (const row of rows) {
              const payload = (row as { readonly payload_json?: unknown }).payload_json;
              if (typeof payload !== "string") continue;
              turnItemRows += 1;
              turnItemPayloadBytes += Buffer.byteLength(payload);
            }
            return transformRows === undefined ? rows : transformRows(rows);
          };
          return Effect.succeed(statement);
        }),
      );
    const tasks = yield* pending;
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]?.payload.resultText, "Committed final evidence");
    assert.equal(turnItemRows, 1);
    assert.isBelow(turnItemPayloadBytes, filler.length);
  }).pipe(Effect.provide(testLayer())),
);
