import { type ProjectId, type RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import type { ProgressRejected } from "./ProgressBuffer.ts";
import type { ProjectionStoreV2Error } from "./ProjectionStore.ts";
import {
  isStepChange,
  nextSharedSave,
  readSavesFirst,
  type UnsavedStep,
  unsavedAfter,
  withUnsavedStep,
} from "./stepEvidence.ts";

type SaveError = ProgressRejected | ProjectionStoreV2Error | SqlError.SqlError;
interface Entry {
  readonly stored: OrchestrationV2StoredEvent;
}
interface Saver {
  unsaved: ReadonlyArray<UnsavedStep>;
  /** How many workers wait in each project. */
  readonly followers: Map<ProjectId, number>;
  /** When a reader last used a snapshot of each thread. */
  readonly readAt: Map<string, number>;
  readonly wake: Queue.Queue<void>;
  saveDue?: (read: {
    readonly threadId?: ThreadId;
    readonly projectId: ProjectId;
    readonly boundToSnapshot: boolean;
  }) => Effect.Effect<void, SaveError>;
}

// A plugin takes this long at most between two pages of one thread.
const READER_RESTS_MS = 1_000;

// As in ProgressBuffer, readers are built before the writer, and two databases can be open at once.
const savers = new WeakMap<SqlClient.SqlClient, Saver>();
const saverOf = (sql: SqlClient.SqlClient) => {
  let saver = savers.get(sql);
  if (saver === undefined) {
    saver = {
      unsaved: [],
      followers: new Map(),
      readAt: new Map(),
      wake: Effect.runSync(Queue.sliding<void>(1)),
    };
    savers.set(sql, saver);
  }
  return saver;
};

/**
 * Shows plugins a step soon after T3 reports it, without undoing the batches T3 saves progress in.
 * Only a step that starts or changes status is worth a save. Text that streams waits for the window.
 */
export const make = Effect.fn("StepSaver.make")(function* (
  save: (ids: ReadonlyArray<ThreadId>) => Effect.Effect<void, SaveError>,
  writing: Context.Reference<boolean>,
) {
  const sql = yield* SqlClient.SqlClient;
  const clock = yield* Clock.Clock;
  const gap = yield* Config.Int("T3CODE_STEP_SAVE_GAP_MS").pipe(
    Config.withDefault(5_000),
    Effect.orDie,
  );
  const saver = saverOf(sql);
  const now = () => clock.currentTimeMillisUnsafe();
  const wake = Effect.sync(() => void Queue.offerUnsafe(saver.wake, undefined));
  const reported = new Map<RunId, Map<string, string>>();
  const savedAt = new Map<string, number>();
  const oneAtATime = yield* Semaphore.make(1);
  const readUntil = (threadId: string) =>
    (saver.readAt.get(threadId) ?? -Infinity) + READER_RESTS_MS;
  let lastSave = -Infinity;

  const projectsOf = (steps: ReadonlyArray<UnsavedStep>) =>
    sql<{ readonly threadId: ThreadId; readonly projectId: ProjectId }>`
      SELECT thread_id AS "threadId", project_id AS "projectId"
      FROM orchestration_v2_projection_threads
      WHERE thread_id IN ${sql.in([...new Set(steps.map((step) => step.threadId))])}
    `.pipe(NodeSqliteClient.readOnly);

  const round = Effect.gen(function* () {
    yield* Queue.take(saver.wake);
    if (saver.followers.size === 0 || saver.unsaved.length === 0) return;
    const unsaved = yield* projectsOf(saver.unsaved);
    const next = nextSharedSave({
      unsaved: unsaved.map((thread) => ({ ...thread, readUntil: readUntil(thread.threadId) })),
      followed: [...saver.followers.keys()],
      lastSave,
      gap,
    });
    if (next === undefined) return;
    const wait = next.at - now();
    if (wait > 0) {
      yield* Effect.sleep(wait);
      return yield* wake;
    }
    lastSave = now();
    yield* oneAtATime.withPermits(1)(save(next.threadIds.map((id) => ThreadId.make(id))));
    yield* wake;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not save a step for a waiting plugin", { cause }).pipe(
        Effect.andThen(Effect.sleep(Math.max(1, gap))),
        Effect.andThen(wake),
      ),
    ),
  );
  yield* Effect.forever(round).pipe(Effect.forkScoped);

  const due = (ids: ReadonlySet<string>, boundToSnapshot: boolean) => {
    const at = now();
    return saver.unsaved.filter(
      (step) =>
        ids.has(step.threadId) &&
        readSavesFirst({
          boundToSnapshot,
          readUntil: readUntil(step.threadId),
          unsavedSince: step.since,
          savedAt: savedAt.get(step.threadId) ?? -Infinity,
          now: at,
          gap,
        }),
    );
  };
  saver.saveDue = Effect.fnUntraced(function* ({ threadId, projectId, boundToSnapshot }) {
    if (boundToSnapshot || saver.unsaved.length === 0) return;
    // A reader inside a write would wait for a save that waits for that write.
    if ((yield* writing) || Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
      return;
    const ids = new Set<string>(
      threadId === undefined
        ? (yield* projectsOf(saver.unsaved)).flatMap((thread) =>
            thread.projectId === projectId ? [thread.threadId] : [],
          )
        : [threadId],
    );
    if (due(ids, boundToSnapshot).length === 0) return;
    yield* oneAtATime.withPermits(1)(
      Effect.suspend(() => {
        const threads = new Set(
          due(ids, boundToSnapshot).map((step) => ThreadId.make(step.threadId)),
        );
        return threads.size === 0 ? Effect.void : save([...threads]);
      }),
    );
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => savers.delete(sql)));

  return {
    /** Call for each buffered record. */
    report: ({ event, sequence }: OrchestrationV2StoredEvent, runId: RunId) => {
      if (event.type !== "turn-item.updated") return;
      const { id, status } = event.payload;
      const steps = reported.get(runId) ?? new Map<string, string>();
      if (isStepChange(steps.get(id), status)) {
        const step = { threadId: event.threadId, itemId: id, sequence, since: now() };
        saver.unsaved = withUnsavedStep(saver.unsaved, step);
        Queue.offerUnsafe(saver.wake, undefined);
      }
      reported.set(runId, steps.set(id, status));
    },
    /** Call once a save committed, with what it took from the batch and what of that it wrote. */
    settle: (taken: ReadonlyArray<Entry>, written: ReadonlyArray<Entry>) => {
      const at = now();
      for (const [id, time] of savedAt) if (at - time >= gap) savedAt.delete(id);
      for (const [id, time] of saver.readAt)
        if (at - time >= READER_RESTS_MS) saver.readAt.delete(id);
      for (const { stored } of written) savedAt.set(stored.event.threadId, at);
      if (saver.unsaved.length === 0) return;
      const records = (entries: ReadonlyArray<Entry>) =>
        entries.flatMap(({ stored: { event, sequence } }) =>
          event.type === "turn-item.updated" ? [{ id: event.payload.id, sequence }] : [],
        );
      saver.unsaved = unsavedAfter(saver.unsaved, {
        taken: records(taken),
        written: records(written),
      });
    },
    /** Call when a run stops reporting. */
    forget: (runId: RunId) => void reported.delete(runId),
  };
});

/** While its scope is open, steps of this project are saved for a waiting worker. */
export const follow = (sql: SqlClient.SqlClient, projectId: ProjectId) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const { followers, wake } = saverOf(sql);
      followers.set(projectId, (followers.get(projectId) ?? 0) + 1);
      Queue.offerUnsafe(wake, undefined);
      return followers;
    }),
    (followers) =>
      Effect.sync(() => {
        const left = (followers.get(projectId) ?? 1) - 1;
        if (left === 0) followers.delete(projectId);
        else followers.set(projectId, left);
      }),
  );

/** Call when a plugin reads from a snapshot of this thread, so that no save of a step ends it. */
export const reading = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  Effect.map(Clock.currentTimeMillis, (now) => void saverOf(sql).readAt.set(threadId, now));

/** Before a read: saves the steps it must show, of one thread or of every thread in the project. */
export const beforeRead = (
  sql: SqlClient.SqlClient,
  read: Parameters<NonNullable<Saver["saveDue"]>>[0],
) => Effect.suspend(() => saverOf(sql).saveDue?.(read) ?? Effect.void);
