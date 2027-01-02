import { assert, it } from "effect-rstest";
import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const layerTest = TurnItemPositionStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.effect("reuses an item's position across reservations before it is saved", () =>
  Effect.gen(function* () {
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const input = {
      threadId: ThreadId.make("thread:position-reuse"),
      turnItemId: TurnItemId.make("item:streaming"),
      runId: null,
    };
    const first = yield* positions.allocate(input);
    assert.equal(first, 1);

    const next = yield* positions.allocate({
      ...input,
      turnItemId: TurnItemId.make("item:next"),
    });
    assert.equal(next, first + 1);
    assert.equal(yield* positions.allocate(input), first);
    assert.equal(
      yield* positions.allocate({
        ...input,
        runId: RunId.make("run:moved"),
        runOrdinal: 2,
      }),
      2_000_001,
    );
    assert.equal(
      yield* positions.allocate({ ...input, threadId: ThreadId.make("thread:other") }),
      1,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a new notice without a run goes last and existing notices keep their place", () =>
  Effect.gen(function* () {
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const threadId = ThreadId.make("thread:notice");
    const now = yield* DateTime.now;
    const notice = (key: string) =>
      ({
        id: TurnItemId.make(key),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        parentItemId: null,
        nativeItemRef: null,
        ordinal: 0,
        status: "completed",
        type: "system_notice",
        title: "Work not started",
        message: "The parent stopped.",
        level: "info",
        startedAt: now,
        updatedAt: now,
        completedAt: now,
      }) as const;
    const old = yield* positions.allocate({ threadId, runId: null, turnItemId: notice("old").id });
    const message = yield* positions.allocate({
      threadId,
      runId: RunId.make("run:1"),
      runOrdinal: 1,
      turnItemId: TurnItemId.make("message"),
    });
    assert.isBelow(old, message);
    assert.equal((yield* positions.normalize(notice("old"))).ordinal, old);
    const fresh = yield* positions.normalize(notice("fresh"));
    assert.isAbove(fresh.ordinal, message);
    assert.equal((yield* positions.normalize(notice("fresh"))).ordinal, fresh.ordinal);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("does not reuse a rolled-back first slot claimed by another item", () =>
  Effect.gen(function* () {
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const input = {
      threadId: ThreadId.make("thread:rollback"),
      turnItemId: TurnItemId.make("item:retry"),
      runId: null,
      placement: "run_start" as const,
    };
    const undo: Array<() => void> = [];
    assert.equal(
      yield* positions
        .allocate(input)
        .pipe(Effect.provideService(TurnItemPositionStore.Undo, undo)),
      0,
    );
    const claim = yield* positions.prepare(input);
    for (const revert of undo.reverse()) revert();
    assert.equal(
      yield* positions.allocate({ ...input, turnItemId: TurnItemId.make("item:other") }),
      0,
    );
    assert.equal(claim(), 1);
  }).pipe(Effect.provide(Layer.fresh(layerTest))),
);
