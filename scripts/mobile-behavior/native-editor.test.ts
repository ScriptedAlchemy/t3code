// oxlint-disable effecttsgo/global-json-in-effect -- Encodes the native driver's JSON snapshot protocol.
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";

import { type AxNode } from "./device.ts";
import { waitForNativeEditor } from "./native-editor.ts";

const editor: AxNode = {
  editable: true,
  enabled: true,
  visibleToUser: true,
  rect: { x: 12, y: 720, width: 360, height: 72 },
};

const fixture = Effect.fn("nativeEditor.fixture")(function* (
  options: {
    readonly stdout?: string;
    readonly stderr?: string;
    readonly exitCode?: number;
    readonly blocked?: boolean;
  } = {},
) {
  const observed = yield* Deferred.make<void>();
  const spawned = yield* Deferred.make<void>();
  const state = { nodes: [] as AxNode[], active: 0 };
  const commands: Array<readonly string[]> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        if (!ChildProcess.isStandardCommand(command)) throw new Error("Expected one snapshot.");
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
              options.stdout ?? JSON.stringify({ data: { nodes: state.nodes } }),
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
    wait: waitForNativeEditor({
      agentDevice: "agent-device-owned",
      targetArgs: ["--platform", "android", "--serial", "emulator-owned"],
      metro: "http://127.0.0.1:8081",
      deviceName: "",
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
  };
});

it.effect("waits for the native editor after the JavaScript thread is ready", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const device = yield* fixture();
      const waiting = yield* device.wait.pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(device.observed);
      expect(waiting.pollUnsafe()).toBeUndefined();
      device.state.nodes = [{ ...editor, enabled: false }];
      yield* TestClock.adjust("250 millis");
      expect(waiting.pollUnsafe()).toBeUndefined();
      device.state.nodes = [{ ...editor, visibleToUser: false }];
      yield* TestClock.adjust("250 millis");
      expect(waiting.pollUnsafe()).toBeUndefined();
      device.state.nodes = [{ ...editor, rect: { x: 0, y: 0, width: 0, height: 0 } }];
      yield* TestClock.adjust("250 millis");
      expect(waiting.pollUnsafe()).toBeUndefined();
      device.state.nodes = [editor];
      yield* TestClock.adjust("250 millis");
      expect(yield* Fiber.join(waiting)).toEqual({ rect: editor.rect });
      expect(device.state.active).toBe(0);
      expect(device.commands.length).toBeGreaterThan(1);
      expect(
        device.commands.every(
          (command) =>
            command.join(" ") ===
            "agent-device-owned snapshot --json --platform android --serial emulator-owned",
        ),
      ).toBe(true);
    }),
  ),
);

it.effect("accepts an already hittable iOS editor without a settling delay", () =>
  Effect.gen(function* () {
    const device = yield* fixture();
    const { visibleToUser: _visibleToUser, ...iosEditor } = editor;
    device.state.nodes = [{ ...iosEditor, hittable: true }];
    expect(yield* device.wait).toEqual({ rect: iosEditor.rect });
    expect(device.commands).toHaveLength(1);
    expect(device.state.active).toBe(0);
  }),
);

it.effect.each([false, true])("bounds editor observation when snapshot is blocked: %s", (blocked) =>
  Effect.scoped(
    Effect.gen(function* () {
      const device = yield* fixture({ blocked });
      const waiting = yield* device.wait.pipe(
        Effect.flip,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Deferred.await(device.spawned);
      yield* TestClock.adjust("60 seconds");
      expect((yield* Fiber.join(waiting)).message).toContain("not editable within 60 seconds");
      expect(device.state.active).toBe(0);
      if (blocked) expect(device.commands).toHaveLength(1);
    }),
  ),
);

it.effect.each([
  { stdout: "not JSON" },
  { stdout: '{"data": {}}' },
  { stdout: "", stderr: "The selected device is offline", exitCode: 1 },
])("reports snapshot failure without retrying it: %j", (response) =>
  Effect.gen(function* () {
    const device = yield* fixture(response);
    expect((yield* device.wait.pipe(Effect.flip))._tag).toBe("DeviceError");
    expect(device.commands).toHaveLength(1);
    expect(device.state.active).toBe(0);
  }),
);

it.effect("rejects ambiguous native editors without selecting one", () =>
  Effect.gen(function* () {
    const device = yield* fixture();
    device.state.nodes = [editor, editor];
    expect((yield* device.wait.pipe(Effect.flip)).message).toContain("observed 2");
    expect(device.commands).toHaveLength(1);
    expect(device.state.active).toBe(0);
  }),
);

it.effect("cancels and releases an owned snapshot when its caller stops waiting", () =>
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
