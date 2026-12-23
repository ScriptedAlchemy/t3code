import * as NodeNet from "node:net";
import * as NetService from "@t3tools/shared/Net";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { holdOtherAddress, refuseAnsweredPort } from "./desktopPort.ts";

const listen = (host: string, port: number) =>
  Effect.acquireRelease(
    Effect.callback<NodeNet.Server, Error>((resume) => {
      const server = NodeNet.createServer();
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
      const start = holdOtherAddress(second, port).pipe(Effect.andThen(listen(second, port)));
      assert.isTrue(Exit.isFailure(yield* Effect.exit(start)));
      // Under a policy without remote clients, the server may only ask who answers.
      assert.isTrue(Exit.isFailure(yield* Effect.exit(refuseAnsweredPort(port))));
      // Alone, the server binds while the other address is held.
      const free = yield* listen(second, 0).pipe(
        Effect.map((server) => (server.address() as NodeNet.AddressInfo).port),
        Effect.scoped,
      );
      yield* refuseAnsweredPort(free);
      const release = yield* holdOtherAddress(second, free);
      yield* listen(second, free);
      yield* release;
    }),
  ).pipe(Effect.provide(NetService.layer)),
);
