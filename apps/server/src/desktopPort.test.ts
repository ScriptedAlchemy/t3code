// oxlint-disable effecttsgo/node-builtin-import -- Checks which real listener answers.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NetService from "@t3tools/shared/Net";
import { assert, it } from "effect-rstest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { PortInUseError, holdOtherAddress, refuseAnsweredPort } from "./desktopPort.ts";

const listen = (host: string, port: number) =>
  Effect.acquireRelease(
    Effect.callback<NodeHttp.Server, Error>((resume) => {
      const server = NodeHttp.createServer();
      server.once("error", (error) => resume(Effect.fail(error)));
      server.listen({ host, port }, () => resume(Effect.succeed(server)));
    }),
    (server) => Effect.sync(() => server.close()),
  );

it.live.each([
  { first: "127.0.0.1", second: "0.0.0.0" },
  { first: "0.0.0.0", second: "127.0.0.1" },
])("a server on $second refuses the port of one on $first", ({ first, second }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { port } = (yield* listen(first, 0)).address() as NodeNet.AddressInfo;
      // Linux refuses the second listener; macOS and Windows accept it.
      const start = holdOtherAddress(second, port, true).pipe(Effect.andThen(listen(second, port)));
      assert.isTrue(Exit.isFailure(yield* Effect.exit(start)));
      // Under a policy without remote clients, the server may only ask who answers.
      assert.isTrue(Exit.isFailure(yield* Effect.exit(refuseAnsweredPort(port))));
      // Alone, the server binds while the other address is held.
      const free = yield* listen(second, 0).pipe(
        Effect.map((server) => (server.address() as NodeNet.AddressInfo).port),
        Effect.scoped,
      );
      yield* refuseAnsweredPort(free);
      const settle = yield* holdOtherAddress(second, free, true);
      const server = yield* listen(second, free);
      yield* settle(server);
    }),
  ).pipe(Effect.provide(NetService.layer)),
);

const networkAddress = Object.values(NodeOS.networkInterfaces())
  .flat()
  .find((entry) => entry?.family === "IPv4" && !entry.internal)?.address;

it.live.each([
  { host: "0.0.0.0", desktop: false },
  { host: "0.0.0.0", desktop: true },
  ...(networkAddress ? [{ host: networkAddress, desktop: false }] : []),
])("a listener on $host keeps 127.0.0.1 (desktop=$desktop)", ({ host, desktop }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const free = yield* listen("0.0.0.0", 0).pipe(
        Effect.map((server) => (server.address() as NodeNet.AddressInfo).port),
        Effect.scoped,
      );
      const settle = yield* holdOtherAddress(host, free, desktop);
      const server = yield* listen(host, free);
      yield* settle(server);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(listen("127.0.0.1", free))));

      const response = yield* Effect.callback<NodeHttp.ServerResponse>((resume) => {
        server.once("request", (_request, response) => resume(Effect.succeed(response)));
        NodeHttp.get({ host: "127.0.0.1", port: free, agent: false }, (reply) => reply.resume());
      });
      // Closing waits for a request that arrived there, as for any other.
      const connections = yield* Effect.callback<number, Error>((resume) => {
        server.getConnections((error, count) =>
          resume(error ? Effect.fail(error) : Effect.succeed(count)),
        );
      });
      let closed = false;
      const closing = yield* Deferred.make<void>();
      yield* Effect.callback<void>((resume) => {
        // Only a separate loopback listener lets the wildcard listener drain before response.end().
        if (connections === 0) server.once("close", () => resume(Effect.void));
        server.close(() => {
          closed = true;
          Deferred.doneUnsafe(closing, Effect.void);
        });
        if (connections > 0) resume(Effect.void);
      });
      assert.isFalse(closed);
      response.end();
      yield* Deferred.await(closing);
      yield* listen("127.0.0.1", free);
      const refusal = yield* Effect.flip(holdOtherAddress(host, free, desktop));
      assert.instanceOf(refusal, PortInUseError);
      assert.include(refusal.message, "127.0.0.1");
    }),
  ).pipe(Effect.provide(NetService.layer)),
);
