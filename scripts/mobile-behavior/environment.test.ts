// oxlint-disable effecttsgo/node-builtin-import -- the TCP readiness regression binds an ephemeral listener.
import * as Deferred from "effect/Deferred";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "effect-rstest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { waitForServerReady } from "./environment.ts";

const fixture = Effect.fn("readiness.fixture")(function* (port = 5733) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-server-ready-" });
  const directory = path.join(baseDir, "userdata");
  yield* fs.makeDirectory(directory);
  const status = yield* Deferred.make<ChildProcessSpawner.ExitStatus>();
  const exit = (code: number) =>
    Deferred.succeed(status, { _tag: "Exited", code: ChildProcessSpawner.ExitCode(code) });
  const child = {
    pid: ChildProcessSpawner.ProcessId(4242),
    exitStatus: Deferred.await(status),
    isRunning: Deferred.isDone(status).pipe(Effect.map((done) => !done)),
  };
  const record = {
    version: 1,
    pid: 4242,
    port,
    origin: `http://127.0.0.1:${port}`,
    startedAt: "2026-01-01T00:00:00.000Z",
    ownerId: "owned-test-server",
  };
  return {
    child,
    exit,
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
          const watchers: NodeFS.FSWatcher[] = [];
          const watch: typeof NodeFS.watch = (directory, listener) => {
            if (typeof listener !== "function") throw new Error("Expected a readiness listener.");
            const watcher = NodeFS.watch(directory, listener);
            watchers.push(watcher);
            return watcher;
          };
          const waiting = yield* waitForServerReady(
            state.child,
            state.baseDir,
            state.port,
            watch,
          ).pipe(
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
          // macOS can coalesce the rename. Exercise the listener while the fallback clock is frozen.
          expect(watchers).toHaveLength(1);
          watchers[0]!.emit("change", "rename", "server-runtime.json");
          yield* Fiber.join(waiting);
          expect(ready).toBe(true);
        }),
      ),
  );

  it.effect("rechecks the owned record after a lost rename event", () =>
    Effect.gen(function* () {
      const state = yield* fixture();
      const waiting = yield* waitForServerReady(
        state.child,
        state.baseDir,
        state.port,
        (directory) => NodeFS.watch(directory),
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust("75 seconds");
      yield* state.publish();
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(waiting);
    }),
  );

  it.effect("accepts the owned runtime record when publication precedes the watcher", () =>
    Effect.gen(function* () {
      const state = yield* fixture();
      yield* state.publish();
      yield* waitForServerReady(state.child, state.baseDir, state.port);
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

  it.effect("fails when the owned server exits during startup", () =>
    Effect.gen(function* () {
      const state = yield* fixture();
      const waiting = yield* waitForServerReady(state.child, state.baseDir, state.port).pipe(
        Effect.flip,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* state.exit(7);
      expect((yield* Fiber.join(waiting)).message).toContain("code 7");
    }),
  );

  it.effect("rejects an already-exited child even if its runtime record remains", () =>
    Effect.gen(function* () {
      const state = yield* fixture();
      yield* state.publish();
      yield* state.exit(7);
      const error = yield* waitForServerReady(state.child, state.baseDir, state.port).pipe(
        Effect.flip,
      );
      expect(error.message).toContain("code 7");
    }),
  );
});
