import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

/**
 * Effect fails a socket that has not opened after 10 seconds. A cold hosted macOS runner, busy with
 * a booted simulator, has taken longer than that to answer the server's first upgrade.
 */
export const ENVIRONMENT_RPC_OPEN_TIMEOUT = "60 seconds";

const socketUrl = (origin: string) =>
  `${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}`;

/** Node can authenticate every upgrade with the same bearer session as the harness HTTP client. */
export const makeEnvironmentRpcSocket = (origin: string, token: string) =>
  Socket.makeWebSocket(
    // A captured five-minute ticket expires during slow native startup and cannot reconnect.
    socketUrl(origin),
    { headers: { authorization: `Bearer ${token}` }, openTimeout: ENVIRONMENT_RPC_OPEN_TIMEOUT },
  );

/**
 * Effect's default drops the socket, and fails every in-flight call, after five silent seconds.
 * A busy hosted runner's server can stall that long while it launches a thread, so allow the same
 * 15 seconds as the app's own client (`PING_TIMEOUT` in client-runtime's rpc/protocol.ts).
 */
export const ENVIRONMENT_RPC_PROTOCOL_OPTIONS = { pingTimeout: "15 seconds" } as const;

export class EnvironmentRpcOpenError extends Schema.TaggedError<EnvironmentRpcOpenError>()(
  "EnvironmentRpcOpenError",
  { message: Schema.String, cause: Schema.Defect() },
) {}

const OPEN_FRAME = JSON.stringify({ _tag: "Pong" });

const openFailure = (error: Socket.SocketError, token: string) => {
  const { reason } = error;
  // An unknown open failure carries the WebSocket error event, such as "Unexpected server response: 401".
  const event = (reason._tag === "SocketOpenError" ? reason.cause : undefined) as
    | { readonly error?: unknown; readonly message?: unknown }
    | undefined;
  const detail =
    event?.error instanceof Error
      ? event.error.message
      : typeof event?.message === "string"
        ? event.message
        : "";
  const text =
    detail === "" || detail === reason.message ? reason.message : `${reason.message}: ${detail}`;
  return token === "" ? text : text.replaceAll(token, "[redacted]");
};

/**
 * Builds the RPC protocol in the caller's scope and returns once its first socket is open, so no
 * call is issued, and no mutation can be lost or repeated, across a failed first open.
 */
export const connectEnvironmentRpc = Effect.fn("environmentRpc.connect")(function* (
  origin: string,
  token: string,
) {
  const socket = yield* makeEnvironmentRpcSocket(origin, token);
  const opened = yield* Deferred.make<void, Socket.SocketError>();
  const observed = Socket.make({
    reader: socket.reader.pipe(
      Effect.tap(() => Deferred.succeed(opened, undefined)),
      Effect.tapError((error) => Deferred.fail(opened, error)),
      // Effect 4.2 starts the ping clock at the dial and restarts it only on a decoded frame, so an
      // open slower than the ping interval left the server seconds, not the full timeout. A
      // synthetic Pong (which RpcClient discards) restarts it at each open, before any real frame.
      Effect.map(({ pull, upgrade }) => {
        let fresh = true;
        return {
          upgrade,
          pull: Effect.suspend(() =>
            fresh ? ((fresh = false), Effect.succeed([OPEN_FRAME] as const)) : pull,
          ),
        };
      }),
    ),
    writer: socket.writer,
  });
  // Lives in the caller's scope, but closes at once if the first open fails, ending its redials.
  const scope = yield* Scope.fork(yield* Effect.scope);
  const protocol = yield* Layer.buildWithScope(
    RpcClient.layerProtocolSocket(ENVIRONMENT_RPC_PROTOCOL_OPTIONS).pipe(
      Layer.provide(Layer.succeed(Socket.Socket, observed)),
      Layer.provide(RpcSerialization.layerJson),
    ),
    scope,
  );
  // The socket's own open limit bounds this wait.
  yield* Deferred.await(opened).pipe(
    Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
    Effect.mapError(
      (cause) =>
        new EnvironmentRpcOpenError({
          message: `The server's RPC WebSocket ${socketUrl(origin)} did not open (${openFailure(cause, token)}; limit ${ENVIRONMENT_RPC_OPEN_TIMEOUT}).`,
          cause,
        }),
    ),
  );
  return protocol;
});
