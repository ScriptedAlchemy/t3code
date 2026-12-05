// @effect-diagnostics nodeBuiltinImport:off -- ChildProcess supplies real startup events without launching a subprocess.
import * as NodeChildProcess from "node:child_process";
import * as NodeNet from "node:net";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { waitForServerReady } from "./environment.ts";

const fixture = Effect.fn("readiness.fixture")(function* (port = 5733) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-server-ready-" });
  const directory = path.join(baseDir, "userdata");
  yield* fs.makeDirectory(directory);
  // ChildProcess is only an event source here; no server or child process is launched.
  const child = new NodeChildProcess.ChildProcess();
  Object.defineProperty(child, "pid", { value: 4242 });
  const record = {
    version: 1,
    pid: child.pid,
    port,
    origin: `http://127.0.0.1:${port}`,
    startedAt: "2026-01-01T00:00:00.000Z",
    ownerId: "owned-test-server",
  };
  return {
    child,
    baseDir,
    port,
    publish: (overrides: Partial<typeof record> = {}) =>
      Effect.gen(function* () {
        const temporary = path.join(directory, "server-runtime.json.tmp");
        yield* fs.writeFileString(temporary, JSON.stringify({ ...record, ...overrides }));
        yield* fs.rename(temporary, path.join(directory, "server-runtime.json"));
      }),
  };
});

it.layer(NodeServices.layer)("server readiness", (it) => {
  it.effect(
    "does not treat an open TCP listener as ready before the owned runtime record is published",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const listener = yield* Effect.acquireRelease(
            Effect.sync(() => NodeNet.createServer((socket) => socket.end())),
            (server) =>
              Effect.promise(
                () =>
                  new Promise<void>((resolve, reject) =>
                    server.close((error) => (error ? reject(error) : resolve())),
                  ),
              ),
          );
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                listener.once("error", reject);
                listener.listen(0, "127.0.0.1", resolve);
              }),
          );
          const address = listener.address();
          if (address === null || typeof address === "string")
            throw new Error("Expected a TCP listener.");
          const state = yield* fixture(address.port);
          let ready = false;
          const waiting = yield* waitForServerReady(state.child, state.baseDir, state.port).pipe(
            Effect.tap(() => Effect.sync(() => (ready = true))),
            Effect.forkScoped({ startImmediately: true }),
          );
          // A completed connection proves the port is open while route startup remains unfinished.
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                const probe = NodeNet.connect(state.port, "127.0.0.1");
                probe.once("error", reject);
                probe.once("close", () => resolve());
                probe.resume();
              }),
          );
          expect(ready).toBe(false);
          yield* state.publish();
          yield* Fiber.join(waiting);
          expect(ready).toBe(true);
          expect(state.child.listenerCount("exit")).toBe(0);
          expect(state.child.listenerCount("error")).toBe(0);
        }),
      ),
  );

  it.effect("accepts the owned runtime record when publication precedes the watcher", () =>
    Effect.gen(function* () {
      const state = yield* fixture();
      yield* state.publish();
      yield* waitForServerReady(state.child, state.baseDir, state.port);
      expect(state.child.listenerCount("exit")).toBe(0);
      expect(state.child.listenerCount("error")).toBe(0);
    }),
  );

  it.effect.each([{ pid: 4243 }, { port: 5734 }, { origin: "http://127.0.0.1:5734" }])(
    "rejects a runtime record with another server identity: %j",
    (identity) =>
      Effect.gen(function* () {
        const state = yield* fixture();
        yield* state.publish(identity);
        const error = yield* waitForServerReady(state.child, state.baseDir, state.port).pipe(
          Effect.flip,
        );
        expect(error.message).toContain("does not match the owned server");
      }),
  );

  it.effect.each(["exit", "error"] as const)(
    "fails immediately on child %s during startup",
    (event) =>
      Effect.gen(function* () {
        const state = yield* fixture();
        const waiting = yield* waitForServerReady(state.child, state.baseDir, state.port).pipe(
          Effect.flip,
          Effect.forkScoped({ startImmediately: true }),
        );
        expect(state.child.listenerCount(event)).toBe(1);
        if (event === "exit") state.child.emit("exit", 7, null);
        else state.child.emit("error", new Error("spawn ENOENT"));
        const error = yield* Fiber.join(waiting);
        expect(error.message).toContain(event === "exit" ? "code 7" : "spawn ENOENT");
        expect(state.child.listenerCount("exit")).toBe(0);
        expect(state.child.listenerCount("error")).toBe(0);
      }),
  );

  it.effect("rejects an already-exited child even if its runtime record remains", () =>
    Effect.gen(function* () {
      const state = yield* fixture();
      yield* state.publish();
      Object.defineProperty(state.child, "exitCode", { value: 7 });
      const error = yield* waitForServerReady(state.child, state.baseDir, state.port).pipe(
        Effect.flip,
      );
      expect(error.message).toContain("code 7");
    }),
  );
});
