import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "effect-rstest";
import { CheckpointId } from "@t3tools/contracts/baseSchemas";
import { projectServerFeatures } from "@t3tools/plugin-api/feature-release";
import { readFeatureInstallation } from "@t3tools/plugin-api/installation";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as DomainCommit from "./DomainCommit.ts";
import * as DomainRegistry from "./DomainRegistry.ts";
import { installer, onCompanionHost, writeCompanion } from "./featureCompanionFixture.ts";
import * as FeatureRuntime from "./FeatureRuntime.ts";
import * as FinalizationContributions from "./FinalizationContributions.ts";
import * as TaskRegistry from "./TaskRegistry.ts";
import {
  commit,
  finalizationLayer,
  receipts,
  release,
  run,
  runEvent,
  seed,
  selection,
} from "./testing/FinalizationDuplicateEvents.fixture.ts";

const scratchDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "finalization-duplicates-" });
  return path.join(directory, "statev2.sqlite");
});

const reopen = <A, E, R>(filename: string, session: Effect.Effect<A, E, R>) =>
  session.pipe(Effect.provide(finalizationLayer(filename)), Effect.scoped);

const restoreSelection = Effect.gen(function* () {
  const contributions = yield* FinalizationContributions.FinalizationContributions;
  yield* contributions.reconcile(selection);
  return contributions;
});

const started = run("run:duplicates");
const completed = run("run:duplicates", "completed");

it.effect("persists a shared queue independently of finalization receipt identity", () =>
  Effect.gen(function* () {
    const filename = yield* scratchDatabase;
    const shared = {
      ...release,
      format: 29,
      releaseId: "fixture-v2",
      finalizations: [{ ...release.finalizations![0]!, version: 2, serializationKey: "reports" }],
    } as const;
    const enabled = { format: 1, plugins: [{ enabled: true, release: shared }] } as const;
    const queued = yield* reopen(
      filename,
      Effect.gen(function* () {
        const contributions = yield* FinalizationContributions.FinalizationContributions;
        yield* seed;
        yield* contributions.install(release, () => true);
        yield* contributions.install(shared, () => true);
        yield* commit([runEvent("started", started, "run.created")]);
        const triggers = yield* commit([runEvent("completed", completed)]);
        yield* contributions.enqueue(triggers);
        yield* commit([runEvent("next", run("run:next", "completed", null, 2), "run.created")]);
        yield* contributions.reconcile({
          format: 1,
          plugins: [{ enabled: false, release: shared }],
        });
        return yield* receipts;
      }),
    );
    assert.lengthOf(queued, 2);
    assert.notEqual(queued[0]!.effectId, queued[1]!.effectId);
    yield* reopen(
      filename,
      Effect.gen(function* () {
        const contributions = yield* FinalizationContributions.FinalizationContributions;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* contributions.reconcile(enabled);
        for (const { effectId } of queued) {
          const { request, attemptCount } = Option.getOrThrow(yield* outbox.get(effectId));
          if (request.type !== "plugin.task") throw new Error("Expected a finalization task");
          assert.equal(request.task.serializationKey, "reports");
          assert.equal(request.task.key, effectId);
          assert.equal(attemptCount, 0);
          assert.equal(
            yield* contributions.admit({
              pluginId: shared.pluginId,
              releaseId: shared.releaseId,
              taskKey: effectId,
            }),
            "current",
          );
        }
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("deduplicates a terminal trigger replayed after the service reopens", () =>
  Effect.gen(function* () {
    const filename = yield* scratchDatabase;

    const first = yield* reopen(
      filename,
      Effect.gen(function* () {
        const contributions = yield* FinalizationContributions.FinalizationContributions;
        yield* seed;
        yield* contributions.install(release, () => true);
        yield* commit([runEvent("started", started, "run.created")]);
        const triggers = yield* commit([runEvent("completed", completed)]);
        assert.deepEqual(
          triggers.map(({ phase }) => phase),
          ["terminal"],
        );
        return { triggers, receipts: yield* receipts };
      }),
    );
    assert.lengthOf(first.receipts, 1);
    assert.equal(first.receipts[0]?.phase, "terminal");
    assert.equal(first.receipts[0]?.status, "pending");

    const replayed = yield* reopen(
      filename,
      Effect.gen(function* () {
        const contributions = yield* FinalizationContributions.FinalizationContributions;
        const pending = {
          pluginId: release.pluginId,
          releaseId: release.releaseId,
          taskKey: first.receipts[0]!.effectId,
        };
        assert.equal(yield* contributions.admit(pending), "stale");
        const another = run("run:before-selection", "completed", null, 2);
        assert.deepEqual(yield* commit([runEvent("unselected", another, "run.created")]), []);
        assert.deepEqual(yield* receipts, first.receipts);
        yield* contributions.reconcile(selection);
        assert.equal(yield* contributions.admit(pending), "current");
        // A crash after projection but before acknowledgement re-delivers the prepared trigger.
        yield* contributions.enqueue(first.triggers);
        const reprepared = yield* commit([runEvent("completed-replayed", completed)]);
        return { reprepared, receipts: yield* receipts };
      }),
    );
    assert.deepEqual(replayed.reprepared, []);
    assert.deepEqual(replayed.receipts, first.receipts);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("enqueues a checkpoint-ready trigger once beside an earlier terminal receipt", () =>
  Effect.gen(function* () {
    const filename = yield* scratchDatabase;
    const checkpointed = { ...completed, checkpointId: CheckpointId.make("checkpoint:duplicates") };

    const terminal = yield* reopen(
      filename,
      Effect.gen(function* () {
        const contributions = yield* FinalizationContributions.FinalizationContributions;
        yield* seed;
        yield* contributions.install(release, () => true);
        yield* commit([runEvent("started", started, "run.created")]);
        yield* commit([runEvent("completed", completed)]);
        return yield* receipts;
      }),
    );
    assert.deepEqual(
      terminal.map(({ phase }) => phase),
      ["terminal"],
    );

    const ready = yield* reopen(
      filename,
      Effect.gen(function* () {
        const contributions = yield* restoreSelection;
        const triggers = yield* commit([runEvent("checkpoint-ready", checkpointed)]);
        assert.deepEqual(
          triggers.map(({ phase }) => phase),
          ["checkpoint-ready"],
        );
        yield* contributions.enqueue(triggers);
        assert.deepEqual(yield* commit([runEvent("checkpoint-repeat", checkpointed)]), []);
        return { triggers, receipts: yield* receipts };
      }),
    );
    assert.deepEqual(
      ready.receipts.map(({ phase }) => phase),
      ["checkpoint-ready", "terminal"],
    );
    assert.deepEqual(
      ready.receipts.find(({ phase }) => phase === "terminal"),
      terminal[0],
    );
    const checkpoint = ready.receipts.find(({ phase }) => phase === "checkpoint-ready");
    assert.notEqual(checkpoint?.effectId, terminal[0]?.effectId);
    assert.equal(checkpoint?.status, "pending");

    const afterRestart = yield* reopen(
      filename,
      Effect.gen(function* () {
        const contributions = yield* restoreSelection;
        yield* contributions.enqueue(ready.triggers);
        assert.deepEqual(yield* commit([runEvent("checkpoint-restarted", checkpointed)]), []);
        return yield* receipts;
      }),
    );
    assert.deepEqual(afterRestart, ready.receipts);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
it.effect("rechecks a queued finalization after disable, restart and release replacement", () =>
  Effect.gen(function* () {
    const filename = yield* scratchDatabase;
    const key = yield* reopen(
      filename,
      Effect.gen(function* () {
        const contributions = yield* FinalizationContributions.FinalizationContributions;
        yield* seed;
        yield* contributions.install(release, () => true);
        yield* commit([runEvent("started", started, "run.created")]);
        yield* commit([runEvent("completed", completed)]);
        const receipt = (yield* receipts)[0];
        assert.isDefined(receipt);
        const task = {
          pluginId: release.pluginId,
          releaseId: release.releaseId,
          taskKey: receipt.effectId,
        };
        const admission = contributions.admit(task);
        assert.equal(
          yield* contributions.admit({ ...task, taskKey: "ordinary-task" }),
          "not-finalization",
        );
        assert.equal(yield* admission, "current");
        yield* contributions.reconcile({ format: 1, plugins: [{ enabled: false, release }] });
        assert.equal(yield* admission, "stale");
        return task;
      }),
    );
    yield* reopen(
      filename,
      Effect.gen(function* () {
        const contributions = yield* FinalizationContributions.FinalizationContributions;
        assert.equal(yield* contributions.admit(key), "stale");
        yield* contributions.install({ ...release, releaseId: "fixture-v2" }, () => true);
        assert.equal(yield* contributions.admit(key), "stale");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "keeps an enabled companion's validated finalizations scheduling while its Node code is missing",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const source = yield* fs.makeTempDirectoryScoped();
      const stateDir = yield* fs.makeTempDirectoryScoped();
      const filename = yield* scratchDatabase;
      const { pin, inventorySha256 } = yield* writeCompanion(source, {
        finalizations: { domains: release.domains!, finalizations: release.finalizations! },
      });
      const companions = yield* installer(stateDir);
      yield* companions.enable(source, pin);
      const read = onCompanionHost(readFeatureInstallation(stateDir));
      const layerConfig = Layer.effect(
        ServerConfig.ServerConfig,
        Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, stateDir })),
      ).pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "finalization-config-" })),
      );
      const host = FeatureRuntime.layer.pipe(
        Layer.provide(layerConfig),
        Layer.provideMerge(DomainCommit.layer),
        Layer.provideMerge(
          Layer.mergeAll(DomainRegistry.layer, TaskRegistry.layer, SecureRandom.layerWebCrypto),
        ),
      );
      // Restart the server on the same database and report the phases a finished run queues.
      const restart = (label: string, ordinal: number) =>
        reopen(
          filename,
          Effect.gen(function* () {
            const installation = yield* read;
            yield* Layer.build(host).pipe(
              Effect.provideService(FeatureRuntime.InstalledFeatures, installation),
              Effect.provideService(HostProcess.Environment, {}),
            );
            const id = `run:${label}`;
            const checkpoint = CheckpointId.make(`checkpoint:${label}`);
            yield* commit([
              runEvent(`${label}:started`, run(id, "running", null, ordinal), "run.created"),
            ]);
            const triggers = yield* commit([
              runEvent(`${label}:completed`, run(id, "completed", checkpoint, ordinal)),
            ]);
            return {
              enabled: installation?.selection.plugins.map(({ enabled }) => enabled),
              nodeFiles: installation?.nodeFiles.size,
              phases: triggers.map(({ phase }) => phase),
              receipts: (yield* receipts).length,
            };
          }),
        );

      // A healthy run validated and persisted the declarations.
      yield* reopen(
        filename,
        Effect.gen(function* () {
          const installation = yield* read;
          yield* seed;
          const contributions = yield* FinalizationContributions.FinalizationContributions;
          yield* contributions.install(
            projectServerFeatures(installation!.selection).plugins[0]!.release,
            () => true,
          );
        }),
      );
      const node = path.join(stateDir, "feature-artifacts", "installed", inventorySha256);
      yield* fs.remove(path.join(node, "files", "node", "mf-manifest.json"));

      assert.deepEqual(yield* restart("missing", 1), {
        enabled: [false],
        nodeFiles: 0,
        phases: ["terminal", "checkpoint-ready"],
        receipts: 2,
      });

      yield* companions.disable();
      assert.deepEqual(yield* restart("disabled", 2), {
        enabled: [false],
        nodeFiles: 0,
        phases: [],
        receipts: 2,
      });
      yield* reopen(
        filename,
        Effect.gen(function* () {
          yield* (yield* FinalizationContributions.FinalizationContributions).reconcile({
            format: 1,
            plugins: [],
          });
          const id = "run:omitted";
          yield* commit([runEvent("omitted:started", run(id, "running", null, 3), "run.created")]);
          assert.isEmpty(
            yield* commit([runEvent("omitted:completed", run(id, "completed", null, 3))]),
          );
          assert.lengthOf(yield* receipts, 2);
        }),
      );
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest)), Effect.scoped),
);
