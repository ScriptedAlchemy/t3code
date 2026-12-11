// @effect-diagnostics nodeBuiltinImport:off - Verifies the real native command transport cannot replay an uncertain Open touch.
import * as NodeChildProcess from "node:child_process";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { APP_ID, SCHEME, DeviceError, makeDevice } from "./device.ts";
import { acceptIosOpenPrompt } from "./ios-open-prompt.ts";

vi.mock("node:child_process", { spy: true });

const launch = {
  appId: APP_ID,
  url: `${SCHEME}://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A8081`,
};

const TITLE = "Open in “T3 Code Dev”?";
const alertJson = (message: string, items: ReadonlyArray<string>) =>
  JSON.stringify({ success: true, data: { message, items } });
const ALERT_NOT_FOUND = new DeviceError({
  message: "agent-device alert get --json failed: ALERT_NOT_FOUND alert not found",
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
          return state.alertVisible ? yield* nodes : yield* ALERT_NOT_FOUND;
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

it.effect("accepts the launch alert before the intended native Settings control", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const device = yield* fixture();
      const accepting = yield* acceptIosOpenPrompt(device, launch, {
        label: "Federated notes",
        enabled: true,
      }).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(device.pressed);
      yield* TestClock.adjust("250 millis");
      const observation = yield* Fiber.join(accepting);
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
      const execute = yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(NodeChildProcess, "execFileSync").mockImplementation((_file, args) => {
            executed.push(args as ReadonlyArray<string>);
            throw Object.assign(new Error("Unknown result"), {
              stderr: "Daemon request timed out",
            });
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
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
      yield* TestClock.adjust("25 seconds");
      expect((yield* Fiber.join(accepting)).message).toContain("Daemon request timed out");
      expect(execute).toHaveBeenCalledTimes(1);
      expect(executed).toEqual([
        ["alert", "get", "--json", "--platform", "ios", "--udid", "owned-simulator"],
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
    const failure = new DeviceError({ message: "Open dispatched; native response unavailable." });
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
