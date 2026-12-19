import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CheckpointId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as FinalizationContributions from "./FinalizationContributions.ts";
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
