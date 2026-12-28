import { PluginOperationJson } from "@t3tools/contracts/plugins";
import {
  FeatureCheckoutFilesPage,
  FeatureCheckoutFilesQuery,
  FeatureCheckoutGitQuery,
  FeatureCheckoutGitReply,
} from "@t3tools/plugin-api/feature-project-workers";
import { FeatureResourceError } from "@t3tools/plugin-api/feature-resources";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as CheckoutGit from "./FeatureCheckoutGit.ts";

type Json = typeof PluginOperationJson.Type;

export type WorkerQuery = (
  resourceId: string,
  worktreePath: string | null,
  input: Json,
  repositoryRoot?: string,
) => Effect.Effect<Json, FeatureResourceError>;

/** Reads the host's file index of the checkout that a request was authorized for. */
export type ReadCheckoutFiles = (
  worktreePath: string | null,
  repositoryRoot: string | undefined,
  query: FeatureCheckoutFilesQuery,
  maxPageBytes: number,
) => Effect.Effect<FeatureCheckoutFilesPage>;

/** Reads one request may make. A page holds about 500 names, so this covers the largest snapshot. */
const MAX_HOST_READS = 1_024;
/** Room for the fields around the names on a page. */
const PAGE_OVERHEAD_BYTES = 1_024;

const encodeRequest = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Int,
      worktreePath: Schema.NullOr(Schema.String),
      repositoryRoot: Schema.optionalKey(Schema.String),
      checkoutGit: Schema.optionalKey(Schema.Literal(1)),
      input: PluginOperationJson,
    }),
  ),
);
const encodePage = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Int,
      read: Schema.Union([FeatureCheckoutFilesPage, FeatureCheckoutGitReply]),
    }),
  ),
);
const encodeCancel = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Int, cancel: Schema.Literal(true) })),
);
const decodeReply = Schema.decodeUnknownSync(
  Schema.Union([
    Schema.Struct({ id: Schema.Int, value: PluginOperationJson }),
    Schema.Struct({
      id: Schema.Int,
      read: Schema.Union([
        Schema.Struct({ checkoutFiles: FeatureCheckoutFilesQuery }),
        Schema.Struct({ checkoutGit: FeatureCheckoutGitQuery }),
      ]),
    }),
  ]),
  { onExcessProperty: "error" },
);

type Pending = {
  readonly id: number;
  readonly reply: Deferred.Deferred<Json>;
  /** Bound to this request's checkout. Absent when its worker does not read files. */
  readonly readFiles?: (query: FeatureCheckoutFilesQuery) => Effect.Effect<string>;
  readonly readGit?: (query: FeatureCheckoutGitQuery) => Effect.Effect<string>;
  reads: number;
  reading: boolean;
  readFiber?: Fiber.Fiber<void>;
};

type Session = {
  readonly resourceId: string;
  readonly lines: Queue.Queue<string>;
  readonly fiber: Fiber.Fiber<void, FeatureResourceError>;
  readonly state: { pending: Pending | undefined; closing: boolean; answered: boolean };
};

export const makeWorkerQueryChannel = ({
  owner,
  start,
  limitFor,
  readFilesFor,
  idleTimeout = "15 minutes",
  abandonedTimeout = "3 seconds",
  abandonedWait = "500 millis",
}: {
  readonly owner: Scope.Scope;
  readonly start: (
    resourceId: string,
    lines: Stream.Stream<string>,
  ) => Stream.Stream<Json, FeatureResourceError>;
  readonly limitFor: (resourceId: string) => number | undefined;
  readonly readFilesFor?: (resourceId: string) => ReadCheckoutFiles | undefined;
  readonly idleTimeout?: Duration.Input;
  /** How long a read whose caller left may run on before its process is ended. */
  readonly abandonedTimeout?: Duration.Input;
  /** How long the next query waits for that read before it replaces the process. */
  readonly abandonedWait?: Duration.Input;
}): WorkerQuery => {
  const serial = Semaphore.makeUnsafe(1);
  const encoder = new TextEncoder();
  let nextId = 0;
  let session: Session | undefined;

  const launch = Effect.fn("WorkerQueryChannel.launch")(function* (resourceId: string) {
    // A request can follow a page that its worker no longer waits for.
    const lines = yield* Queue.bounded<string>(2);
    const state: Session["state"] = { pending: undefined, closing: false, answered: false };
    const refuse = () => {
      state.closing = true;
      return new FeatureResourceError({ code: "invalid-output" });
    };
    const fiber = yield* Stream.suspend(() => start(resourceId, Stream.fromQueue(lines))).pipe(
      Stream.timeout(idleTimeout),
      Stream.runForEach(
        Effect.fnUntraced(function* (frame) {
          const received = yield* Effect.try({ try: () => decodeReply(frame), catch: refuse });
          const pending = state.pending;
          if (pending?.id !== received.id) return yield* refuse();
          if ("read" in received) {
            if (pending.reading || ++pending.reads > MAX_HOST_READS) {
              return yield* refuse();
            }
            const read =
              "checkoutFiles" in received.read
                ? pending.readFiles?.(received.read.checkoutFiles)
                : pending.readGit?.(received.read.checkoutGit);
            if (!read) return yield* refuse();
            pending.reading = true;
            pending.readFiber = yield* read.pipe(
              Effect.map((line) => {
                pending.reading = false;
                if (state.pending === pending) Queue.offerUnsafe(lines, line);
              }),
              // A worker exit must also stop a read that never got a reply.
              Effect.forkChild,
            );
            return;
          }
          state.pending = undefined;
          state.answered = true;
          Deferred.doneUnsafe(pending.reply, Effect.succeed(received.value));
          if (pending.readFiber) yield* Fiber.interrupt(pending.readFiber);
        }),
      ),
      Effect.forkIn(owner),
    );
    return { resourceId, lines, fiber, state };
  });

  const settled = (current: Session, pending: Pending) =>
    Effect.raceFirst(Deferred.await(pending.reply), Fiber.await(current.fiber));

  // The process holds indexes that are slow to rebuild, so an abandoned read may finish.
  // Its reply reaches only its own Deferred, which nobody reads.
  const abandon = (current: Session, pending: Pending) =>
    settled(current, pending).pipe(
      Effect.timeoutOrElse({
        duration: abandonedTimeout,
        orElse: () => {
          if (current.state.pending !== pending) return Effect.void;
          current.state.closing = true;
          return Fiber.interrupt(current.fiber);
        },
      }),
      Effect.forkIn(owner),
    );

  return Effect.fn("WorkerQueryChannel.query")(function* (
    resourceId,
    worktreePath,
    input,
    repositoryRoot,
  ) {
    const limit = limitFor(resourceId);
    if (limit === undefined || owner.state._tag === "Closed") {
      return yield* new FeatureResourceError({ code: "unavailable" });
    }
    const checkoutGit = yield* CheckoutGit.BoundRead;
    const id = ++nextId;
    const line = yield* Effect.try({
      try: () =>
        encodeRequest({
          id,
          worktreePath,
          ...(repositoryRoot === undefined ? {} : { repositoryRoot }),
          ...(checkoutGit && { checkoutGit: 1 }),
          input,
        }) + "\n",
      catch: () => new FeatureResourceError({ code: "invalid-input" }),
    });
    if (encoder.encode(line).byteLength > limit) {
      return yield* new FeatureResourceError({ code: "invalid-input" });
    }
    // Fork hook, keep when merging upstream. When a disk is too slow for a code plugin to read the
    // checkout's folders, T3's file index is all it can answer from without another scan. Remove it
    // only once upstream gives workers a file index or TraceDecay no longer declares `query-v2`.
    const readFiles = readFilesFor?.(resourceId);
    // A query-v2 worker must be able to receive even the smallest refusal.
    const unavailable = encodePage({ id, read: { state: "unavailable" } }) + "\n";
    if ((readFiles || checkoutGit) && encoder.encode(unavailable).byteLength > limit) {
      return yield* new FeatureResourceError({ code: "invalid-input" });
    }
    const encodeRead = (read: FeatureCheckoutFilesPage | FeatureCheckoutGitReply) => {
      const page = encodePage({ id, read }) + "\n";
      return encoder.encode(page).byteLength <= limit ? page : unavailable;
    };
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        // Queries are serialized, so a request still pending here was abandoned. Wait only for a
        // process that has answered: a new one has no index to lose and starts just as fast.
        const abandoned = session?.state.pending;
        if (session?.state.answered && session.resourceId === resourceId && abandoned) {
          yield* restore(settled(session, abandoned).pipe(Effect.timeoutOption(abandonedWait)));
        }
        if (session && (session.state.closing || session.fiber.pollUnsafe())) {
          yield* Fiber.await(session.fiber);
          session = undefined;
        }
        if (session && (session.resourceId !== resourceId || session.state.pending)) {
          yield* Fiber.interrupt(session.fiber);
          session = undefined;
        }
        const current = (session ??= yield* launch(resourceId));
        return yield* restore(
          Effect.suspend(() => {
            const reply = Deferred.makeUnsafe<Json>();
            const awaitExit = Fiber.await(current.fiber).pipe(
              Effect.flatMap((exit) =>
                Deferred.poll(reply).pipe(
                  Effect.flatMap((received) =>
                    Option.isSome(received)
                      ? received.value
                      : Effect.fail(
                          Option.getOrElse(
                            Exit.findErrorOption(exit),
                            () => new FeatureResourceError({ code: "process" }),
                          ),
                        ),
                  ),
                ),
              ),
            );
            if (current.state.closing || current.fiber.pollUnsafe()) return awaitExit;
            current.state.pending = {
              id,
              reply,
              reads: 0,
              reading: false,
              ...(checkoutGit && {
                readGit: (query: FeatureCheckoutGitQuery) =>
                  checkoutGit
                    .read(query, Math.max(0, limit - PAGE_OVERHEAD_BYTES))
                    .pipe(Effect.map(encodeRead)),
              }),
              ...(readFiles && {
                readFiles: (query: FeatureCheckoutFilesQuery) =>
                  limit <= PAGE_OVERHEAD_BYTES
                    ? Effect.succeed(unavailable)
                    : readFiles(
                        worktreePath,
                        repositoryRoot,
                        query,
                        limit - PAGE_OVERHEAD_BYTES,
                      ).pipe(Effect.map(encodeRead)),
              }),
            };
            if (!Queue.offerUnsafe(current.lines, line)) {
              return Fiber.interrupt(current.fiber).pipe(
                Effect.andThen(new FeatureResourceError({ code: "invalid-output" })),
              );
            }
            return Effect.raceFirst(Deferred.await(reply), awaitExit);
          }),
        ).pipe(
          Effect.onInterrupt(() => {
            const { pending } = current.state;
            if (!pending) return Effect.void;
            // A query-v2 worker can stop its own children before the abandonment deadline.
            // On Windows, killing the worker alone can leave Git running.
            if (pending.readFiles || pending.readGit) {
              Queue.offerUnsafe(
                current.lines,
                encodeCancel({ id: pending.id, cancel: true }) + "\n",
              );
            }
            return abandon(current, pending);
          }),
        );
      }),
    );
  }, serial.withPermits(1));
};
