import { PluginOperationJson } from "@t3tools/contracts/plugins";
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

type Json = typeof PluginOperationJson.Type;

export type WorkerQuery = (
  resourceId: string,
  worktreePath: string | null,
  input: Json,
  repositoryRoot?: string,
) => Effect.Effect<Json, FeatureResourceError>;

const encodeRequest = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Int,
      worktreePath: Schema.NullOr(Schema.String),
      repositoryRoot: Schema.optionalKey(Schema.String),
      input: PluginOperationJson,
    }),
  ),
);
const decodeReply = Schema.decodeUnknownSync(
  Schema.Struct({ id: Schema.Int, value: PluginOperationJson }),
  { onExcessProperty: "error" },
);

type Pending = {
  readonly id: number;
  readonly reply: Deferred.Deferred<Json>;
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
    const lines = yield* Queue.bounded<string>(1);
    const state: Session["state"] = { pending: undefined, closing: false, answered: false };
    const fiber = yield* Stream.suspend(() => start(resourceId, Stream.fromQueue(lines))).pipe(
      Stream.timeout(idleTimeout),
      Stream.runForEach((frame) =>
        Effect.try({
          try: () => {
            const { id, value } = decodeReply(frame);
            const pending = state.pending;
            if (pending?.id !== id) throw new FeatureResourceError({ code: "invalid-output" });
            state.pending = undefined;
            state.answered = true;
            Deferred.doneUnsafe(pending.reply, Effect.succeed(value));
          },
          catch: () => {
            state.closing = true;
            return new FeatureResourceError({ code: "invalid-output" });
          },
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
    const id = ++nextId;
    const line = yield* Effect.try({
      try: () =>
        encodeRequest({
          id,
          worktreePath,
          ...(repositoryRoot === undefined ? {} : { repositoryRoot }),
          input,
        }) + "\n",
      catch: () => new FeatureResourceError({ code: "invalid-input" }),
    });
    if (encoder.encode(line).byteLength > limit) {
      return yield* new FeatureResourceError({ code: "invalid-input" });
    }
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
            current.state.pending = { id, reply };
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
            return pending ? abandon(current, pending) : Effect.void;
          }),
        );
      }),
    );
  }, serial.withPermits(1));
};
