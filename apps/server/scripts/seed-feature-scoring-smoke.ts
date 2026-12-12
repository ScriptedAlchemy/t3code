#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- Seeds a disposable workspace with Node filesystem fixtures.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EventId,
  MessageId,
  NodeId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import { scoringIdentity, scoringRelease } from "@t3tools/plugin-thread-context/scoring-metadata";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import { Command, Flag } from "effect/cli";

import {
  FEATURE_SCORING_SMOKE_CHECKPOINT_ID,
  FEATURE_SCORING_SMOKE_RESULT_TEXT,
  FEATURE_SCORING_SMOKE_RUN_ID,
  type FeatureScoringSmokeSeed,
} from "../../../scripts/lib/featureScoringSmokeEvidence.ts";
import * as ServerConfig from "../src/config.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ThreadViewers from "../src/orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../src/orchestration-v2/TurnItemPositionStore.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as DomainStore from "../src/plugins/DomainStore.ts";
import * as FinalizationContributions from "../src/plugins/FinalizationContributions.ts";

class ScoringSmokeSeedError extends Schema.TaggedError<
  ScoringSmokeSeedError,
  { readonly brand: unique symbol }
>()("ScoringSmokeSeedError", { stage: Schema.String, cause: Schema.Defect() }) {}

const check = (stage: string, assertion: () => void) =>
  Effect.try({
    try: assertion,
    catch: (cause) => new ScoringSmokeSeedError({ stage, cause }),
  });

function isolatedPaths(filename: string) {
  const databasePath = NodeFS.realpathSync(filename);
  const stateDir = NodePath.dirname(databasePath);
  const baseDir = NodePath.dirname(stateDir);
  const smokeDir = NodePath.dirname(baseDir);
  NodeAssert.equal(NodePath.basename(databasePath), "statev2.sqlite");
  NodeAssert.equal(NodePath.basename(stateDir), "userdata");
  NodeAssert.ok(
    NodePath.basename(smokeDir).startsWith("t3-desktop-launch-"),
    "Scoring seed writes only the packaged smoke runner's isolated fixture copy.",
  );
  NodeAssert.equal(NodePath.dirname(smokeDir), NodeFS.realpathSync(NodeOS.tmpdir()));
  NodeAssert.equal(
    NodeFS.existsSync(NodePath.join(stateDir, "server-runtime.json")),
    false,
    "The scoring fixture must be seeded before the packaged server starts.",
  );
  return { databasePath, baseDir };
}

function seedLayer(filename: string, baseDir: string) {
  const identity = ServerEnvironment.layerIdentity.pipe(
    Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
    Layer.provide(SecureRandom.layerWebCrypto),
  );
  const stores = Layer.mergeAll(
    identity,
    DomainStore.layer,
    EffectOutbox.layer,
    CommandReceiptStore.layer,
    EventStore.layer,
    ProjectStore.layer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ThreadViewers.layer,
    TurnItemPositionStore.layer,
  ).pipe(Layer.provideMerge(SqlitePersistence.layerFromPath(filename)));
  const finalizations = FinalizationContributions.layer.pipe(Layer.provideMerge(stores));
  return EventSink.layerFromStoresWithFeatures.pipe(
    Layer.provideMerge(finalizations),
    Layer.provide(SecureRandom.layerWebCrypto),
  );
}

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const finalizations = yield* FinalizationContributions.FinalizationContributions;
  const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* identity.getEnvironmentId;
  const rows = yield* sql<{ thread_id: string }>`
    SELECT thread_id FROM orchestration_v2_projection_threads
    WHERE json_extract(payload_json, '$.title') = 'Release launch check'
      AND json_extract(payload_json, '$.deletedAt') IS NULL
  `;
  yield* check("fixture-thread", () => NodeAssert.equal(rows.length, 1));
  const thread = yield* projections.getThread(ThreadId.make(rows[0]!.thread_id));
  const project = yield* projects.get(thread.projectId);
  if (Option.isNone(project))
    return yield* new ScoringSmokeSeedError({
      stage: "fixture-project",
      cause: "The seeded thread's project is unavailable.",
    });
  const existing = yield* sql`SELECT run_id FROM orchestration_v2_projection_runs
    WHERE run_id = ${FEATURE_SCORING_SMOKE_RUN_ID}`;
  yield* check("fresh-fixture", () => NodeAssert.equal(existing.length, 0));
  const ordinals = yield* sql<{ next_ordinal: number }>`
    SELECT COALESCE(MAX(ordinal), 0) + 1 AS next_ordinal
    FROM orchestration_v2_projection_runs WHERE thread_id = ${thread.id}
  `;
  const now = yield* DateTime.now;
  const runId = RunId.make(FEATURE_SCORING_SMOKE_RUN_ID);
  const checkpointId = CheckpointId.make(FEATURE_SCORING_SMOKE_CHECKPOINT_ID);
  const rootNodeId = NodeId.make("feature-scoring-smoke-node");
  const scopeId = CheckpointScopeId.make("feature-scoring-smoke-scope");
  const run: OrchestrationV2Run = {
    id: runId,
    threadId: thread.id,
    ordinal: ordinals[0]!.next_ordinal,
    providerInstanceId: thread.providerInstanceId,
    modelSelection: thread.modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make("feature-scoring-smoke-user"),
    rootNodeId,
    activeAttemptId: null,
    status: "completed",
    requestedAt: now,
    startedAt: now,
    completedAt: now,
    checkpointId: null,
    contextHandoffId: null,
  };
  const event = (id: string) => ({
    id: EventId.make(`feature-scoring-smoke-${id}`),
    threadId: thread.id,
    runId,
    occurredAt: now,
  });
  yield* finalizations.install(
    scoringRelease("http://127.0.0.1:3105/mf-manifest.json"),
    () => true,
  );
  yield* sink.write({
    events: [
      { ...event("terminal"), type: "run.created", payload: run },
      {
        ...event("node"),
        type: "node.updated",
        payload: {
          id: rootNodeId,
          threadId: thread.id,
          runId,
          parentNodeId: null,
          rootNodeId,
          kind: "root_turn",
          status: "completed",
          countsForRun: true,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: scopeId,
          startedAt: now,
          completedAt: now,
        },
      },
      {
        ...event("scope"),
        type: "checkpoint-scope.created",
        payload: {
          id: scopeId,
          threadId: thread.id,
          runId,
          nodeId: rootNodeId,
          parentScopeId: null,
          providerThreadId: null,
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: project.value.workspaceRoot,
          createdAt: now,
        },
      },
      {
        ...event("answer"),
        type: "turn-item.updated",
        payload: {
          id: TurnItemId.make("feature-scoring-smoke-answer"),
          threadId: thread.id,
          runId,
          nodeId: rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "assistant_message",
          messageId: MessageId.make("feature-scoring-smoke-message"),
          phase: "final_answer",
          text: FEATURE_SCORING_SMOKE_RESULT_TEXT,
          streaming: false,
        },
      },
    ],
  });
  const terminalReceipts = yield* sql`SELECT task_id FROM plugin_finalization_receipts
    WHERE plugin_id = ${scoringIdentity.pluginId}`;
  yield* check("terminal-does-not-score", () => NodeAssert.equal(terminalReceipts.length, 0));
  yield* sink.write({
    events: [
      {
        ...event("checkpoint"),
        type: "checkpoint.captured",
        payload: {
          id: checkpointId,
          threadId: thread.id,
          scopeId,
          runId,
          nodeId: rootNodeId,
          parentCheckpointId: null,
          ordinalWithinScope: 1,
          appRunOrdinal: run.ordinal,
          ref: CheckpointRef.make("feature-scoring-smoke-ref"),
          status: "ready",
          files: [],
          capturedAt: now,
        },
      },
      { ...event("ready"), type: "run.updated", payload: { ...run, checkpointId } },
    ],
  });
  const scheduled = yield* sql<{ task_id: string; status: string; attempt_count: number }>`
    SELECT receipts.task_id, tasks.status, tasks.attempt_count
    FROM plugin_finalization_receipts AS receipts
    JOIN orchestration_v2_effect_outbox AS tasks ON tasks.effect_id = receipts.task_id
    WHERE receipts.plugin_id = ${scoringIdentity.pluginId}
  `;
  yield* check("pending-checkpoint-task", () => {
    NodeAssert.equal(scheduled.length, 1);
    NodeAssert.equal(scheduled[0]?.status, "pending");
    NodeAssert.equal(scheduled[0]?.attempt_count, 0);
  });
  return {
    environmentId,
    projectId: thread.projectId,
    threadId: thread.id,
    runId,
    checkpointId,
    taskId: scheduled[0]!.task_id,
    resultText: FEATURE_SCORING_SMOKE_RESULT_TEXT,
  } satisfies FeatureScoringSmokeSeed;
});

function seedFeatureScoringSmoke(filename: string): Promise<FeatureScoringSmokeSeed> {
  const { databasePath, baseDir } = isolatedPaths(filename);
  return Effect.runPromise(
    seed.pipe(
      Effect.provide(seedLayer(databasePath, baseDir).pipe(Layer.provideMerge(NodeServices.layer))),
      Effect.scoped,
    ),
  );
}

const command = Command.make(
  "seed-feature-scoring-smoke",
  {
    database: Flag.String("database"),
    output: Flag.String("output").pipe(Flag.optional),
  },
  ({ database, output }) =>
    Effect.tryPromise({
      try: () => seedFeatureScoringSmoke(database),
      catch: (cause) => new ScoringSmokeSeedError({ stage: "seed", cause }),
    }).pipe(
      Effect.flatMap((result) =>
        Option.match(output, {
          onNone: () => Console.log(JSON.stringify(result)),
          onSome: (filename) =>
            Effect.flatMap(FileSystem.FileSystem, (fs) =>
              fs.writeFileString(filename, JSON.stringify(result)),
            ),
        }),
      ),
    ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
