import { PluginOperationJson } from "@t3tools/contracts/plugins";
import {
  FEATURE_CHECKOUT_BYTES_MIN_FRAME,
  FeatureCheckoutBytesFrame,
  FeatureCheckoutBytesQuery,
  FeatureCheckoutExclusionsPage,
  FeatureCheckoutExclusionsQuery,
  FeatureCheckoutFilesPage,
  FeatureCheckoutFilesQuery,
  FeatureCheckoutGitQuery,
  FeatureCheckoutGitReply,
  FeatureCheckoutSearchFrame,
  FeatureCheckoutSearchQuery,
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

import type { CheckoutByteRead } from "../workspace/WorkspaceFileSystem.ts";
import * as CheckoutGit from "./FeatureCheckoutGit.ts";
import { type CheckoutSearchResult, searchFrames } from "./FeatureCheckoutSearch.ts";
import { finishProvedRead, type ReadProof, startProvedRead } from "./workerReadProof.ts";

type Json = typeof PluginOperationJson.Type;

export type WorkerQuery = (
  resourceId: string,
  worktreePath: string | null,
  input: Json,
  repositoryRoot?: string,
  readBytes?: ReadCheckoutBytes,
  readExclusions?: (
    query: FeatureCheckoutExclusionsQuery,
  ) => Effect.Effect<FeatureCheckoutExclusionsPage>,
  verifyPages?: ReadCheckoutBytes["verify"],
) => Effect.Effect<Json, FeatureResourceError>;

/** Reads the host's file index of the checkout that a request was authorized for. */
export type ReadCheckoutFiles = (
  worktreePath: string | null,
  repositoryRoot: string | undefined,
  query: FeatureCheckoutFilesQuery,
  maxPageBytes: number,
) => Effect.Effect<FeatureCheckoutFilesPage>;

/** The caller supplies the read already bound to its checkout and admission checks. */
interface ReadCheckoutBytes {
  readonly read: (
    query: FeatureCheckoutBytesQuery,
  ) => Effect.Effect<ReadonlyArray<CheckoutByteRead>>;
  readonly verify: Effect.Effect<void, { readonly _tag: string }>;
  /** Returns only paths the invocation may read. */
  readonly search?: (
    query: FeatureCheckoutSearchQuery,
  ) => Effect.Effect<CheckoutSearchResult, { readonly _tag: string }>;
}

/** Reads one request may make. A page holds about 500 names, so this covers the largest snapshot. */
const MAX_HOST_READS = 1_024;
const MAX_HOST_READ_BYTES = 64 * 1024 * 1024;
/** Each search reads every object in the index. */
const MAX_HOST_SEARCHES = 8;
/** Room for the fields around the names on a page. */
const PAGE_OVERHEAD_BYTES = 1_024;

const encodeRequest = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Int,
      worktreePath: Schema.NullOr(Schema.String),
      repositoryRoot: Schema.optionalKey(Schema.String),
      checkoutGit: Schema.optionalKey(Schema.Literal(1)),
      checkoutSearch: Schema.optionalKey(Schema.Literal(1)),
      input: PluginOperationJson,
    }),
  ),
);
const HostPage = Schema.Union([
  FeatureCheckoutFilesPage,
  FeatureCheckoutExclusionsPage,
  FeatureCheckoutGitReply,
]);
type HostPage = typeof HostPage.Type;
const encodePage = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Int,
      read: HostPage,
    }),
  ),
);
const encodeBytes = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Int,
      read: Schema.Struct({ checkoutBytes: FeatureCheckoutBytesFrame }),
    }),
  ),
);
const encodeSearch = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Int,
      read: Schema.Struct({ checkoutSearch: FeatureCheckoutSearchFrame }),
    }),
  ),
);
const encodeCancel = Schema.encodeSync(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Int, cancel: Schema.Literal(true) })),
);
const HostRead = Schema.Union([
  Schema.Struct({ checkoutFiles: FeatureCheckoutFilesQuery }),
  Schema.Struct({ checkoutExclusions: FeatureCheckoutExclusionsQuery }),
  Schema.Struct({ checkoutGit: FeatureCheckoutGitQuery }),
]);
const decodeReply = Schema.decodeUnknownSync(
  Schema.Union([
    Schema.Struct({ id: Schema.Int, value: PluginOperationJson }),
    Schema.Struct({
      id: Schema.Int,
      read: HostRead,
    }),
    Schema.Struct({
      id: Schema.Int,
      read: Schema.Struct({ checkoutBytes: FeatureCheckoutBytesQuery }),
    }),
    Schema.Struct({
      id: Schema.Int,
      read: Schema.Struct({ checkoutSearch: FeatureCheckoutSearchQuery }),
    }),
  ]),
  { onExcessProperty: "error" },
);

type Pending = {
  readonly id: number;
  readonly reply: Deferred.Deferred<Json>;
  /** Bound to this request's checkout. Absent when its worker does not read files. */
  readonly read?: (request: typeof HostRead.Type) => Effect.Effect<string> | undefined;
  readonly readBytes?: (query: FeatureCheckoutBytesQuery) => Stream.Stream<string>;
  readonly search?: ((query: FeatureCheckoutSearchQuery) => Stream.Stream<string>) | undefined;
  cancelled: boolean;
  reads: number;
  reading: "page" | "stream" | undefined;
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
            if (pending.cancelled) return;
            if (pending.reading || ++pending.reads > MAX_HOST_READS) return yield* refuse();
            const read = received.read;
            const streams = "checkoutBytes" in read || "checkoutSearch" in read;
            const page = streams ? undefined : pending.read?.(read);
            const response =
              "checkoutBytes" in read
                ? pending.readBytes?.(read.checkoutBytes)
                : "checkoutSearch" in read
                  ? pending.search?.(read.checkoutSearch)
                  : page && Stream.fromEffect(page);
            if (!response) return yield* refuse();
            pending.reading = streams ? "stream" : "page";
            pending.readFiber = yield* Stream.runForEach(response, (line) =>
              pending.cancelled || state.pending !== pending
                ? Effect.interrupt
                : Queue.offer(lines, line),
            ).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  pending.reading = undefined;
                }),
              ),
              // A worker exit must also stop a read that never got a reply.
              Effect.forkChild,
            );
            return;
          }
          if (pending.reading === "stream" && !pending.cancelled) return yield* refuse();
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
    readBytes,
    readExclusions,
    verifyPages,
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
          ...(readBytes?.search && { checkoutSearch: 1 }),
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
    if (readBytes && limit < FEATURE_CHECKOUT_BYTES_MIN_FRAME) {
      return yield* new FeatureResourceError({ code: "invalid-input" });
    }
    // A query-v2 worker must be able to receive even the smallest refusal.
    const unavailable = encodePage({ id, read: { state: "unavailable" } }) + "\n";
    if ((readFiles || checkoutGit) && encoder.encode(unavailable).byteLength > limit) {
      return yield* new FeatureResourceError({ code: "invalid-input" });
    }
    const encodeRead = (read: HostPage) => {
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
            let remainingBytes = MAX_HOST_READ_BYTES;
            const bytesLine = (checkoutBytes: FeatureCheckoutBytesFrame) =>
              encodeBytes({ id, read: { checkoutBytes } }) + "\n";
            let searches = 0;
            const searchLine = (checkoutSearch: FeatureCheckoutSearchFrame) =>
              encodeSearch({ id, read: { checkoutSearch } }) + "\n";
            const searchLines = (result: CheckoutSearchResult) => {
              const lines = searchFrames(result, limit - PAGE_OVERHEAD_BYTES).map(searchLine);
              const sizes = lines.map((line) => encoder.encode(line).byteLength);
              const total = sizes.reduce((sum, size) => sum + size, 0);
              if (total > remainingBytes || sizes.some((size) => size > limit)) {
                return [searchLine({ state: "unavailable" })];
              }
              remainingBytes -= total;
              return [...lines, searchLine({ state: "ready" })];
            };
            const search = readBytes?.search;
            const verify = readBytes?.verify ?? verifyPages ?? Effect.void;
            // Everything the worker receives was read between two proofs.
            const proof: ReadProof = { proven: false };
            const proved = Effect.fnUntraced(function* <A, E>(read: Effect.Effect<A, E>) {
              let result!: A;
              for (const step of startProvedRead(proof)) {
                if (step === "read") result = yield* read;
                else yield* verify;
              }
              finishProvedRead(proof);
              return result;
            });
            current.state.pending = {
              id,
              reply,
              reads: 0,
              reading: undefined,
              cancelled: false,
              ...(readBytes && {
                readBytes: (query: FeatureCheckoutBytesQuery) =>
                  Stream.unwrap(
                    proved(
                      Effect.suspend(() =>
                        readBytes.read({
                          ...query,
                          maxBytes: Math.min(query.maxBytes, remainingBytes),
                        }),
                      ),
                    ).pipe(
                      Effect.orElseSucceed(() => null),
                      Effect.map((batch) => {
                        if (batch === null) return Stream.make(bytesLine({ state: "denied" }));
                        const buffers: Array<Buffer> = [];
                        const results = batch.map((result) => {
                          if (result.state !== "read") return result;
                          const { bytes, ...metadata } = result;
                          buffers.push(bytes);
                          return metadata;
                        });
                        const bytes = Buffer.concat(buffers);
                        remainingBytes -= bytes.length;
                        // Base64 sends three raw bytes per four wire bytes. Reserve space for framing.
                        const chunkSize = 3 * Math.floor((limit - PAGE_OVERHEAD_BYTES) / 4);
                        const chunks = function* () {
                          for (let offset = 0; offset < bytes.length; offset += chunkSize) {
                            yield bytesLine({
                              data: bytes.subarray(offset, offset + chunkSize).toString("base64"),
                            });
                          }
                          yield bytesLine({ state: "ready", results });
                        };
                        return Stream.fromIterable(chunks(), { chunkSize: 1 });
                      }),
                    ),
                  ),
              }),
              ...(readBytes &&
                search && {
                  search: (query: FeatureCheckoutSearchQuery) =>
                    Stream.unwrap(
                      proved(
                        Effect.suspend(() =>
                          ++searches > MAX_HOST_SEARCHES
                            ? Effect.undefined
                            : search(query).pipe(Effect.orElseSucceed(() => undefined)),
                        ),
                      ).pipe(
                        Effect.map((result) =>
                          result ? searchLines(result) : [searchLine({ state: "unavailable" })],
                        ),
                        Effect.orElseSucceed(() => [searchLine({ state: "denied" })]),
                        Effect.map((lines) => Stream.fromIterable(lines, { chunkSize: 1 })),
                      ),
                    ),
                }),
              ...((readFiles || checkoutGit) && {
                read: (request: typeof HostRead.Type) => {
                  const pageLimit = Math.max(0, limit - PAGE_OVERHEAD_BYTES);
                  const response: Effect.Effect<HostPage> | undefined =
                    "checkoutGit" in request
                      ? checkoutGit?.read(request.checkoutGit, pageLimit)
                      : "checkoutExclusions" in request
                        ? readExclusions?.(request.checkoutExclusions)
                        : readFiles &&
                          (pageLimit === 0
                            ? Effect.succeed({ state: "unavailable" as const })
                            : readFiles(
                                worktreePath,
                                repositoryRoot,
                                request.checkoutFiles,
                                pageLimit,
                              ));
                  if (!response) return undefined;
                  if ("checkoutGit" in request) return response.pipe(Effect.map(encodeRead));
                  return proved(response).pipe(
                    Effect.map(encodeRead),
                    Effect.orElseSucceed(() => unavailable),
                  );
                },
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
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              const { pending } = current.state;
              if (!pending) return;
              pending.cancelled = true;
              if (pending.readFiber) yield* Fiber.interrupt(pending.readFiber);
              // A query-v2 worker can stop its own children before the abandonment deadline.
              // On Windows, killing the worker alone can leave Git running.
              if (pending.read || pending.readBytes) {
                const cancel = encodeCancel({ id: pending.id, cancel: true }) + "\n";
                if (!Queue.offerUnsafe(current.lines, cancel)) {
                  // Both slots can still hold chunks from the interrupted read.
                  yield* Queue.clear(current.lines);
                  Queue.offerUnsafe(current.lines, cancel);
                }
              }
              yield* abandon(current, pending);
            }),
          ),
        );
      }),
    );
  }, serial.withPermits(1));
};
