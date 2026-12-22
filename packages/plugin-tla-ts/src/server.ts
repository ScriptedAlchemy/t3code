// oxlint-disable-next-line effecttsgo/node-builtin-import -- The Node remote has no host FileSystem service before the checker starts.
import * as NodeFSP from "node:fs/promises";

import type { PluginOperationJson } from "@t3tools/contracts";
import {
  FeatureContextInvocation,
  type FeatureContextDeliveryPage,
  type FeatureContextImplementation,
  type FeatureContextReadError,
} from "@t3tools/plugin-api/feature-context";
import { FeatureEvidence } from "@t3tools/plugin-api/feature-evidence";
import {
  FeatureProjectWorker,
  type FeatureProjectWorkerDeclaration,
} from "@t3tools/plugin-api/feature-project-workers";
import {
  FeatureInvocation,
  implementFeatureOperation,
  type ServerFeaturePlugin,
} from "@t3tools/plugin-api/feature-server";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import {
  MODEL_DIRECTORY,
  TlaReport,
  TlaSnapshot,
  itemsCurrent,
  pendingSource,
  reportItems,
  type WorkerInput,
} from "./model.ts";
import {
  WORKER_ID,
  WORKER_RESOURCE_ID,
  contextDeclaration,
  identity,
  resultsOperation,
} from "./operation.ts";

declare const __TLA_TS_PROJECT_WORKER__: FeatureProjectWorkerDeclaration;

type Query<E> = (
  input: typeof WorkerInput.Type,
) => Effect.Effect<typeof PluginOperationJson.Type, E>;

type Deliveries = Pick<FeatureContextDeliveryPage, "items" | "coverage">;

const CONTEXT_TIMEOUT = "2500 millis";
const READ_TIMEOUT = "8 seconds";
/** Leaves time within `READ_TIMEOUT` to report the models that are still being checked. */
const READ_WAIT_MS = 5_000;

/** Replaces a worker that stopped answering. A cold start on a busy machine can take 12 seconds. */
const REPLY_LIMIT = "60 seconds";
/** A changed project closes its worker shortly before the host starts the next one. */
const REPLACEMENT_WAIT = "500 millis";

interface ProjectLifetime {
  readonly scope: Scope.Scope;
  /** The host also sends one request at a time, but time spent in its queue would count as silence. */
  readonly sending: Semaphore.Semaphore;
  starting?: Fiber.Fiber<unknown, unknown> | undefined;
}
const lifetimes = new Map<string, Deferred.Deferred<ProjectLifetime>>();
/** A turn can arrive before the host has started its project's worker. */
const lifetimeOf = (projectId: string) => {
  const known = lifetimes.get(projectId);
  if (known) return known;
  const created = Deferred.makeUnsafe<ProjectLifetime>();
  lifetimes.set(projectId, created);
  return created;
};

const run = Effect.gen(function* () {
  const { projectId } = (yield* FeatureProjectWorker).project;
  const scope = yield* Effect.scope;
  yield* Effect.acquireRelease(
    Deferred.succeed(lifetimeOf(projectId), { scope, sending: Semaphore.makeUnsafe(1) }),
    () => Effect.sync(() => lifetimes.delete(projectId)),
  );
  return yield* Effect.never;
});

/**
 * The host kills a worker whose request is interrupted, so a caller that ran out of time would make
 * the next one start cold. Requests therefore run in the project worker's own lifetime, and callers
 * only stop waiting. The host still discards a reply whose caller has gone.
 */
export const persistent = <E>(projectId: string, query: Query<E>): Query<E | "unavailable"> =>
  Effect.fn("TlaTs.query")(function* (input) {
    const unavailable = Effect.fail("unavailable" as const);
    // The host holds a request while its first workers start, and refuses it if none is coming.
    const refused = Effect.exit(query({ action: "start" })).pipe(
      Effect.andThen(Effect.sleep(REPLACEMENT_WAIT)),
      Effect.andThen(unavailable),
    );
    const lifetime = yield* Effect.raceFirst(Deferred.await(lifetimeOf(projectId)), refused);
    const send = (request: typeof WorkerInput.Type) =>
      query(request).pipe(
        Effect.timeoutOrElse({
          duration: REPLY_LIMIT,
          orElse: () => unavailable,
        }),
        lifetime.sending.withPermits(1),
        Effect.forkIn(lifetime.scope, { startImmediately: true }),
      );
    let { starting } = lifetime;
    if (!starting) {
      starting = yield* send({ action: "start" });
      lifetime.starting = starting;
      starting.addObserver(() => {
        lifetime.starting = undefined;
      });
    }
    // The host rejects this reply once the caller that sent it is gone, but the worker is up.
    yield* Fiber.await(starting);
    const exit = yield* Fiber.await(yield* send(input));
    // Closing the project worker interrupts its requests. Joining one would interrupt the turn.
    return yield* Exit.hasInterrupts(exit) ? unavailable : exit;
  });

const runCheck = <E>(query: Query<E>) =>
  query({ action: "check" }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(TlaReport)));

const contextQuery = Effect.gen(function* () {
  const { queryProjectWorker, scope } = yield* FeatureContextInvocation;
  return (
    queryProjectWorker &&
    persistent(scope.projectId, (input) => queryProjectWorker(WORKER_ID, WORKER_RESOURCE_ID, input))
  );
}) satisfies Effect.Effect<
  Query<FeatureContextReadError | "unavailable"> | undefined,
  never,
  FeatureContextInvocation
>;

/** The items the agent has not been told, given the latest delivery that named a source. */
export const unreported = Effect.fn("TlaTs.unreported")(function* <E>(
  items: ReturnType<typeof reportItems>,
  latest: (sourceId: string) => Effect.Effect<Deliveries, E>,
) {
  const fresh = [];
  for (const item of items) {
    const { items: deliveries, coverage } = yield* latest(item.sourceId);
    const last = deliveries[0];
    // A model restored to an already reported version still needs its verdict after a later notice.
    const notice = (yield* latest(pendingSource(item.sourceId))).items[0];
    const known =
      coverage === "complete" &&
      last?.kind === "delivery" &&
      (notice === undefined || notice.sequence <= last.sequence) &&
      !last.contentErased &&
      last.receipt.status === "accepted" &&
      last.receipt.sources.some(
        (source) =>
          source.sourceId === item.sourceId && source.sourceRevision === item.sourceRevision,
      );
    if (!known) fresh.push(item);
  }
  const pendingViolation = fresh.some((item) => item.status === "violation");
  return fresh.flatMap(({ status, ...item }) =>
    pendingViolation && status === "checked" ? [] : [item],
  );
});

const collect: FeatureContextImplementation["collect"] = Effect.fn("TlaTs.collect")(function* () {
  const query = yield* contextQuery;
  if (!query) return [];
  const { readWorkspace } = yield* FeatureEvidence;
  const workspace = yield* readWorkspace;
  const directory = `${workspace.worktreePath ?? workspace.workspaceRoot}/${MODEL_DIRECTORY}`;
  const info = yield* Effect.tryPromise({
    try: () => NodeFSP.lstat(directory),
    catch: () => "unavailable" as const,
  }).pipe(Effect.option);
  if (Option.isNone(info) || !info.value.isDirectory()) return [];
  const report = yield* runCheck(query).pipe(Effect.timeoutOption(CONTEXT_TIMEOUT));
  if (Option.isNone(report)) return [];
  const items = reportItems(report.value);
  if (items.length === 0) return [];
  const invocation = yield* FeatureContextInvocation;
  const { id, continuityEpoch } = yield* invocation.readNativeSession;
  return yield* unreported(items, (sourceId) =>
    invocation.queryDeliveries({
      source: { sourceId },
      nativeSession: { id, continuityEpoch },
      limit: 1,
    }),
  );
});

const revalidate: FeatureContextImplementation["revalidate"] = Effect.fn("TlaTs.revalidate")(
  function* (_request, items) {
    if (items.length === 0) return true;
    const query = yield* contextQuery;
    if (!query) return false;
    const snapshot = yield* query({ action: "revalidate" }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(TlaSnapshot)),
      Effect.timeoutOption(CONTEXT_TIMEOUT),
    );
    return Option.isSome(snapshot) && itemsCurrent(snapshot.value, items);
  },
);

const readResults = Effect.fn("TlaTs.readResults")(function* () {
  const { queryProjectWorker, scope } = yield* FeatureInvocation;
  if (!queryProjectWorker) return yield* Effect.fail("unavailable" as const);
  const deadline = (yield* Clock.currentTimeMillis) + READ_WAIT_MS;
  const query = persistent(scope.projectId, (input) =>
    queryProjectWorker(WORKER_ID, WORKER_RESOURCE_ID, input),
  );
  const report = yield* runCheck(query).pipe(
    Effect.repeat({
      while: ({ models }) =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => now < deadline && models.some(({ status }) => status === "pending")),
        ),
    }),
    Effect.timeoutOption(READ_TIMEOUT),
    Effect.mapError(() => "unavailable" as const),
  );
  if (Option.isNone(report)) return yield* Effect.fail("unavailable" as const);
  return report.value;
});

export const featurePlugin = {
  ...identity,
  target: "node",
  projectWorkers: [{ declaration: __TLA_TS_PROJECT_WORKER__, run }],
  contexts: [{ declaration: contextDeclaration, collect, revalidate }],
  activate: Effect.succeed([implementFeatureOperation(resultsOperation, readResults)]),
} satisfies ServerFeaturePlugin;
