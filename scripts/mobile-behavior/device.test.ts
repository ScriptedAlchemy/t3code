// @effect-diagnostics nodeBuiltinImport:off globalJsonInEffect:off - Executes the actual inspector expression in an isolated JS context with the pinned native CDP response contract.
import * as NodeVM from "node:vm";
import { expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { Socket } from "effect/socket";

import { evaluateInspector } from "./device.ts";

const fixture = Effect.fn("device.inspectorFixture")(function* (
  bindingBeforeReply = false,
  protocolError?: "Runtime.addBinding" | "Runtime.evaluate",
) {
  const pending = Promise.withResolvers<unknown>();
  const started = Promise.withResolvers<void>();
  const subscriptions = new Set<string>();
  const listeners = new Map<string, Set<(event: Socket.WebSocketEvent) => void>>();
  const requests: Array<{ id: number; method: string; params: Record<string, unknown> }> = [];
  const context = NodeVM.createContext({
    __t3Behavior: {
      nativeFederation() {
        started.resolve();
        return pending.promise;
      },
      state: () => JSON.stringify({ route: "Settings" }),
    },
  });
  let deferredReply: object | undefined;
  let closed = false;
  const emit = (reply: object) => {
    for (const listener of listeners.get("message") ?? []) {
      listener({ data: JSON.stringify(reply) });
    }
  };
  const ws: Socket.WebSocketLike = {
    get readyState() {
      return closed ? 3 : 1;
    },
    addEventListener(type, listener) {
      const entries = listeners.get(type) ?? new Set();
      entries.add(listener);
      listeners.set(type, entries);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    close() {
      closed = true;
      subscriptions.clear();
    },
    send(data) {
      const command = JSON.parse(String(data)) as (typeof requests)[number];
      requests.push(command);
      if (command.method === protocolError && command.id < 3) {
        emit({ id: command.id, error: { code: -32601, message: `${protocolError} unavailable` } });
        return;
      }
      if (command.method === "Runtime.addBinding") {
        const name = String(command.params.name);
        subscriptions.add(name);
        context[name] = (payload: string) => {
          if (subscriptions.has(name)) {
            emit({ method: "Runtime.bindingCalled", params: { name, payload } });
          }
          if (deferredReply) {
            emit(deferredReply);
            deferredReply = undefined;
          }
        };
        emit({ id: command.id, result: {} });
      } else if (command.method === "Runtime.removeBinding") {
        // React Native unsubscribes but deliberately leaves the global function installed.
        subscriptions.delete(String(command.params.name));
        emit({ id: command.id, result: {} });
      } else if (command.method === "Runtime.evaluate") {
        try {
          const value: unknown = NodeVM.runInContext(String(command.params.expression), context);
          // Hermes v260318099 accepts awaitPromise but serializes the immediate value.
          const reply = {
            id: command.id,
            result: {
              result: {
                type: typeof value,
                ...(value === undefined ? {} : { value: JSON.parse(JSON.stringify(value)) }),
              },
            },
          };
          if (bindingBeforeReply && subscriptions.size > 0) deferredReply = reply;
          else emit(reply);
        } catch (error) {
          emit({ id: command.id, result: { exceptionDetails: { text: String(error) } } });
        }
      }
    },
  };
  const socket = yield* Socket.fromWebSocket(
    Effect.acquireRelease(Effect.succeed(ws), () => Effect.sync(() => ws.close())),
  );
  yield* Effect.addFinalizer(() => Effect.sync(() => pending.resolve(undefined)));
  return {
    socket,
    pending,
    started,
    subscriptions,
    requests,
    context,
    emit,
    closed: () => closed,
  };
});

it.effect.each([false, true])(
  "awaits an asynchronous native receipt when binding notification precedes reply: %s",
  (bindingBeforeReply) =>
    Effect.scoped(
      Effect.gen(function* () {
        const inspector = yield* fixture(bindingBeforeReply);
        const reading = yield* evaluateInspector(
          inspector.socket,
          "__t3Behavior.nativeFederation()",
          true,
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Effect.promise(() => inspector.started.promise);
        expect(reading.pollUnsafe()).toBeUndefined();
        inspector.emit({
          method: "Runtime.bindingCalled",
          params: { name: "unrelated_inspector", payload: JSON.stringify({ value: "wrong" }) },
        });
        const receipt = JSON.stringify({ initialURL: null, savedPage: { pageId: "notes" } });
        inspector.pending.resolve(receipt);
        expect(yield* Fiber.join(reading)).toBe(receipt);
        expect(inspector.subscriptions.size).toBe(0);
        expect(Object.keys(inspector.context)).toEqual(["__t3Behavior"]);
        expect(
          inspector.requests.filter(({ method }) => method === "Runtime.removeBinding"),
        ).toHaveLength(1);
        expect(inspector.closed()).toBe(true);
      }),
    ),
);

it.effect("preserves synchronous probe reads without installing a binding", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const inspector = yield* fixture();
      expect(yield* evaluateInspector(inspector.socket, "__t3Behavior.state()")).toBe(
        JSON.stringify({ route: "Settings" }),
      );
      expect(inspector.requests.map(({ method }) => method)).toEqual(["Runtime.evaluate"]);
      expect(inspector.closed()).toBe(true);
    }),
  ),
);

it.effect.each([
  "Promise.reject(new Error('Native persistence failed'))",
  "(() => { throw new Error('Native persistence failed'); })()",
])("reports %s without leaving a binding", (expression) =>
  Effect.scoped(
    Effect.gen(function* () {
      const inspector = yield* fixture();
      const exit = yield* evaluateInspector(inspector.socket, expression, true).pipe(Effect.exit);
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        expect(Cause.squash(exit.cause)).toMatchObject({
          _tag: "DeviceError",
          message: expect.stringContaining("Native persistence failed"),
        });
      }
      expect(inspector.subscriptions.size).toBe(0);
      expect(Object.keys(inspector.context)).toEqual(["__t3Behavior"]);
      expect(inspector.closed()).toBe(true);
    }),
  ),
);

it.effect.each(["Runtime.addBinding", "Runtime.evaluate"] as const)(
  "reports a %s protocol failure and releases its subscription",
  (method) =>
    Effect.scoped(
      Effect.gen(function* () {
        const inspector = yield* fixture(false, method);
        const exit = yield* evaluateInspector(
          inspector.socket,
          "__t3Behavior.nativeFederation()",
          true,
        ).pipe(Effect.exit);
        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") {
          expect(Cause.squash(exit.cause)).toMatchObject({
            _tag: "DeviceError",
            message: `Inspector: ${method} unavailable`,
          });
        }
        expect(inspector.subscriptions.size).toBe(0);
        expect(Object.keys(inspector.context)).toEqual(["__t3Behavior"]);
        expect(inspector.closed()).toBe(true);
      }),
    ),
);

it.effect("releases a pending native receipt on cancellation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const inspector = yield* fixture();
      const reading = yield* evaluateInspector(
        inspector.socket,
        "__t3Behavior.nativeFederation()",
        true,
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Effect.promise(() => inspector.started.promise);
      expect(inspector.subscriptions.size).toBe(1);
      expect(reading.pollUnsafe()).toBeUndefined();
      yield* Fiber.interrupt(reading);
      expect(inspector.subscriptions.size).toBe(0);
      expect(Object.keys(inspector.context)).toEqual(["__t3Behavior"]);
      expect(inspector.closed()).toBe(true);
    }),
  ),
);
