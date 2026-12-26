import { expect, it } from "effect-rstest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import { waitForAndroidProcessExit } from "./android-process.ts";

const fixture = Effect.fn("androidProcess.fixture")(function* (
  options: {
    readonly stdout?: string;
    readonly stderr?: string;
    readonly exitCode?: number;
    readonly blocked?: boolean;
  } = {},
) {
  const observed = yield* Deferred.make<void>();
  const spawned = yield* Deferred.make<void>();
  const state = { present: true, active: 0 };
  const commands: Array<readonly string[]> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        if (!ChildProcess.isStandardCommand(command)) throw new Error("Expected one adb command.");
        commands.push([command.command, ...command.args.map(String)]);
        state.active++;
        const exitCode = options.blocked
          ? Effect.never
          : Effect.succeed(ChildProcessSpawner.ExitCode(options.exitCode ?? 0));
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode,
          exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited" as const, code })),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.make(
            new TextEncoder().encode(
              options.stdout ?? (state.present ? "T3_PROCESS_PRESENT\n" : "T3_PROCESS_ABSENT\n"),
            ),
          ),
          stderr: Stream.make(new TextEncoder().encode(options.stderr ?? "")),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }).pipe(Effect.tap(() => Deferred.succeed(spawned, undefined))),
      () =>
        Effect.sync(() => {
          state.active--;
        }).pipe(Effect.andThen(Deferred.succeed(observed, undefined))),
    ),
  );
  return {
    state,
    commands,
    observed,
    spawned,
    wait: waitForAndroidProcessExit("emulator-owned", 5254).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    ),
  };
});

it.effect("waits for exact old-PID absence after force-stop returns", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const device = yield* fixture();
      const waiting = yield* device.wait.pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(device.observed);
      yield* TestClock.adjust("50 millis");
      expect(waiting.pollUnsafe()).toBeUndefined();
      device.state.present = false;
      yield* TestClock.adjust("50 millis");
      yield* Fiber.join(waiting);
      expect(device.state.active).toBe(0);
      expect(device.commands.length).toBeGreaterThan(1);
      expect(
        device.commands.every(
          (command) =>
            command.slice(0, 4).join(" ") === "adb -s emulator-owned shell" &&
            command[4]?.includes("test -d /proc/5254"),
        ),
      ).toBe(true);
    }),
  ),
);

it.effect("accepts an already absent PID without a settling delay", () =>
  Effect.gen(function* () {
    const device = yield* fixture();
    device.state.present = false;
    yield* device.wait;
    expect(device.commands).toHaveLength(1);
    expect(device.state.active).toBe(0);
  }),
);

it.effect.each([false, true])(
  "bounds process-exit observation when adb is blocked: %s",
  (blocked) =>
    Effect.scoped(
      Effect.gen(function* () {
        const device = yield* fixture({ blocked });
        const waiting = yield* device.wait.pipe(
          Effect.flip,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* Deferred.await(device.spawned);
        yield* TestClock.adjust("10 seconds");
        expect((yield* Fiber.join(waiting)).message).toContain(
          "PID 5254 did not disappear from /proc within 10 seconds",
        );
        expect(device.state.active).toBe(0);
        if (blocked) expect(device.commands).toHaveLength(1);
      }),
    ),
);

it.effect.each([
  { stdout: "T3_PROCESS_ABSENT", stderr: "error: device offline", exitCode: 1 },
  { stdout: "" },
  { stdout: "T3_PROCESS_ABSENT\nunknown output" },
])("does not treat failed or malformed adb output as process absence: %j", (response) =>
  Effect.gen(function* () {
    const device = yield* fixture(response);
    expect((yield* device.wait.pipe(Effect.flip)).message).toContain(
      "Cannot observe Android PID 5254",
    );
    expect(device.commands).toHaveLength(1);
    expect(device.state.active).toBe(0);
  }),
);

it.effect("cancels the owned adb observation when its caller stops waiting", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const device = yield* fixture({ blocked: true });
      const waiting = yield* device.wait.pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(device.spawned);
      expect(device.state.active).toBe(1);
      yield* Fiber.interrupt(waiting);
      expect(device.state.active).toBe(0);
      expect(device.commands).toHaveLength(1);
    }),
  ),
);
