import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Latch from "effect/Latch";
import { estimateSerializedBytes } from "./LiveStreamBudget.ts";
import { isStepChange } from "./stepEvidence.ts";
import type { ProjectionStoreV2Error, ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import type { TurnItemPositionStoreV2Shape } from "./TurnItemPositionStore.ts";

export class ProgressRejected extends Schema.TaggedError<ProgressRejected>()("ProgressRejected", {
  cause: Schema.Defect(),
}) {}
export const publishedHead = Context.Reference<number | undefined>("t3/progress/head", {
  defaultValue: () => undefined,
});
type Stored = OrchestrationV2StoredEvent;
type Entry = { stored: Stored; bytes: number; runId: RunId; key: string; step: boolean };
type Buffer = Effect.Success<ReturnType<typeof make>>;

// The store and its read-only consumers are built before the sink. Bind the buffer
// to the lifetime of their writer, including when two databases are open at once.
const buffers = new WeakMap<SqlClient.SqlClient, Buffer>();
const forDatabase = (sql: SqlClient.SqlClient) => buffers.get(sql);

export const writing = Context.Reference<boolean>("t3/progress/writing", {
  defaultValue: () => false,
});
export const view = Context.Reference<ReadonlyArray<Stored> | undefined>("t3/progress/view", {
  defaultValue: () => undefined,
});

const rejected = (error: unknown): boolean => {
  if (
    SqlError.isSqlError(error) &&
    (error.reason._tag === "UniqueViolation" || error.reason._tag === "ConstraintError")
  )
    return true;
  // Also isolate bad JSON, oversized values and an FTS trigger refusing a row.
  // Unknown failures (including a lost database worker) must keep progress pending.
  if (error instanceof Error && "errcode" in error && typeof error.errcode === "number") {
    return (
      error.errcode === 267 ||
      (error.errcode & 0xff) === 18 ||
      (error.errcode === 1 && error.message.includes("malformed JSON"))
    );
  }
  return error instanceof Error && error.cause !== undefined && rejected(error.cause);
};

export const make = Effect.fn("ProgressBuffer.make")(function* (
  projections: ProjectionStoreV2Shape,
  positions: TurnItemPositionStoreV2Shape,
  invalidate: (id: ThreadId) => Effect.Effect<void>,
  head: () => number,
  markRejected: Effect.Effect<void, ProjectionStoreV2Error>,
  commit: <E>(save: Effect.Effect<void, E>) => Effect.Effect<void, E | SqlError.SqlError>,
) {
  const sql = yield* SqlClient.SqlClient;
  const windowMs = yield* Config.Int("T3CODE_PROGRESS_WINDOW_MS").pipe(
    Config.withDefault(10_000),
    Effect.orDie,
  );
  const pending = new Map<ThreadId, Map<string, Entry>>();
  const failures = new Map<RunId, Deferred.Deferred<never, ProgressRejected>>();
  // The status last reported for each step, so plugins can be shown a step that changed at once.
  const reported = new Map<RunId, Map<string, string>>();
  const stepPending = Latch.makeUnsafe();
  const wake = yield* Queue.sliding<void>(1);
  let bytes = 0;
  let size = 0;
  let blocked = false;
  const snapshot = (id?: ThreadId) =>
    Array.from(id === undefined ? pending.values() : [pending.get(id)], (rows) =>
      Array.from(rows?.values() ?? [], (entry) => entry.stored),
    ).flat();
  const hasStep = (id?: ThreadId) =>
    (id === undefined ? [...pending.values()] : [pending.get(id)]).some((rows) =>
      rows?.values().some((entry) => entry.step),
    );
  const changesStep = ({ event }: Stored, runId: RunId) => {
    if (event.type !== "turn-item.updated") return false;
    const steps = reported.get(runId) ?? new Map<string, string>();
    const { id, status } = event.payload;
    const changed = isStepChange(steps.get(id), status);
    reported.set(runId, steps.set(id, status));
    return changed;
  };
  const put = (stored: Stored, key: string, runId: RunId) => {
    const id = stored.event.threadId;
    const rows = pending.get(id) ?? new Map<string, Entry>();
    const previous = rows.get(key);
    const length = estimateSerializedBytes(stored);
    bytes += length - (previous?.bytes ?? 0);
    if (!previous) size++;
    const step = changesStep(stored, runId) || previous?.step === true;
    if (step) Latch.openUnsafe(stepPending);
    rows.set(key, { stored, bytes: length, runId, key, step });
    pending.set(id, rows);
    if (size === 1 && !previous) Queue.offerUnsafe(wake, undefined);
  };
  const due = () => size >= 1000 || bytes >= 8 * 1024 * 1024 || windowMs <= 0;
  const save = Effect.fnUntraced(function* (ids?: ReadonlyArray<ThreadId>, completing?: RunId) {
    const watcher = completing && failures.get(completing);
    if (watcher && Deferred.isDoneUnsafe(watcher)) return yield* Deferred.await(watcher);
    if (!size) return;
    const captured = (ids ? [...new Set(ids)] : [...pending.keys()])
      .flatMap((id) => Array.from(pending.get(id)?.values() ?? []))
      .sort((a, b) => a.stored.sequence - b.stored.sequence);
    if (!captured.length) return;
    // A previous writer can release SQLite before its afterCommit hook drains memory.
    // Never replay those records over a later durable change (in particular, Stop).
    const [floorRows, headRows] = yield* sql.batch([
      sql`SELECT seq FROM sqlite_sequence WHERE name = 'orchestration_events'`,
      sql`SELECT thread_id,last_sequence FROM orchestration_v2_projection_threads
      WHERE thread_id IN ${sql.in([...new Set(captured.map((entry) => entry.stored.event.threadId))])}`,
    ]);
    // SQLite releases before publication; its sequence may already be ahead of live replay.
    const durableFloor = (floorRows as ReadonlyArray<{ seq: number }>)[0]?.seq ?? 0;
    const heads = new Map(
      (headRows as ReadonlyArray<{ thread_id: ThreadId; last_sequence: number }>).map((row) => [
        row.thread_id,
        row.last_sequence,
      ]),
    );
    const entries = captured.filter(
      ({ stored }) => stored.sequence > (heads.get(stored.event.threadId) ?? 0),
    );
    if (!entries.length) return;
    const failed: Array<{ entry: Entry; cause: unknown }> = [];
    const attempt = (rows: Entry[]) =>
      sql.withTransaction(
        projections.saveProgress(
          rows.map((row) => row.stored),
          durableFloor,
        ),
      );
    // SQLite may reject just one record. Roll back its savepoint, never the Stop
    // or run completion that caused the flush. Storage failures abort the whole save.
    yield* attempt(entries).pipe(
      Effect.catchIf(rejected, () =>
        Effect.forEach(
          Map.groupBy(entries, (row) => row.stored.event.threadId).values(),
          (rows) =>
            attempt(rows).pipe(
              Effect.catchIf(rejected, () =>
                Effect.forEach(
                  rows,
                  (entry) =>
                    attempt([entry]).pipe(
                      Effect.catchIf(rejected, (cause) =>
                        Effect.gen(function* () {
                          failed.push({ entry, cause });
                          yield* sql`UPDATE orchestration_v2_projection_threads SET last_sequence = ${entry.stored.sequence}
                     WHERE thread_id = ${entry.stored.event.threadId}`;
                        }),
                      ),
                    ),
                  { discard: true },
                ),
              ),
            ),
          { discard: true },
        ),
      ),
      Effect.onError((cause) =>
        Effect.sync(() => {
          if (!Cause.hasInterruptsOnly(cause)) blocked = size > 0;
        }),
      ),
    );
    // A successful terminal must not hide a lost completion. Roll back this
    // attempt; ingestion retries the save with the failed terminal instead.
    const lost = completing && failed.find(({ entry }) => entry.runId === completing);
    if (lost) return yield* new ProgressRejected({ cause: lost.cause });
    if (failed.length > 0) yield* markRejected;
    yield* sql.afterCommit(
      Effect.gen(function* () {
        for (const entry of captured) {
          const { event } = entry.stored;
          const rows = pending.get(event.threadId);
          if (rows?.get(entry.key) !== entry) continue;
          rows.delete(entry.key);
          if (!rows.size) pending.delete(event.threadId);
          size--;
          bytes -= entry.bytes;
          if (event.type === "turn-item.updated") positions.persisted(event.payload);
        }
        if (!hasStep()) Latch.closeUnsafe(stepPending);
        if (ids === undefined || !size) blocked = false;
        for (const { entry, cause } of failed) {
          yield* invalidate(entry.stored.event.threadId);
          const failure = failures.get(entry.runId);
          if (failure) yield* Deferred.fail(failure, new ProgressRejected({ cause }));
          yield* Effect.logError("Rejected provider progress", {
            runId: entry.runId,
            sequence: entry.stored.sequence,
            cause,
          });
        }
      }),
    );
  });
  const flush = Effect.fn("ProgressBuffer.flush")(
    function* (id?: ThreadId) {
      if (!size || (yield* writing)) return;
      if (id === undefined) return yield* commit(save());
      // Fork ancestry is immutable. Reads of unrelated threads need no writer lock.
      const sources = yield* sql<{ thread_id: ThreadId }>`
        WITH RECURSIVE history(thread_id) AS (
          SELECT ${id}
          UNION
          SELECT json_extract(t.payload_json, '$.forkedFrom.threadId')
          FROM orchestration_v2_projection_threads t JOIN history h ON t.thread_id = h.thread_id
          WHERE json_extract(t.payload_json, '$.forkedFrom.type') = 'run'
        ) SELECT thread_id FROM history`.pipe(NodeSqliteClient.readOnly);
      const ids = sources.map((row) => row.thread_id);
      if (ids.some((source) => pending.has(source))) yield* commit(save(ids));
    },
    (effect, _id?: ThreadId) =>
      effect.pipe(
        Effect.onError((cause) =>
          Effect.sync(() => {
            if (!Cause.hasInterruptsOnly(cause)) blocked = size > 0;
          }),
        ),
      ),
  );
  const drain = flush().pipe(
    Effect.catchCause((cause) => Effect.logError("Could not save provider progress", cause)),
  );
  const buffer = {
    snapshot,
    put,
    save,
    flush,
    due,
    head,
    has: (ids: ReadonlyArray<ThreadId>) => ids.some((id) => pending.has(id)),
    hasStep,
    stepPending,
    blocked: () => blocked && size > 0,
    watch: <A, E, R>(runId: RunId, consume: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        const failure = Deferred.makeUnsafe<never, ProgressRejected>();
        failures.set(runId, failure);
        return Effect.raceFirst(consume, Deferred.await(failure)).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (failures.get(runId) === failure) {
                failures.delete(runId);
                reported.delete(runId);
              }
            }),
          ),
        );
      }),
  };
  buffers.set(sql, buffer);
  yield* Effect.addFinalizer(() =>
    drain.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          buffers.delete(sql);
        }),
      ),
    ),
  );
  yield* Effect.forever(
    Effect.gen(function* () {
      yield* Queue.take(wake);
      yield* Effect.sleep(Math.max(1, windowMs));
      yield* drain;
      if (size) Queue.offerUnsafe(wake, undefined);
    }),
  ).pipe(Effect.forkScoped);
  return buffer;
});

// Copy before BEGIN. A commit racing the read may have made some entries stale.
// Readers compare them against the last_sequence in their own SQLite snapshot.
export const capture =
  (sql: SqlClient.SqlClient, id?: ThreadId) =>
  <A, E, R>(read: Effect.Effect<A, E, R>) =>
    Effect.flatMap(view, (current) => {
      const buffer = forDatabase(sql);
      if (!buffer || current) return read;
      return read.pipe(
        Effect.provideService(view, buffer.snapshot(id)),
        Effect.provideService(publishedHead, buffer.head()),
      );
    });

export const flush = (sql: SqlClient.SqlClient, threadId?: ThreadId) =>
  Effect.suspend(() => forDatabase(sql)?.flush(threadId) ?? Effect.void);

/**
 * Saves the batch of one thread, or every batch, if a step in it started or changed status. Text
 * that streams into a step waits for the window: a save for each delta would undo the batching, and
 * would wake the plugin worker whose read caused it.
 */
export const flushSteps = (sql: SqlClient.SqlClient, threadId?: ThreadId) =>
  Effect.suspend(() => {
    const buffer = forDatabase(sql);
    return buffer?.hasStep(threadId) ? buffer.flush(threadId) : Effect.void;
  });

/** Waits until a step that started or changed status is not saved yet. */
export const awaitStep = (sql: SqlClient.SqlClient) =>
  Effect.suspend(() => {
    const buffer = forDatabase(sql);
    return buffer === undefined ? Effect.never : Latch.await(buffer.stepPending);
  });
