import * as NodeNet from "node:net";
import { SERVER_EXIT_CODE_PORT_IN_USE } from "@t3tools/contracts";
import { isWildcardHost } from "@t3tools/shared/hostClassification";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

/** Tells the desktop app to choose another port instead of restarting on this one. */
export class PortInUseError extends Schema.TaggedError<PortInUseError>()("PortInUseError", {
  port: Schema.Int,
}) {
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_PORT_IN_USE;

  override get message(): string {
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
      const server = NodeNet.createServer((socket) => socket.destroy());
      server.once("error", (cause: NodeJS.ErrnoException) =>
        resume(
          cause.code === "EADDRINUSE"
            ? Effect.fail(new PortInUseError({ port }))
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

/**
 * macOS and Windows let one server listen on 127.0.0.1 and another on 0.0.0.0 with the same port;
 * the first then answers local requests meant for the second. Holding the other address while the
 * server binds its own makes any two apps compete for both, so they cannot end up sharing a port.
 * Release the result once the server listens.
 */
export const holdOtherAddress = Effect.fn("desktopPort.holdOtherAddress")(function* (
  host: string | undefined,
  port: number,
) {
  const bound = host ?? "0.0.0.0";
  const other = isWildcardHost(bound) ? "127.0.0.1" : "0.0.0.0";
  // Where the system refuses such pairs, the held address would block the server itself.
  if (!(yield* canSharePort(bound, other))) return Effect.void;
  const scope = yield* Scope.fork(yield* Scope.Scope);
  yield* listen(other, port).pipe(Scope.provide(scope));
  return Scope.close(scope, Exit.void);
});
