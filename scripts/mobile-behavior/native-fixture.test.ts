// oxlint-disable effecttsgo/node-builtin-import -- ChildProcess is a deterministic source of real IPC lifecycle events, without spawning an app or server.
import * as NodeChildProcess from "node:child_process";
import { expect, it } from "effect-rstest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { observeNativeFixtureStartup } from "./native-fixture.ts";

const fixture = Effect.acquireRelease(
  Effect.sync(() => {
    const child = new NodeChildProcess.ChildProcess();
    Object.defineProperty(child, "pid", { value: 4242 });
    const stages: string[] = [];
    return {
      child,
      stages,
      startup: observeNativeFixtureStartup(child, (stage) => stages.push(stage)),
    };
  }),
  ({ startup }) => Effect.sync(() => startup.dispose()),
);
const ready = { type: "ready", port: 43219, pid: 4242 };

it.effect("retains readiness emitted before the owning fiber starts waiting", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { child, startup } = yield* fixture;
      child.emit("message", ready);
      const waiting = yield* startup.ready.pipe(
        Effect.exit,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* TestClock.adjust("60 seconds");
      expect(yield* Fiber.join(waiting)).toEqual(Exit.succeed(ready));
    }),
  ),
);

it.effect("allows cold process initialization beyond the phase-switch deadline", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { child, startup } = yield* fixture;
      const waiting = yield* startup.ready.pipe(Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust("16 seconds");
      expect(waiting.pollUnsafe()).toBeUndefined();
      child.emit("message", ready);
      expect(yield* Fiber.join(waiting)).toEqual(ready);
    }),
  ),
);

it.effect("reports the last startup stage at the bounded initialization deadline", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { child, startup, stages } = yield* fixture;
      child.emit("spawn");
      child.emit("message", { type: "started", pid: child.pid });
      const waiting = yield* startup.ready.pipe(
        Effect.flip,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* TestClock.adjust("60 seconds");
      expect((yield* Fiber.join(waiting)).message).toContain(
        "PID 4242 did not become ready within 60 seconds (last stage: child initialized)",
      );
      expect(stages).toEqual([
        "spawn requested",
        "process spawned",
        "child initialized",
        "startup deadline exceeded after child initialized",
      ]);
    }),
  ),
);

it.effect.each(["exit", "error"] as const)(
  "retains an immediate child %s before the owning fiber starts waiting",
  (event) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { child, startup } = yield* fixture;
        if (event === "exit") child.emit("exit", 17, null);
        else child.emit("error", new Error("spawn failed"));
        const error = yield* startup.ready.pipe(Effect.flip);
        expect(error.message).toContain(event === "exit" ? "code 17" : "spawn failed");
      }),
    ),
);

it.effect("rejects readiness from a different child identity", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { child, startup } = yield* fixture;
      child.emit("message", { ...ready, pid: 4243 });
      expect((yield* startup.ready.pipe(Effect.flip)).message).toContain(
        "invalid readiness for owned PID 4242",
      );
    }),
  ),
);

it.effect("observes an already exited child and releases all owned listeners", () =>
  Effect.gen(function* () {
    const child = new NodeChildProcess.ChildProcess();
    Object.defineProperty(child, "pid", { value: 4242 });
    Object.defineProperty(child, "exitCode", { value: 17 });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const startup = yield* Effect.acquireRelease(
          Effect.sync(() => observeNativeFixtureStartup(child)),
          (observer) => Effect.sync(() => observer.dispose()),
        );
        expect((yield* startup.ready.pipe(Effect.flip)).message).toContain("code 17");
      }),
    );
    for (const event of ["spawn", "message", "exit", "error"])
      expect(child.listenerCount(event)).toBe(0);
  }),
);
