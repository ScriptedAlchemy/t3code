// oxlint-disable effecttsgo/node-builtin-import -- Verifies the real native command transport cannot replay an uncertain Open touch.
import * as NodeModule from "node:module";
import * as NodeChildProcess from "node:child_process";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";
import { describe, vi } from "vite-plus/test";

import { APP_ID, SCHEME, DeviceError, makeDevice } from "./device.ts";
import { acceptIosOpenPrompt } from "./ios-open-prompt.ts";
import { openNativeClient } from "./session.ts";

const launch = {
  appId: APP_ID,
  url: `${SCHEME}://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A8081`,
};

const TITLE = "Open in “T3 Code Dev”?";
const alertJson = (message: string, items: ReadonlyArray<string>) =>
  JSON.stringify({ success: true, data: { message, items } });
const noAlertJson = JSON.stringify({
  success: true,
  data: {
    kind: "alertStatus",
    platform: "ios",
    action: "get",
    alert: null,
    status: "none",
    message: "No alert visible",
  },
});
const pageJson = () =>
  JSON.stringify({
    success: true,
    data: { nodes: [{ label: "Federated notes", enabled: true, hittable: true }] },
  });

const fixture = Effect.fn("device.iosLaunchFixture")(function* (
  transform: (reading: { message: string; items: ReadonlyArray<string> }) => {
    message: string;
    items: ReadonlyArray<string>;
  } = (reading) => reading,
  holdDismissal = false,
  pressFailure?: DeviceError,
) {
  const pressed = yield* Deferred.make<void>();
  const dismissed = yield* Deferred.make<void>();
  const state = { alertVisible: true, route: "Settings", openPresses: 0 };
  const alert = transform({ message: TITLE, items: ["Cancel", "Open"] });
  const nodes = Effect.sync(() =>
    state.alertVisible ? alertJson(alert.message, alert.items) : "",
  );
  const finishDismissal = Effect.sync(() => {
    state.alertVisible = false;
  }).pipe(Effect.andThen(Deferred.succeed(dismissed, undefined)));
  return {
    state,
    pressed,
    finishDismissal,
    nodes,
    nativeSettings: Effect.gen(function* () {
      if (state.alertVisible)
        return yield* new DeviceError({ message: "Federated notes is hidden by the OS alert." });
      return state.route;
    }),
    runOnce: (args: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        if (args[0] === "alert" && args[1] === "get")
          return state.alertVisible ? yield* nodes : noAlertJson;
        if (args[0] === "alert" && args[1] === "accept") {
          state.openPresses++;
          yield* Deferred.succeed(pressed, undefined);
          if (pressFailure) return yield* pressFailure;
          if (!holdDismissal) yield* finishDismissal;
          return JSON.stringify({ success: true, data: { message: "accepted" } });
        }
        if (args[0] === "snapshot") return pageJson();
        return yield* new DeviceError({ message: `Unexpected native action ${args.join(" ")}.` });
      }),
  };
});

it.effect(
  "recovers stalled Settings link reads and accepts Open once before checking the control",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const device = yield* fixture();
        const commands: string[] = [];
        const accepting = yield* acceptIosOpenPrompt(
          {
            runOnce: (args) => {
              commands.push(args.join(" "));
              if (commands.length <= 2)
                return Effect.sleep("30 seconds").pipe(
                  Effect.andThen(
                    Effect.fail(new DeviceError({ message: "agent-device ETIMEDOUT" })),
                  ),
                );
              return device.runOnce(args);
            },
          },
          { appId: APP_ID, url: `${SCHEME}://settings` },
          { label: "Federated notes", enabled: true },
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* TestClock.adjust("61 seconds");
        const observation = yield* Fiber.join(accepting);
        expect(commands.slice(0, 4)).toEqual([
          "alert get --json",
          "alert get --json",
          "alert get --json",
          "alert accept",
        ]);
        expect(commands.at(-1)).toBe("snapshot --json");
        expect(observation.decision).toBe("accepted");
        expect(observation.observations[0]).toEqual({ message: TITLE, items: ["Cancel", "Open"] });
        expect(yield* device.nativeSettings).toBe("Settings");
        expect(device.state.openPresses).toBe(1);
      }),
    ),
);

it.effect("does not let the real device transport replay Open after a pool response failure", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const executed: ReadonlyArray<string>[] = [];
      const acceptReply = yield* Deferred.make<() => void>();
      const execute = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const childProcess: typeof NodeChildProcess = NodeModule.createRequire(import.meta.url)(
            "node:child_process",
          );
          const spy = vi
            .spyOn(childProcess, "execFile")
            .mockImplementation((_file, args, _options, done) => {
              const command = args as ReadonlyArray<string>;
              executed.push(command);
              const reply = done as (
                error: NodeChildProcess.ExecFileException | null,
                stdout: string,
                stderr: string,
              ) => void;
              if (executed.length === 1) {
                reply(
                  Object.assign(new Error("Command failed"), {
                    killed: true,
                    signal: "SIGTERM" as const,
                    stderr: "Waiting for XCTest",
                  }),
                  "",
                  "Waiting for XCTest",
                );
              } else if (command[1] === "get") {
                reply(null, alertJson(TITLE, ["Cancel", "Open"]), "");
              } else {
                Deferred.doneUnsafe(
                  acceptReply,
                  Effect.succeed(() =>
                    reply(
                      Object.assign(new Error("Unknown result"), {
                        stderr: "Daemon request timed out",
                      }),
                      "",
                      "Daemon request timed out",
                    ),
                  ),
                );
              }
              return new NodeChildProcess.ChildProcess();
            });
          NodeModule.syncBuiltinESMExports();
          return spy;
        }),
        (spy) =>
          Effect.sync(() => {
            spy.mockRestore();
            NodeModule.syncBuiltinESMExports();
          }),
      );
      const transport = makeDevice({
        agentDevice: "agent-device-owned",
        targetArgs: ["--platform", "ios", "--udid", "owned-simulator"],
        metro: "http://127.0.0.1:8081",
        deviceName: "",
      });
      const accepting = yield* acceptIosOpenPrompt(transport, launch).pipe(
        Effect.flip,
        Effect.forkScoped({ startImmediately: true }),
      );
      const respond = yield* Deferred.await(acceptReply);
      expect(accepting.pollUnsafe()).toBeUndefined();
      respond();
      expect((yield* Fiber.join(accepting)).message).toContain("Daemon request timed out");
      expect(execute).toHaveBeenCalledTimes(3);
      expect(executed).toEqual([
        ["alert", "get", "--json", "--platform", "ios", "--udid", "owned-simulator"],
        ["alert", "get", "--json", "--platform", "ios", "--udid", "owned-simulator"],
        ["alert", "accept", "--platform", "ios", "--udid", "owned-simulator"],
      ]);
    }),
  ),
);

it.effect(
  "uncovers native Settings when its JS route is already ready behind the launch alert",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const device = yield* fixture();
        expect(device.state.route).toBe("Settings");
        expect((yield* device.nativeSettings.pipe(Effect.flip)).message).toContain("hidden");

        const accepting = yield* acceptIosOpenPrompt(device, launch).pipe(
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* Deferred.await(device.pressed);
        yield* TestClock.adjust("250 millis");
        const observation = yield* Fiber.join(accepting);
        expect(yield* device.nativeSettings).toBe("Settings");
        expect(observation).toMatchObject({ decision: "accepted", openRef: "Open" });
        expect(observation.nodes).toEqual({ message: TITLE, items: ["Cancel", "Open"] });
        expect(yield* acceptIosOpenPrompt(device, launch)).toMatchObject({ decision: "absent" });
        expect(device.state).toEqual({ alertVisible: false, route: "Settings", openPresses: 1 });
      }),
    ),
);

it.effect("refuses to continue while the accepted launch alert is still on screen", () =>
  Effect.gen(function* () {
    const device = yield* fixture(undefined, true);
    expect(yield* acceptIosOpenPrompt(device, launch).pipe(Effect.flip)).toMatchObject({
      message: "The accepted iOS launch alert is still on screen.",
    });
    expect(device.state.openPresses).toBe(1);
  }),
);

it.effect("preserves an unknown Open result without replaying the native press", () =>
  Effect.gen(function* () {
    const failure = new DeviceError({ message: "Open dispatched; native response ETIMEDOUT" });
    const device = yield* fixture(undefined, false, failure);
    expect(yield* acceptIosOpenPrompt(device, launch).pipe(Effect.flip)).toBe(failure);
    expect(device.state.openPresses).toBe(1);
  }),
);

it.effect.each([
  {
    name: "another app's launch alert",
    transform: (reading: { message: string; items: ReadonlyArray<string> }) => ({
      ...reading,
      message: "Open in “Another App”?",
    }),
  },
  {
    name: "an unrelated permission dialog",
    transform: (reading: { message: string; items: ReadonlyArray<string> }) => ({
      ...reading,
      message: "Allow access to your contacts?",
    }),
  },
  {
    name: "an unexpected third control",
    transform: (reading: { message: string; items: ReadonlyArray<string> }) => ({
      ...reading,
      items: ["Cancel", "Open", "Maybe"],
    }),
  },
  {
    name: "a relabelled Open control",
    transform: (reading: { message: string; items: ReadonlyArray<string> }) => ({
      ...reading,
      items: ["Cancel", "Open Anyway"],
    }),
  },
  {
    name: "a missing Cancel control",
    transform: (reading: { message: string; items: ReadonlyArray<string> }) => ({
      ...reading,
      items: ["Open"],
    }),
  },
])("does not accept $name", ({ transform }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const device = yield* fixture(transform);
      const accepting = yield* acceptIosOpenPrompt(device, launch).pipe(
        Effect.flip,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* TestClock.adjust("60 seconds");
      expect((yield* Fiber.join(accepting))._tag).toBe("DeviceError");
      expect(device.state).toEqual({ alertVisible: true, route: "Settings", openPresses: 0 });
    }),
  ),
);

it.effect.each([
  { ...launch, appId: "another.app" },
  { ...launch, url: "https://t3.codes/" },
])("requires an explicit T3 Code Dev launch %o", (requested) =>
  Effect.gen(function* () {
    const device = yield* fixture();
    expect((yield* acceptIosOpenPrompt(device, requested).pipe(Effect.flip)).message).toContain(
      "must target T3 Code Dev",
    );
    expect(device.state.openPresses).toBe(0);
  }),
);

const startupFixture = Effect.fn("device.nativeStartupFixture")(function* (
  native: Effect.Success<ReturnType<typeof fixture>>,
) {
  const diagnostics = "/native-startup";
  const files = new Map<string, string>();
  const fs = FileSystem.makeNoop({
    makeDirectory: () => Effect.void,
    writeFileString: (path, content) =>
      Effect.sync(() => {
        files.set(path, content);
      }),
    readFileString: (path) => Effect.sync(() => files.get(path) ?? "null"),
  });
  const probed = yield* Deferred.make<void>();
  const failure = new DeviceError({ message: "The simulator did not acknowledge the launch URL." });
  const state = {
    openFailure: failure as DeviceError | null,
    openCalls: 0,
    probeResult: "undefined" as unknown,
    inspectorFailure: null as DeviceError | null,
    afterAccept: undefined as (() => void) | undefined,
    nativeCommands: [] as ReadonlyArray<string>[],
  };
  const open = Effect.suspend(() => {
    state.openCalls++;
    return state.openFailure === null ? Effect.succeed("opened") : state.openFailure;
  });
  const observed: Parameters<typeof openNativeClient>[0]["observed"] = {
    openFailure: null,
    lastProbeFailure: null,
    lastProbeResult: null,
  };
  return {
    failure,
    state,
    observed,
    probed,
    prompt: (phase: string) =>
      fs.readFileString(`${diagnostics}/launch-prompt-${phase}.json`).pipe(Effect.map(JSON.parse)),
    run: (platform: "ios" | "android" = "ios") =>
      openNativeClient({
        platform,
        metro: "http://127.0.0.1:8081",
        launchUrl: launch.url,
        diagnostics,
        observed,
        device: {
          run: () => open,
          runOnce: (args) =>
            Effect.suspend(() => {
              if (args[0] === "open") return open;
              state.nativeCommands.push(args);
              return native.runOnce(args).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (args[0] === "alert" && args[1] === "accept") state.afterAccept?.();
                  }),
                ),
              );
            }),
          evaluate: (expression) =>
            Effect.gen(function* () {
              expect(expression).toBe("typeof __t3Behavior");
              yield* Deferred.succeed(probed, undefined);
              if (state.inspectorFailure !== null) return yield* state.inspectorFailure;
              return state.probeResult;
            }),
        },
      }).pipe(Effect.provideService(FileSystem.FileSystem, fs)),
  };
});

describe("native startup after an uncertain open", () => {
  it.effect("accepts the observed prompt once and still waits for the new app's probe", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const native = yield* fixture();
        const startup = yield* startupFixture(native);
        startup.state.openFailure = new DeviceError({
          message: "The Simulator has not completed the launch URL. May have reached the device.",
        });
        startup.state.probeResult = "object";
        startup.state.afterAccept = () => {
          startup.state.probeResult = "undefined";
        };
        const opening = yield* startup.run().pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(native.pressed);
        yield* TestClock.adjust("250 millis");
        yield* Deferred.await(startup.probed);
        expect(opening.pollUnsafe()).toBeUndefined();
        expect(native.state.openPresses).toBe(1);
        startup.state.probeResult = "object";
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(opening);
        expect(startup.state.openCalls).toBe(1);
        expect(startup.observed.openFailure).toBe(startup.state.openFailure);
        expect(startup.observed.lastProbeResult).toBe("object");
        expect(yield* startup.prompt("open-failed")).toMatchObject({ decision: "accepted" });
        expect(yield* startup.prompt("ready")).toMatchObject({ decision: "absent" });
        expect(native.state.openPresses).toBe(1);
      }),
    ),
  );

  it.effect.each(["absent probe", "wrong inspector target"] as const)(
    "preserves the open failure without a prompt when the inspector reports %s",
    (condition) =>
      Effect.scoped(
        Effect.gen(function* () {
          const native = yield* fixture();
          native.state.alertVisible = false;
          const startup = yield* startupFixture(native);
          if (condition === "wrong inspector target")
            startup.state.inspectorFailure = new DeviceError({
              message: "No app on the owned simulator is attached to this Metro.",
            });
          const opening = yield* startup
            .run()
            .pipe(Effect.flip, Effect.forkScoped({ startImmediately: true }));
          yield* Deferred.await(startup.probed);
          yield* TestClock.adjust("4 minutes");
          const error = yield* Fiber.join(opening);
          expect(error.message).toContain("The probe never loaded");
          expect(error.message).toContain(startup.failure.message);
          expect(error).toMatchObject({ cause: { open: startup.failure } });
          expect(startup.observed.lastProbeResult).toBe(
            condition === "absent probe" ? "undefined" : "",
          );
          if (condition === "wrong inspector target")
            expect(startup.observed.lastProbeFailure).toContain("owned simulator");
          expect(native.state.openPresses).toBe(0);
        }),
      ),
  );

  it.effect.each(["unexpected alert", "uncertain accept"] as const)(
    "retains both failures without replaying an %s",
    (condition) =>
      Effect.scoped(
        Effect.gen(function* () {
          const native = yield* fixture(
            condition === "unexpected alert"
              ? (reading) => ({ ...reading, message: "Allow access to contacts?" })
              : undefined,
            false,
            condition === "uncertain accept"
              ? new DeviceError({ message: "Open dispatched; response unavailable. ETIMEDOUT" })
              : undefined,
          );
          const startup = yield* startupFixture(native);
          const error = yield* startup.run().pipe(Effect.flip);
          expect(error.message).toContain(startup.failure.message);
          expect(error.message).toContain(
            condition === "unexpected alert" ? "unexpected iOS alert" : "response unavailable",
          );
          expect(startup.state.openCalls).toBe(1);
          expect(native.state.openPresses).toBe(condition === "unexpected alert" ? 0 : 1);
          expect(startup.observed.lastProbeResult).toBeNull();
        }),
      ),
  );

  it.effect.each(["open-failed", "loading", "ready"] as const)(
    "checks the owned probe and requires a fresh alert read after stalled %s reads",
    (phase) =>
      Effect.scoped(
        Effect.gen(function* () {
          const native = yield* fixture();
          native.state.alertVisible = false;
          let reads = 0;
          const skip = phase === "open-failed" ? 0 : 1;
          const startup = yield* startupFixture({
            ...native,
            runOnce: (args) => {
              if (args[1] === "get" && ++reads > skip && reads <= skip + 2)
                return Effect.sleep("30 seconds").pipe(
                  Effect.andThen(
                    Effect.fail(new DeviceError({ message: "agent-device ETIMEDOUT" })),
                  ),
                );
              return native.runOnce(args);
            },
          });
          if (phase === "ready") startup.state.probeResult = "object";
          const opening = yield* startup.run().pipe(Effect.forkScoped({ startImmediately: true }));
          startup.state.probeResult = "object";
          yield* TestClock.adjust("65 seconds");
          yield* Fiber.join(opening);
          expect(startup.state.openCalls).toBe(1);
          expect(native.state.openPresses).toBe(0);
          expect(startup.observed.lastProbeResult).toBe("object");
          expect(reads).toBe(skip + 3);
          if (phase !== "ready")
            expect(yield* startup.prompt(phase === "loading" ? "loading-0" : phase)).toBeNull();
          expect(yield* startup.prompt("ready")).toMatchObject({ decision: "absent" });
        }),
      ),
  );

  it.effect.each([0, 2])(
    "declines a repeated launch alert after %i final read timeouts",
    (timeouts) =>
      Effect.scoped(
        Effect.gen(function* () {
          const native = yield* fixture();
          const openFailedReads = 3;
          const reappearsOn = openFailedReads + timeouts + 1;
          let reads = 0;
          const startup = yield* startupFixture({
            ...native,
            runOnce: (args) =>
              Effect.gen(function* () {
                if (args[0] === "alert" && args[1] === "get") {
                  reads++;
                  if (reads > openFailedReads && reads < reappearsOn) {
                    yield* Effect.sleep("30 seconds");
                    return yield* new DeviceError({ message: "agent-device ETIMEDOUT" });
                  }
                  if (reads === reappearsOn) native.state.alertVisible = true;
                }
                return yield* native.runOnce(args);
              }),
          });
          startup.state.probeResult = "object";
          const opening = yield* startup
            .run()
            .pipe(Effect.result, Effect.forkScoped({ startImmediately: true }));
          yield* TestClock.adjust("61 seconds");
          const result = yield* Fiber.join(opening);
          expect(startup.state.openCalls).toBe(1);
          expect({ result: result._tag, openPresses: native.state.openPresses }).toEqual({
            result: "Failure",
            openPresses: 1,
          });
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: { cause: { readiness: { message: expect.stringContaining("reappeared") } } },
          });
          expect(yield* startup.prompt("open-failed")).toMatchObject({ decision: "accepted" });
          expect(startup.observed.lastProbeResult).toBe("object");
          expect(reads).toBe(reappearsOn);
        }),
      ),
  );

  it.effect("never accepts a ready probe alone if XCTest stays unreachable", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const native = yield* fixture();
        const startup = yield* startupFixture({
          ...native,
          runOnce: () => Effect.fail(new DeviceError({ message: "agent-device ETIMEDOUT" })),
        });
        startup.state.probeResult = "object";
        const error = yield* startup.run().pipe(Effect.flip);
        expect(error.message).toContain("ETIMEDOUT");
        expect(startup.observed.lastProbeResult).toBe("object");
        expect(startup.state.openCalls).toBe(1);
        expect(native.state.openPresses).toBe(0);
      }),
    ),
  );

  it.effect("checks the native prompt even when an acknowledged launch's probe is ready", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const native = yield* fixture();
        const startup = yield* startupFixture(native);
        startup.state.openFailure = null;
        startup.state.probeResult = "object";
        const opening = yield* startup.run().pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(native.pressed);
        yield* TestClock.adjust("250 millis");
        yield* Fiber.join(opening);
        expect(native.state.openPresses).toBe(1);
        expect(yield* startup.prompt("ready")).toMatchObject({ decision: "accepted" });
      }),
    ),
  );

  it.effect("retries an iOS open only when the runner confirms it was not dispatched", () =>
    Effect.gen(function* () {
      const native = yield* fixture();
      native.state.alertVisible = false;
      const startup = yield* startupFixture(native);
      startup.state.openFailure = new DeviceError({
        message: "Worker unavailable. Not dispatched.",
      });
      startup.state.probeResult = "object";
      expect(yield* startup.run().pipe(Effect.flip)).toBe(startup.state.openFailure);
      expect(startup.state.openCalls).toBe(3);
      expect(startup.observed.lastProbeResult).toBeNull();
      expect(startup.state.nativeCommands).toEqual([]);
    }),
  );

  it.effect("keeps Android open failure fatal without inspecting iOS alerts", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const native = yield* fixture();
        const startup = yield* startupFixture(native);
        expect(yield* startup.run("android").pipe(Effect.flip)).toBe(startup.failure);
        expect(startup.state.openCalls).toBe(3);
        expect(startup.state.nativeCommands).toEqual([]);
        expect(startup.observed.lastProbeResult).toBeNull();
      }),
    ),
  );
});

it.effect.each(["spawnSync agent-device ETIMEDOUT", "MAIN_THREAD_TIMEOUT"])(
  "recovers a slow read within the original launch deadline after %s",
  (message) =>
    Effect.scoped(
      Effect.gen(function* () {
        const native = yield* fixture();
        const reads: number[] = [];
        const device = {
          runOnce: (args: ReadonlyArray<string>, timeoutMs = 90_000) =>
            Effect.gen(function* () {
              if (args[1] === "get") {
                reads.push(timeoutMs);
                if (reads.length === 1) {
                  yield* Effect.sleep(timeoutMs);
                  return yield* new DeviceError({ message });
                }
              }
              return yield* native.runOnce(args);
            }),
        };
        const action = yield* acceptIosOpenPrompt(device, launch).pipe(
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* TestClock.adjust("60 seconds");
        expect((yield* Fiber.join(action)).decision).toBe("accepted");
        expect(reads.slice(0, 2)).toEqual([30_000, 30_000]);
        expect(native.state.openPresses).toBe(1);
      }),
    ),
);

it.effect("fails closed after one fresh inspection if XCTest stays unreadable", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const calls: string[] = [];
      const device = {
        runOnce: (args: ReadonlyArray<string>, timeoutMs = 90_000) =>
          Effect.gen(function* () {
            calls.push(args.join(" "));
            yield* Effect.sleep(timeoutMs);
            return yield* new DeviceError({ message: "spawnSync agent-device ETIMEDOUT" });
          }),
      };
      const action = yield* acceptIosOpenPrompt(device, launch).pipe(
        Effect.flip,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* TestClock.adjust("120 seconds");
      expect((yield* Fiber.join(action)).message).toMatch(/ETIMEDOUT|60 seconds/);
      expect(calls).toEqual(Array(4).fill("alert get --json"));
    }),
  ),
);
