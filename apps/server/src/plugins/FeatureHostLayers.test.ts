import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { defineFeatureTask } from "@t3tools/plugin-api/feature-domain";
import { FeatureEvidence } from "@t3tools/plugin-api/feature-evidence";
import { FeatureFinalizationInput } from "@t3tools/plugin-api/feature-finalization";
import { FeatureGeneration, FeatureGenerationError } from "@t3tools/plugin-api/feature-generation";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { PluginTaskExecution } from "../orchestration-v2/PluginTaskExecution.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as FeatureProviders from "../textGeneration/FeatureProviders.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as DomainRegistry from "./DomainRegistry.ts";
import * as FeatureEvidenceHost from "./FeatureEvidenceHost.ts";
import * as FeatureHostLayers from "./FeatureHostLayers.ts";
import * as FinalizationContributions from "./FinalizationContributions.ts";
import * as TaskRegistry from "./TaskRegistry.ts";
import {
  receipts,
  release,
  run,
  runEvent,
  seed,
} from "./testing/FinalizationDuplicateEvents.fixture.ts";

const layer = EffectWorker.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      EffectOutbox.layer,
      Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
        execute: () => Effect.die("Unexpected core effect"),
      }),
      FeatureHostLayers.layerTasks.pipe(
        Layer.provideMerge(RuntimeLayer.layerEventSink),
        Layer.provide(
          Layer.merge(
            Layer.succeed(FeatureProviders.FeatureProviders, {
              models: () => Effect.succeed([]),
              generate: () =>
                Effect.fail(new FeatureGenerationError({ code: "unavailable", retryable: false })),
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
  Layer.provideMerge(FeatureHostLayers.layerProjects),
  Layer.provideMerge(FeatureHostLayers.layerEvents),
  Layer.provide(ServerConfig.layerTest("/fixture", { prefix: "feature-host-" })),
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

if (!release.domains) throw new Error("Expected the finalization fixture");
const task = { ...release.domains[0]!.tasks[0]!, resourceClass: "generation" as const };
const declaration = { ...release.domains[0]!, commands: [], tasks: [task] };
const selected = { ...release, domains: [declaration] } as const;
const prepare = Effect.fn("test.prepareFinalization")(function* (revokeDuringTask = false) {
  const domains = yield* DomainRegistry.DomainRegistry;
  const tasks = yield* TaskRegistry.TaskRegistry;
  const evidence = yield* FeatureEvidenceHost.FeatureEvidenceHost;
  const contributions = yield* FinalizationContributions.FinalizationContributions;
  const sink = yield* EventSink.EventSinkV2;
  const revoke = contributions.reconcile({ format: 1, plugins: [] }).pipe(Effect.orDie);
  const calls: string[] = [];
  yield* domains.claimSelection;
  const registration = yield* domains.register({
    pluginId: release.pluginId,
    releaseId: release.releaseId,
    generation: "test-generation",
    domain: {
      declaration,
      initialState: 0,
      state: Schema.Int,
      commands: [],
      events: [{ localId: "scored", version: 1, payload: Schema.Int }],
      tasks: [
        defineFeatureTask({
          ...task,
          payload: FeatureFinalizationInput,
          error: Schema.Never,
          run: (input) =>
            Effect.gen(function* () {
              calls.push(input.phase);
              const workspace = yield* (yield* FeatureEvidence).readWorkspace.pipe(Effect.orDie);
              assert.equal(workspace.threadTitle, "Finalization fixture");
              const generation = yield* FeatureGeneration;
              assert.isDefined(generation.provider);
              const models = yield* generation.provider.models.pipe(Effect.orDie);
              assert.deepEqual(models, []);
              if (revokeDuringTask) {
                yield* revoke;
                const error = yield* generation.provider
                  .generate({
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("synthetic"),
                      model: "fixture",
                      revision: "fixture-1",
                    },
                    prompt: "Synthetic input",
                    output: Schema.Struct({ score: Schema.Int }),
                  })
                  .pipe(Effect.flip, Effect.orDie);
                calls.push(error.code);
              }
              return {
                state: 1,
                events: [{ localId: "scored", version: 1, payload: 1 }],
                intents: [],
                jobs: [],
                result: 1,
              };
            }),
        }),
      ],
    },
  });
  yield* tasks.register(registration, undefined, (scope, isCurrent) =>
    evidence.bind({ scope, isCurrent }),
  );
  yield* contributions.install(selected, registration.isCurrent);
  yield* seed;
  yield* sink.write({ events: [runEvent("started", run(), "run.created")] });
  yield* sink.write({ events: [runEvent("completed", run("run:finalization", "completed"))] });
  assert.equal((yield* receipts)[0]?.status, "pending");
  return { revoke, calls };
});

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
    const { calls } = yield* prepare(true);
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
