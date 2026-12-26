import { SERVER_EXIT_CODE_RESTART_REQUESTED } from "@t3tools/contracts/desktopBootstrap";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

/** Completing it ends the server with the exit code that asks the desktop app to relaunch. */
export const RequestedRestart = Context.Reference<Deferred.Deferred<void> | null>(
  "t3/cloud/requestedRestart",
  { defaultValue: () => null },
);

/** Stops this server so its desktop app or background service starts it again; null when run by hand. */
export const SupervisedRestart = Context.Reference<Effect.Effect<void> | null>(
  "t3/persistence/DatabaseStorage/ServerRestart",
  { defaultValue: () => null },
);

class RestartRequested extends Schema.TaggedError<RestartRequested>()("RestartRequested", {}) {
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_RESTART_REQUESTED;
  override readonly [Runtime.errorReported] = false;
  override get message() {
    return "A restart was requested.";
  }
}

/** Untraced, as the span would last as long as the server. */
export const endOnRequestedRestart = Effect.fnUntraced(function* <E, R>(
  server: Effect.Effect<never, E, R>,
) {
  const requested = yield* Deferred.make<void>();
  return yield* Effect.raceFirst(
    server.pipe(Effect.provideService(RequestedRestart, requested)),
    Deferred.await(requested).pipe(Effect.andThen(Effect.fail(new RestartRequested()))),
  );
});
