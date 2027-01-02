import { assert, it } from "effect-rstest";
import { EventId, ProjectId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import { makeDynamicToolItem, turnItemUpdatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as StepSaver from "./StepSaver.ts";

const [busy, idle] = [ThreadId.make("busy"), ThreadId.make("idle")] as const;
const [followed, unfollowed] = [ProjectId.make("followed"), ProjectId.make("unfollowed")] as const;
const run = RunId.make("run");
const writing = Context.Reference<boolean>("test/writing", { defaultValue: () => false });
const at = DateTime.makeUnsafe(0);

/** A saver over a batch that holds the newest report of each item, as ProgressBuffer does. */
const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const [id, project] of [
    [busy, followed],
    [idle, unfollowed],
  ] as const)
    yield* sql`INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (${id}, ${project}, ${id}, 'codex', 'full-access', 'default', '', '', '{}')`;
  const saves: Array<ReadonlyArray<ThreadId>> = [];
  const batch = new Map<string, { stored: OrchestrationV2StoredEvent; passed: boolean }>();
  const state = { failing: false, sequence: 0 };
  const saver = yield* StepSaver.make(
    (ids) =>
      Effect.gen(function* () {
        saves.push(ids);
        yield* Effect.yieldNow;
        if (state.failing)
          return yield* new SqlError.SqlError({
            reason: new SqlError.LockTimeoutError({ cause: null }),
          });
        const taken = [...batch.values()].filter(({ stored }) =>
          ids.includes(stored.event.threadId),
        );
        for (const { stored } of taken)
          if (stored.event.type === "turn-item.updated") batch.delete(stored.event.payload.id);
        saver.settle(
          taken,
          taken.filter(({ passed }) => !passed),
        );
      }),
    writing,
  );
  const report = (
    threadId: ThreadId,
    id: string,
    status: "running" | "completed",
    options: { readonly passed?: boolean } = {},
  ) =>
    Effect.gen(function* () {
      const item = makeDynamicToolItem(threadId, TurnItemId.make(id), at, { status });
      const sequence = ++state.sequence;
      const event = { ...turnItemUpdatedEvent(id, item), id: EventId.make(`${id}:${sequence}`) };
      const stored = { sequence, commandId: null, event };
      batch.set(id, { stored, passed: options.passed === true });
      saver.report(stored, run);
      yield* settled;
    });
  const read = (boundToSnapshot = false) =>
    StepSaver.beforeRead(sql, { threadId: busy, projectId: followed, boundToSnapshot });
  return { sql, saves, state, report, read };
});
/** Lets the saver's fiber run until it waits. An in-memory database answers without a real wait. */
const settled = Effect.yieldNow.pipe(Effect.repeat({ times: 100 }));

it.effect("saves once in a gap however many workers wait, and never an idle project", () =>
  Effect.gen(function* () {
    const { sql, saves, report } = yield* setup;
    yield* report(busy, "unwatched", "running");
    assert.isEmpty(saves);
    yield* Effect.scoped(
      Effect.gen(function* () {
        for (let worker = 0; worker < 3; worker++) yield* StepSaver.follow(sql, followed);
        yield* settled;
        assert.deepEqual(saves, [[busy]]);
        yield* report(idle, "elsewhere", "running");
        for (const id of ["a", "b", "c"]) yield* report(busy, id, "running");
        yield* TestClock.adjust("4999 millis");
        yield* settled;
        assert.lengthOf(saves, 1);
        yield* TestClock.adjust("1 millis");
        yield* settled;
        assert.deepEqual(saves, [[busy], [busy]]);
        yield* TestClock.adjust("1 minute");
        yield* settled;
        assert.lengthOf(saves, 2);
      }),
    );
    yield* report(busy, "a", "completed");
    yield* TestClock.adjust("1 minute");
    yield* settled;
    assert.lengthOf(saves, 2);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("rests after a record too old to write, and keeps trying one that failed", () =>
  Effect.gen(function* () {
    const { sql, saves, state, report } = yield* setup;
    yield* StepSaver.follow(sql, followed);
    yield* report(busy, "passed", "running", { passed: true });
    yield* TestClock.adjust("1 minute");
    yield* settled;
    assert.lengthOf(saves, 1);

    state.failing = true;
    yield* report(busy, "failing", "running");
    assert.lengthOf(saves, 2);
    yield* TestClock.adjust("5 seconds");
    yield* settled;
    assert.lengthOf(saves, 3);
    state.failing = false;
    yield* TestClock.adjust("5 seconds");
    yield* settled;
    yield* TestClock.adjust("1 minute");
    yield* settled;
    assert.lengthOf(saves, 4);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("saves for a read once in a gap, not for one bound to a snapshot or inside a write", () =>
  Effect.gen(function* () {
    const { sql, saves, report, read } = yield* setup;
    yield* report(busy, "a", "running");
    yield* read(true);
    yield* read().pipe(Effect.provideService(writing, true));
    yield* sql.withTransaction(read());
    assert.isEmpty(saves);
    yield* Effect.all([read(), read(), read()], { concurrency: "unbounded" });
    assert.lengthOf(saves, 1);
    yield* report(busy, "a", "completed");
    yield* read();
    assert.lengthOf(saves, 1);
    yield* TestClock.adjust("5 seconds");
    yield* read();
    assert.lengthOf(saves, 2);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("waits for a plugin that pages through the thread", () =>
  Effect.gen(function* () {
    const { sql, saves, report, read } = yield* setup;
    yield* StepSaver.follow(sql, followed);
    yield* StepSaver.reading(sql, busy);
    yield* report(busy, "a", "running");
    for (let page = 0; page < 10; page++) {
      yield* TestClock.adjust("900 millis");
      yield* read();
      yield* StepSaver.reading(sql, busy);
    }
    yield* settled;
    assert.isEmpty(saves);
    yield* TestClock.adjust("1 seconds");
    yield* settled;
    assert.deepEqual(saves, [[busy]]);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("saves a step that text followed, and not text alone", () =>
  Effect.gen(function* () {
    const { saves, report, read } = yield* setup;
    yield* report(busy, "a", "running");
    yield* report(busy, "a", "running");
    yield* read();
    assert.lengthOf(saves, 1);
    yield* report(busy, "a", "running");
    yield* TestClock.adjust("5 seconds");
    yield* read();
    assert.lengthOf(saves, 1);
  }).pipe(Effect.scoped, Effect.provide(SqlitePersistence.layerMemory)),
);
