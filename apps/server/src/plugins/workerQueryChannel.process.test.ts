import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "effect-rstest";
import { PluginOperationJson } from "@t3tools/contracts/plugins";
import { FeatureResourceError } from "@t3tools/plugin-api/feature-resources";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeWorkerQueryChannel } from "./workerQueryChannel.ts";

const workerScript = String.raw`
import { createInterface } from "node:readline";

const send = (id, value) => console.log(JSON.stringify({ id, value }));
const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const { id, worktreePath, repositoryRoot, input } = JSON.parse(line);
  switch (input) {
    case "mismatch":
      send(id + 1, "wrong request");
      break;
    case "late":
      setTimeout(() => send(id, "cancelled request"), 10_000);
      console.error("late reply scheduled");
      break;
    case "unsolicited":
      send(id, "accepted reply");
      setTimeout(() => send(id, "duplicate reply"), 1);
      break;
    case "exit":
      process.exit(17);
      break;
    default:
      send(id, { pid: process.pid, worktreePath, repositoryRoot, input });
  }
}
`;

const decodeFrame = Schema.decodeEffect(Schema.fromJsonString(PluginOperationJson));

const makeWorker = Effect.fnUntraced(function* () {
  const owner = yield* Effect.scope;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-query-worker-" });
  const script = path.join(directory, "worker.mjs");
  yield* fs.writeFileString(script, workerScript);
  const spawned = yield* Queue.unbounded<{
    pid: number;
    lateReplyScheduled: Deferred.Deferred<void>;
    exited: Deferred.Deferred<void>;
  }>();

  const query = makeWorkerQueryChannel({
    owner,
    abandonedTimeout: "10 millis",
    limitFor: () => 1024,
    start: (_resourceId, lines) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const lateReplyScheduled = yield* Deferred.make<void>();
          const exited = yield* Deferred.make<void>();
          yield* Effect.addFinalizer(() => Deferred.succeed(exited, undefined));
          const child = yield* spawner.spawn(
            ChildProcess.make(process.execPath, [script], {
              stdin: "pipe",
              stdout: "pipe",
              stderr: "pipe",
              forceKillAfter: "1 second",
            }),
          );
          yield* child.stderr.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.runForEach((line) =>
              line === "late reply scheduled"
                ? Deferred.succeed(lateReplyScheduled, undefined)
                : Effect.void,
            ),
            Effect.forkScoped,
          );
          yield* Stream.run(Stream.encodeText(lines), child.stdin).pipe(Effect.forkScoped);
          yield* Queue.offer(spawned, { pid: child.pid, lateReplyScheduled, exited });
          return child.stdout.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.mapEffect((line) => decodeFrame(line)),
            Stream.concat(Stream.fromEffectDrain(child.exitCode)),
          );
        }),
      ).pipe(Stream.mapError(() => new FeatureResourceError({ code: "process" }))),
  });
  return { query, started: Queue.take(spawned) };
});

function expectExited(pid: number) {
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
}

describe("workerQueryChannel subprocess", () => {
  it.live("routes two roots and worktree paths through the same child", () =>
    Effect.gen(function* () {
      const worker = yield* makeWorker();
      const first = yield* worker.query("query", "/checkout/first", "first", "/repos/first");
      const { pid } = yield* worker.started;
      const second = yield* worker.query("query", "/checkout/second", "second", "/repos/second");
      expect(first).toEqual({
        pid,
        worktreePath: "/checkout/first",
        repositoryRoot: "/repos/first",
        input: "first",
      });
      expect(second).toEqual({
        pid,
        worktreePath: "/checkout/second",
        repositoryRoot: "/repos/second",
        input: "second",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("kills a child that replies with the wrong id or sends an unsolicited duplicate", () =>
    Effect.gen(function* () {
      const worker = yield* makeWorker();
      const mismatch = yield* Effect.flip(worker.query("query", null, "mismatch"));
      const first = yield* worker.started;
      expect(mismatch.code).toBe("invalid-output");
      expectExited(first.pid);

      expect(yield* worker.query("query", null, "unsolicited")).toBe("accepted reply");
      const second = yield* worker.started;
      yield* Deferred.await(second.exited);
      expectExited(second.pid);

      const next = yield* worker.query("query", null, "fresh");
      const third = yield* worker.started;
      expect(next).toEqual({ pid: third.pid, worktreePath: null, input: "fresh" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("kills a child whose cancelled read does not finish before serving the next", () =>
    Effect.gen(function* () {
      const worker = yield* makeWorker();
      yield* worker.query("query", null, "first");
      const first = yield* worker.started;
      const caller = yield* worker.query("query", null, "late").pipe(Effect.forkChild);
      yield* Deferred.await(first.lateReplyScheduled);
      yield* Fiber.interrupt(caller);

      const next = yield* worker.query("query", null, "fresh", "/repos/after-cancel");
      expectExited(first.pid);
      const second = yield* worker.started;
      expect(next).toEqual({
        pid: second.pid,
        worktreePath: null,
        repositoryRoot: "/repos/after-cancel",
        input: "fresh",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("reports a process exit while pending and relaunches the worker", () =>
    Effect.gen(function* () {
      const worker = yield* makeWorker();
      const error = yield* Effect.flip(worker.query("query", null, "exit"));
      const first = yield* worker.started;
      expect(error.code).toBe("process");
      expectExited(first.pid);

      const next = yield* worker.query("query", null, "fresh");
      const second = yield* worker.started;
      expect(next).toEqual({ pid: second.pid, worktreePath: null, input: "fresh" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
