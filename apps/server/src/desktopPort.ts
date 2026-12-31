// oxlint-disable effecttsgo/node-builtin-import -- Shares one Node HTTP server between two listeners.
import type * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import { SERVER_EXIT_CODE_PORT_IN_USE } from "@t3tools/contracts/desktopBootstrap";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { keepsOtherAddress, otherAddressFor } from "./desktopPortDecisions.ts";

/** Tells the desktop app to choose another port instead of restarting on this one. */
export class PortInUseError extends Schema.TaggedError<PortInUseError>()("PortInUseError", {
  port: Schema.Int,
  host: Schema.optional(Schema.String),
}) {
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_PORT_IN_USE;

  override get message(): string {
    if (this.host === "127.0.0.1") {
      return `Port ${this.port} is already in use on 127.0.0.1. A network server needs this address too. Use a different port for T3 or the local proxy.`;
    }
    return `Port ${this.port} is already in use.`;
  }
}

/**
 * For a policy without remote clients, which forbids listening on 0.0.0.0 at all. The policy covers
 * the whole machine, so two T3 servers both use 127.0.0.1 and cannot share a port; this finds an
 * app on 0.0.0.0 that is already there.
 */
export const refuseAnsweredPort = Effect.fn("desktopPort.refuseAnsweredPort")(function* (
  port: number,
) {
  if (yield* (yield* NetService.NetService).hasListenerOnHost(port, "127.0.0.1")) {
    return yield* new PortInUseError({ port });
  }
});

const listen = (host: string, port: number) =>
  Effect.acquireRelease(
    Effect.callback<NodeNet.Server | undefined, PortInUseError>((resume) => {
      const server = NodeNet.createServer({ allowHalfOpen: true, noDelay: true }, (socket) =>
        socket.destroy(),
      );
      server.once("error", (cause: NodeJS.ErrnoException) =>
        resume(
          cause.code === "EADDRINUSE"
            ? Effect.fail(new PortInUseError({ port, host }))
            : // An address this machine lacks cannot be shared either.
              Effect.undefined,
        ),
      );
      server.listen({ host, port }, () => resume(Effect.succeed(server)));
    }),
    (server) => Effect.sync(() => server?.close()),
  );

/** Whether this system lets listeners on two different hosts use one port. */
const canSharePort = Effect.fn("desktopPort.canSharePort")(
  function* (host: string, otherHost: string) {
    const address = (yield* listen(host, 0))?.address();
    if (typeof address !== "object" || address === null) return false;
    return (yield* listen(otherHost, address.port)) !== undefined;
  },
  Effect.scoped,
  Effect.orElseSucceed(() => false),
);

/** Makes `server` answer on `held` too, and wait for both when it closes. */
const answerOn = (held: NodeNet.Server, server: NodeHttp.Server) => {
  held.removeAllListeners("connection");
  held.on("connection", (socket) => server.emit("connection", socket));
  const close = server.close.bind(server);
  server.close = (done) => {
    const heldClosed = new Promise<void>((resolve) => {
      held.close(() => resolve());
    });
    return close((error) => void heldClosed.then(() => done?.(error)));
  };
};

/**
 * macOS and Windows let 127.0.0.1 and 0.0.0.0 share a port, and the first gets the local requests.
 * Holding both while binding makes two apps compete for the port. Run the result once the server
 * listens: a network server keeps 127.0.0.1, where pages send tokens and any program could listen.
 */
export const holdOtherAddress = Effect.fn("desktopPort.holdOtherAddress")(function* (
  host: string | undefined,
  port: number,
  desktop: boolean,
) {
  const bound = host || "0.0.0.0";
  const loopback = isLocalLoopbackHost(bound);
  const other = otherAddressFor(loopback, desktop);
  if (other === undefined) return () => Effect.void;
  // Where the system refuses such pairs, the held address would block the server itself.
  if (!(yield* canSharePort(bound, other))) {
    if (!loopback && (yield* (yield* NetService.NetService).hasListenerOnHost(port, other))) {
      return yield* new PortInUseError({ port, host: other });
    }
    return () => Effect.void;
  }
  const scope = yield* Scope.fork(yield* Scope.Scope);
  const held = yield* listen(other, port).pipe(Scope.provide(scope));
  if (!loopback && !held) return yield* new PortInUseError({ port, host: other });
  return (server: NodeHttp.Server) =>
    held !== undefined && keepsOtherAddress(other)
      ? Effect.sync(() => answerOn(held, server))
      : Scope.close(scope, Exit.void);
});
