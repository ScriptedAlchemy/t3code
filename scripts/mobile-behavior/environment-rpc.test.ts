import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { expect, it } from "effect-rstest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import type * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";

import {
  ENVIRONMENT_RPC_OPEN_TIMEOUT,
  ENVIRONMENT_RPC_PROTOCOL_OPTIONS,
  connectEnvironmentRpc,
  makeEnvironmentRpcSocket,
} from "./environment-rpc.ts";

const origin = "http://127.0.0.1:5733";
const bearer = "owned-fixture-session";
const group = RpcGroup.make(
  Rpc.make("mutate", { payload: { value: Schema.String }, success: Schema.String }),
);

const fixture = Effect.fn("environmentRpc.fixture")(function* (
  protocolOptions: Parameters<typeof RpcClient.layerProtocolSocket>[0] = { pingInterval: "1 hour" },
  openFirst = true,
  // Connects through connectEnvironmentRpc, whose own protocol options apply, opening after this.
  slowOpen?: Duration.Input,
) {
  const clock = yield* Clock.Clock;
  const connected = yield* Queue.unbounded<void>();
  const disconnected = yield* Queue.unbounded<void>();
  const requests = yield* Queue.unbounded<string>();
  const state = { validSession: true, answer: true, silent: false };
  // A stalled server reads nothing and writes nothing until it resumes.
  const stalled: Array<() => void> = [];
  const received: string[] = [];
  const tickets = new Map<string, number>();
  const http = HttpClient.make((request) => {
    expect(request.url).toBe(`${origin}/api/auth/websocket-ticket`);
    expect(request.headers.authorization).toBe(`Bearer ${bearer}`);
    const ticket = `ticket-${tickets.size}`;
    tickets.set(ticket, clock.currentTimeMillisUnsafe() + 5 * 60_000);
    return Effect.succeed(
      HttpClientResponse.fromWeb(request, new Response(JSON.stringify({ ticket }))),
    );
  });
  const dials = yield* Queue.unbounded<{
    readonly url: URL;
    readonly headers: Readonly<Record<string, string>>;
    readonly listening: Effect.Effect<void>;
    readonly open: () => boolean;
    readonly close: () => void;
  }>();
  const constructor: Socket.WebSocketConstructor["Service"] = (url, options) => {
    const parsed = new URL(url);
    const headers =
      typeof options === "object" && options !== null && !Array.isArray(options)
        ? ((options as Socket.WebSocketClientOptions).headers ?? {})
        : {};
    const listening = Deferred.makeUnsafe<void>();
    const listeners = new Map<string, Set<(event: Socket.WebSocketEvent) => void>>();
    let readyState = 0;
    const emit = (type: string, event: Socket.WebSocketEvent) => {
      for (const listener of listeners.get(type) ?? []) listener(event);
    };
    const ws: Socket.WebSocketLike = {
      get readyState() {
        return readyState;
      },
      addEventListener(type, listener) {
        const entries = listeners.get(type) ?? new Set();
        entries.add(listener);
        listeners.set(type, entries);
        if (type === "open") Deferred.doneUnsafe(listening, Effect.void);
      },
      removeEventListener(type, listener) {
        listeners.get(type)?.delete(listener);
      },
      close() {
        if (readyState === 3) return;
        readyState = 3;
        emit("close", { code: 1006, reason: "controlled disconnect" });
      },
      send(data) {
        const request = JSON.parse(String(data)) as {
          _tag: string;
          id?: string;
          payload?: { value: string };
        };
        const reply = (frame: unknown) => {
          const deliver = () => emit("message", { data: JSON.stringify(frame) });
          if (state.silent) stalled.push(deliver);
          else deliver();
        };
        if (request._tag === "Ping") {
          reply({ _tag: "Pong" });
        } else if (request._tag === "Request") {
          const value = request.payload!.value;
          received.push(value);
          Queue.offerUnsafe(requests, value);
          if (state.answer)
            reply({ _tag: "Exit", requestId: request.id, exit: { _tag: "Success", value } });
        }
      },
    };
    Queue.offerUnsafe(dials, {
      url: parsed,
      headers,
      listening: Deferred.await(listening),
      open() {
        const ticket = parsed.searchParams.get("wsTicket");
        const authorized =
          state.validSession &&
          (ticket === null
            ? headers.authorization === `Bearer ${bearer}`
            : (tickets.get(ticket) ?? 0) > clock.currentTimeMillisUnsafe());
        if (authorized) {
          readyState = 1;
          emit("open", {});
        } else emit("error", { reason: "credential rejected" });
        return authorized;
      },
      close: () => ws.close(),
    });
    return ws;
  };
  const socket = yield* makeEnvironmentRpcSocket(origin, bearer).pipe(
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.provideService(Socket.WebSocketConstructor, constructor),
  );
  const hooks = {
    onConnect: Queue.offer(connected, undefined).pipe(Effect.asVoid),
    onDisconnect: Queue.offer(disconnected, undefined).pipe(Effect.asVoid),
  };
  const nextDial = Effect.gen(function* () {
    const dial = yield* Queue.take(dials);
    yield* dial.listening;
    return dial;
  });
  const opening = (dial: Effect.Success<typeof nextDial>, after: Duration.Input) =>
    Effect.gen(function* () {
      // The server says nothing from the open until the test resumes it.
      state.silent = true;
      yield* TestClock.adjust(after);
      expect(dial.open()).toBe(true);
      yield* Queue.take(connected);
    });
  let client;
  let first;
  if (slowOpen === undefined) {
    const context = yield* Layer.build(
      RpcClient.layerProtocolSocket(protocolOptions).pipe(
        Layer.provide(Layer.succeed(Socket.Socket, socket)),
        Layer.provide(RpcSerialization.layerJson),
        Layer.provide(Layer.succeed(RpcClient.ConnectionHooks, hooks)),
      ),
    );
    client = yield* RpcClient.make(group).pipe(Effect.provideContext(context));
    first = yield* nextDial;
    if (openFirst) {
      expect(first.open()).toBe(true);
      yield* Queue.take(connected);
    }
  } else {
    const connecting = yield* connectEnvironmentRpc(origin, bearer).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.provideService(Socket.WebSocketConstructor, constructor),
      Effect.provideService(RpcClient.ConnectionHooks, hooks),
      Effect.forkScoped({ startImmediately: true }),
    );
    first = yield* nextDial;
    yield* opening(first, slowOpen);
    const context = yield* Fiber.join(connecting);
    client = yield* RpcClient.make(group).pipe(Effect.provideContext(context));
  }
  const resume = () => {
    state.silent = false;
    for (const deliver of stalled.splice(0)) deliver();
  };
  return {
    state,
    received,
    requests,
    connected,
    disconnected,
    client,
    first,
    dials,
    nextDial,
    opening,
    resume,
  };
});

it.effect("reconnects after the five-minute ticket window and dispatches each mutation once", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const peer = yield* fixture();
      expect(yield* peer.client.mutate({ value: "first" })).toBe("first");
      yield* TestClock.adjust("6 minutes");
      peer.first.close();
      yield* Queue.take(peer.disconnected);
      yield* TestClock.adjust("500 millis");
      const second = yield* peer.nextDial;
      expect(second.open()).toBe(true);
      yield* Queue.take(peer.connected);
      expect(yield* peer.client.mutate({ value: "second" })).toBe("second");
      expect(peer.received).toEqual(["first", "second"]);
      expect(second.url.searchParams.get("orchestrationProtocol")).toBe(
        String(ORCHESTRATION_PROTOCOL_VERSION),
      );
      expect(second.url.searchParams.has("wsTicket")).toBe(false);
      expect(second.url.href).not.toContain(bearer);
      expect(second.headers.authorization).toBe(`Bearer ${bearer}`);
    }),
  ),
);

it.effect("fails an interrupted mutation without replaying it on the next connection", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const peer = yield* fixture();
      peer.state.answer = false;
      const pending = yield* peer.client
        .mutate({ value: "held" })
        .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
      expect(yield* Queue.take(peer.requests)).toBe("held");
      peer.first.close();
      expect(Exit.isFailure(yield* Fiber.join(pending))).toBe(true);
      yield* Queue.take(peer.disconnected);
      yield* TestClock.adjust("500 millis");
      const second = yield* peer.nextDial;
      expect(second.open()).toBe(true);
      yield* Queue.take(peer.connected);
      peer.state.answer = true;
      expect(yield* peer.client.mutate({ value: "new" })).toBe("new");
      expect(peer.received).toEqual(["held", "new"]);
    }),
  ),
);

it.effect("does not bypass session revocation when the socket reconnects", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const peer = yield* fixture();
      expect(yield* peer.client.mutate({ value: "authorized" })).toBe("authorized");
      peer.state.validSession = false;
      peer.first.close();
      yield* Queue.take(peer.disconnected);
      yield* TestClock.adjust("500 millis");
      const second = yield* peer.nextDial;
      expect(second.open()).toBe(false);
      yield* Queue.take(peer.disconnected);
      const error = yield* peer.client.mutate({ value: "revoked" }).pipe(Effect.flip);
      expect(error._tag).toBe("RpcClientError");
      expect(error.message).not.toContain(bearer);
      expect(peer.received).toEqual(["authorized"]);
    }),
  ),
);

const stalledMutation = Effect.fn("environmentRpc.stalledMutation")(function* (
  protocolOptions: Parameters<typeof RpcClient.layerProtocolSocket>[0],
  stall: Duration.Input,
) {
  const peer = yield* fixture(protocolOptions);
  peer.state.silent = true;
  const pending = yield* peer.client
    .mutate({ value: "launch" })
    .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
  expect(yield* Queue.take(peer.requests)).toBe("launch");
  yield* TestClock.adjust(stall);
  peer.resume();
  return { exit: yield* Fiber.join(pending), peer };
});

it.effect("keeps an in-flight mutation through a server stall the app client tolerates", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { exit, peer } = yield* stalledMutation(ENVIRONMENT_RPC_PROTOCOL_OPTIONS, "12 seconds");
      expect(exit).toStrictEqual(Exit.succeed("launch"));
      expect(yield* Queue.size(peer.disconnected)).toBe(0);
      expect(peer.received).toEqual(["launch"]);
    }),
  ),
);

it.effect("still fails an in-flight mutation when the server stays silent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      for (const [options, stall] of [
        // Effect's five-second default is the hosted iOS seeding failure.
        [{}, "12 seconds"],
        [ENVIRONMENT_RPC_PROTOCOL_OPTIONS, "21 seconds"],
      ] as const) {
        const { exit } = yield* stalledMutation(options, stall);
        expect(Exit.isFailure(exit)).toBe(true);
        const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
        expect(String(error)).toContain("SocketReadError");
      }
    }),
  ),
);

it.effect("waits past Effect's ten-second open default and sends the launch once", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const peer = yield* fixture(ENVIRONMENT_RPC_PROTOCOL_OPTIONS, false);
      // The hosted iOS harness issued its first launch while this upgrade was still pending.
      const pending = yield* peer.client
        .mutate({ value: "launch" })
        .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust("30 seconds");
      expect(peer.first.open()).toBe(true);
      expect(yield* Fiber.join(pending)).toStrictEqual(Exit.succeed("launch"));
      expect(peer.received).toEqual(["launch"]);
      expect(yield* Queue.size(peer.dials)).toBe(0);
    }),
  ),
);

const manualDials = Effect.fn("environmentRpc.manualDials")(function* () {
  const dials = yield* Queue.unbounded<{
    open: () => void;
    reject: (event: object) => void;
    sent: string[];
  }>();
  const constructor: Socket.WebSocketConstructor["Service"] = () => {
    const listeners = new Map<string, Set<(event: Socket.WebSocketEvent) => void>>();
    const dial = { sent: [] as string[], open: () => {}, reject: (_: object) => {} };
    let readyState = 0;
    const ws: Socket.WebSocketLike = {
      get readyState() {
        return readyState;
      },
      addEventListener(type, listener) {
        listeners.set(type, (listeners.get(type) ?? new Set()).add(listener));
      },
      removeEventListener(type, listener) {
        listeners.get(type)?.delete(listener);
      },
      close() {
        readyState = 3;
      },
      send(data) {
        const frame = JSON.parse(String(data)) as { _tag: string; id?: string };
        dial.sent.push(frame._tag);
        const reply = (message: unknown) =>
          listeners
            .get("message")
            ?.forEach((listener) => listener({ data: JSON.stringify(message) }));
        if (frame._tag === "Ping") reply({ _tag: "Pong" });
        if (frame._tag === "Request")
          reply({ _tag: "Exit", requestId: frame.id, exit: { _tag: "Success", value: "ok" } });
      },
    };
    dial.open = () => {
      readyState = 1;
      listeners.get("open")?.forEach((listener) => listener({}));
    };
    // Shaped like the ws package's ErrorEvent, which Socket's event type does not describe.
    dial.reject = (event) =>
      listeners.get("error")?.forEach((listener) => listener(event as Socket.WebSocketEvent));
    Queue.offerUnsafe(dials, dial);
    return ws;
  };
  const connect = connectEnvironmentRpc(origin, bearer).pipe(
    Effect.provideService(Socket.WebSocketConstructor, constructor),
    Effect.exit,
    Effect.forkScoped({ startImmediately: true }),
  );
  return { dials, connect };
});

it.effect("bounds the first open with a named error and issues no call before it opens", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { dials, connect } = yield* manualDials();

      const never = yield* connect;
      const unanswered = yield* Queue.take(dials);
      yield* TestClock.adjust("59 seconds");
      expect(never.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      const exit = yield* Fiber.join(never);
      expect(Exit.isFailure(exit)).toBe(true);
      const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
      expect(error).toMatchObject({ _tag: "EnvironmentRpcOpenError" });
      const message = (error as Error).message;
      expect(message).toContain(`ws://127.0.0.1:5733/ws?orchestrationProtocol=`);
      expect(message).toContain('timeout waiting for "open"');
      expect(message).toContain(ENVIRONMENT_RPC_OPEN_TIMEOUT);
      expect(message).not.toContain(bearer);
      expect(unanswered.sent).toEqual([]);

      const slow = yield* connect;
      const accepted = yield* Queue.take(dials);
      yield* TestClock.adjust("45 seconds");
      expect(slow.pollUnsafe()).toBeUndefined();
      accepted.open();
      const protocol = yield* Fiber.join(slow).pipe(Effect.flatten);
      const client = yield* RpcClient.make(group).pipe(Effect.provideContext(protocol));
      expect(yield* client.mutate({ value: "launch" })).toBe("ok");
      expect(accepted.sent.filter((tag) => tag === "Request")).toEqual(["Request"]);
      expect(yield* Queue.size(dials)).toBe(0);
    }),
  ),
);

it.effect("names a refused upgrade's reason without the bearer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { dials, connect } = yield* manualDials();
      const refused = yield* connect;
      const response = `Unexpected server response: 401 for Bearer ${bearer}`;
      (yield* Queue.take(dials)).reject({ message: response, error: new Error(response) });
      const exit = yield* Fiber.join(refused);
      const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
      expect(error).toMatchObject({ _tag: "EnvironmentRpcOpenError" });
      const message = (error as Error).message;
      expect(message).toContain("Unexpected server response: 401");
      expect(message).not.toContain(bearer);
      expect(yield* Queue.size(dials)).toBe(0);
    }),
  ),
);

const silentAfterSlowOpen = Effect.fn("environmentRpc.silentAfterSlowOpen")(function* (
  peer: Effect.Success<ReturnType<typeof fixture>>,
  silence: Duration.Input,
) {
  const pending = yield* peer.client
    .mutate({ value: "launch" })
    .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
  expect(yield* Queue.take(peer.requests)).toBe("launch");
  yield* TestClock.adjust(silence);
  peer.resume();
  return yield* Fiber.join(pending);
});

it.effect(
  "gives the server the full ping timeout after an open slower than Effect's interval",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const peer = yield* fixture(undefined, true, "12 seconds");
        expect(yield* silentAfterSlowOpen(peer, "12 seconds")).toStrictEqual(
          Exit.succeed("launch"),
        );
        expect(yield* Queue.size(peer.disconnected)).toBe(0);
        expect(peer.received).toEqual(["launch"]);
      }),
    ),
);

it.effect(
  "still fails a mutation when the server stays silent past the timeout after a slow open",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const peer = yield* fixture(undefined, true, "12 seconds");
        const exit = yield* silentAfterSlowOpen(peer, "21 seconds");
        expect(String(Exit.isFailure(exit) && Cause.squash(exit.cause))).toContain(
          "SocketReadError",
        );
        expect(peer.received).toEqual(["launch"]);
      }),
    ),
);

it.effect("gives a slow reconnect the same full ping timeout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const peer = yield* fixture(undefined, true, "0 seconds");
      peer.resume();
      peer.first.close();
      yield* Queue.take(peer.disconnected);
      yield* TestClock.adjust("500 millis");
      yield* peer.opening(yield* peer.nextDial, "12 seconds");
      expect(yield* silentAfterSlowOpen(peer, "12 seconds")).toStrictEqual(Exit.succeed("launch"));
      expect(yield* Queue.size(peer.disconnected)).toBe(0);
      expect(peer.received).toEqual(["launch"]);
    }),
  ),
);
