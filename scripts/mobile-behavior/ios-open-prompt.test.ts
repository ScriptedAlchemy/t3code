// oxlint-disable effecttsgo/node-builtin-import -- Exercises the subprocess transport with an owned fixture.
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { APP_ID, SCHEME, DeviceError, makeDevice, type AxNode } from "./device.ts";
import {
  acceptIosLinkPrompt,
  acceptIosOpenPrompt,
  IOS_LAUNCH_READ_TIMEOUT,
} from "./ios-open-prompt.ts";
import { openNativeClient } from "./session.ts";

const launch = {
  appId: APP_ID,
  url: `${SCHEME}://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A8081`,
};

const fixture = Effect.fn("device.iosLaunchFixture")(function* (
  transform: (nodes: AxNode[]) => AxNode[] = (nodes) => nodes,
  holdDismissal = false,
  pressFailure?: DeviceError,
) {
  const pressed = yield* Deferred.make<void>();
  const dismissed = yield* Deferred.make<void>();
  const state = { alertVisible: true, route: "Settings", openPresses: 0 };
  const alert = transform([
    {
      index: 0,
      ref: "e1",
      type: "Alert",
      kind: "alert",
      label: "Open in “T3 Code Dev”?",
      enabled: true,
      hittable: false,
    },
    {
      index: 1,
      parentIndex: 0,
      ref: "e2",
      type: "Button",
      kind: "button",
      label: "Cancel",
      enabled: true,
      hittable: true,
    },
    {
      index: 2,
      parentIndex: 0,
      ref: "e3",
      type: "Button",
      kind: "button",
      label: "Open",
      enabled: true,
      hittable: true,
    },
    {
      index: 3,
      parentIndex: 0,
      ref: "e4",
      type: "StaticText",
      label: "Open in “T3 Code Dev”?",
      enabled: true,
      hittable: false,
    },
  ]);
  const page: AxNode[] = [{ label: "Federated notes", enabled: true, hittable: true }];
  const nodes = Effect.sync(() => (state.alertVisible ? alert : page));
  const finishDismissal = Effect.sync(() => {
    state.alertVisible = false;
  }).pipe(Effect.andThen(Deferred.succeed(dismissed, undefined)));
  return {
    state,
    pressed,
    finishDismissal,
    nodes,
    snapshotOnce: () => nodes,
    nativeSettings: Effect.gen(function* () {
      if (!(yield* nodes).some((node) => node.label === "Federated notes" && node.enabled))
        return yield* new DeviceError({ message: "Federated notes is hidden by the OS alert." });
      return state.route;
    }),
    runOnce: (args: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        if (args[0] === "wait") return yield* Deferred.await(dismissed).pipe(Effect.as(""));
        if (args[0] !== "press" || args[1] !== "@e3")
          return yield* new DeviceError({ message: `Unexpected native action ${args.join(" ")}.` });
        state.openPresses++;
        yield* Deferred.succeed(pressed, undefined);
        if (pressFailure) return yield* pressFailure;
        if (!holdDismissal) yield* finishDismissal;
        return "";
      }),
  };
});

const openAlert = (data: unknown) => JSON.stringify({ success: true, data });
const launchAlert = openAlert({
  message: "Open in “T3 Code Dev”?",
  items: ["Cancel", "Open"],
  launchConfirmationPrompt: true,
});

/** The home screen before the app's first launch: no app tree, only the alert command answers. */
const homeScreen = (input: {
  readonly alert: string;
  readonly accept?: Effect.Effect<string, DeviceError>;
  readonly runsAfterMillis?: number;
}) => {
  const actions: string[] = [];
  let startsAt = Infinity;
  return {
    actions,
    snapshotOnce: () =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          now >= startsAt
            ? Effect.succeed<AxNode[]>([
                { label: "Federated notes", enabled: true, hittable: true },
              ])
            : Effect.fail(new DeviceError({ message: "snapshot failed: APP_NOT_RUNNING" })),
        ),
      ),
    runOnce: (args: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        actions.push(args.join(" "));
        if (args[1] !== "accept") return input.alert;
        startsAt = (yield* Clock.currentTimeMillis) + (input.runsAfterMillis ?? Infinity);
        return yield* input.accept ?? Effect.succeed("");
      }),
  };
};

it.effect("accepts the launch alert before the app runs, then waits for the app to open", () =>
  Effect.gen(function* () {
    const device = homeScreen({ alert: launchAlert, runsAfterMillis: 5_000 });
    const accepting = yield* acceptIosOpenPrompt(device, launch, {
      label: "Federated notes",
      enabled: true,
    }).pipe(Effect.forkScoped({ startImmediately: true }));
    yield* TestClock.adjust("4 seconds");
    expect(accepting.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("2 seconds");
    expect(yield* Fiber.join(accepting)).toMatchObject({
      decision: "accepted",
      nodes: [{ label: "Federated notes" }],
    });
    expect(device.actions).toEqual(["alert get --json", "alert accept"]);
  }),
);

it.effect("fails without accepting again when the app never opens after the alert", () =>
  Effect.gen(function* () {
    const device = homeScreen({ alert: launchAlert });
    const accepting = yield* acceptIosOpenPrompt(device, launch).pipe(
      Effect.flip,
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* TestClock.adjust("60 seconds");
    const error = yield* Fiber.join(accepting);
    expect(error.message).toContain("was not ready within 60 seconds");
    expect(error.nativeCode).toBeUndefined();
    expect(device.actions).toEqual(["alert get --json", "alert accept"]);
  }),
);

it.effect("preserves an unknown accept result without accepting again", () =>
  Effect.gen(function* () {
    const failure = new DeviceError({ message: "agent-device alert accept failed: ETIMEDOUT" });
    const device = homeScreen({ alert: launchAlert, accept: Effect.fail(failure) });
    expect(yield* acceptIosOpenPrompt(device, launch).pipe(Effect.flip)).toBe(failure);
    expect(device.actions).toEqual(["alert get --json", "alert accept"]);
  }),
);

it.effect.each([
  { name: "text that is not JSON", alert: "Open in “T3 Code Dev”?" },
  { name: "a null reply", alert: "null" },
  { name: "no alert", alert: openAlert({ kind: "alertStatus", alert: null, status: "none" }) },
  {
    name: "buttons that are not a list",
    alert: openAlert({ message: "Open in “T3 Code Dev”?", items: 2 }),
  },
])("does not accept $name while the app is not running", ({ alert }) =>
  Effect.gen(function* () {
    const device = homeScreen({ alert });
    const accepting = yield* acceptIosOpenPrompt(device, launch).pipe(
      Effect.flip,
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* TestClock.adjust("60 seconds");
    expect(yield* Fiber.join(accepting)).toMatchObject({ nativeCode: IOS_LAUNCH_READ_TIMEOUT });
    expect(new Set(device.actions)).toEqual(new Set(["alert get --json"]));
  }),
);

/** The home screen answers `alerts` in turn, one per read, then the app runs. */
const alertsThenApp = (alerts: ReadonlyArray<unknown>) => {
  const actions: string[] = [];
  let answered = 0;
  return {
    actions,
    snapshotOnce: () =>
      answered < alerts.length
        ? Effect.fail(new DeviceError({ message: "snapshot failed: APP_NOT_RUNNING" }))
        : Effect.succeed<AxNode[]>([{ label: "Federated notes", enabled: true, hittable: true }]),
    runOnce: (args: ReadonlyArray<string>) =>
      Effect.sync(() => {
        actions.push(args.join(" "));
        return args[1] === "get" ? openAlert(alerts[answered++]) : "";
      }),
  };
};

it.effect.each([
  { message: "Allow “T3 Code Dev” to find devices on local networks?", items: ["Deny", "Allow"] },
  { message: "Open in “Other”?", items: ["Cancel", "Open"] },
  { message: "Open in “T3 Code Dev”?", items: ["Cancel", "Open", "Always"] },
  { message: "Open in “T3 Code Dev”?", items: ["Open", "Open"] },
  { message: "Alert", items: ["OK"] },
])("fails naming the alert $message $items seen once before the app runs", (alert) =>
  Effect.gen(function* () {
    const device = alertsThenApp([alert]);
    // Without `flip`, a check that passes would not say what it returned.
    const result = yield* acceptIosLinkPrompt(device, launch).pipe(
      Effect.match({ onSuccess: ({ decision }) => decision, onFailure: (error) => error.message }),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(result)).toContain(`unexpected iOS alert`);
    expect(yield* Fiber.join(result)).toContain(`"${alert.message}"`);
    expect(device.actions).toEqual(["alert get --json"]);
  }),
);

it.effect("accepts the prompt once it has finished appearing before the app runs", () =>
  Effect.gen(function* () {
    const items = ["Cancel", "Open"];
    const device = alertsThenApp([
      { message: "Alert", items },
      { message: "Open in “T3 Code Dev”?", items: ["Cancel"] },
      { message: "Open in “T3 Code Dev”?", items },
    ]);
    const accepting = yield* acceptIosLinkPrompt(device, launch).pipe(
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(accepting)).toMatchObject({ decision: "accepted" });
    expect(device.actions.filter((action) => action === "alert accept")).toHaveLength(1);
  }),
);

it.effect("counts an unfinished prompt as read, so a link gets no second window", () =>
  Effect.gen(function* () {
    const device = homeScreen({
      alert: openAlert({ message: "Open in “T3 Code Dev”?", items: ["Open"] }),
    });
    const following = yield* acceptIosLinkPrompt(device, launch).pipe(
      Effect.flip,
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* TestClock.adjust("60 seconds");
    expect(following.pollUnsafe()).toBeDefined();
    const error = yield* Fiber.join(following);
    expect(error.message).toContain("was not ready within 60 seconds");
    expect(error.nativeCode).toBeUndefined();
    expect(new Set(device.actions)).toEqual(new Set(["alert get --json"]));
  }),
);

it.effect("does not press Open again when the accepted prompt reappears", () =>
  Effect.gen(function* () {
    const device = yield* fixture();
    let reads = 0;
    const accepting = yield* acceptIosLinkPrompt(
      {
        ...device,
        snapshotOnce: () => {
          device.state.alertVisible = ++reads <= 2;
          return device.nodes;
        },
      },
      launch,
    ).pipe(
      Effect.match({ onSuccess: ({ decision }) => decision, onFailure: (error) => error.message }),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(accepting)).toContain("reappeared; Open will not be replayed");
    expect(device.state.openPresses).toBe(1);
  }),
);

it.effect("waits for a delayed launch alert before the intended native Settings control", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const device = yield* fixture();
      const observed = yield* Deferred.make<void>();
      let presentation: "absent" | "partial" | "ready" = "absent";
      const waiting = yield* acceptIosOpenPrompt(
        {
          ...device,
          snapshotOnce: () =>
            (presentation === "absent"
              ? Effect.succeed([])
              : device.nodes.pipe(
                  Effect.map((nodes) =>
                    presentation === "partial"
                      ? nodes.map((node) =>
                          node.label === "Open" ? { ...node, hittable: false } : node,
                        )
                      : nodes,
                  ),
                )
            ).pipe(Effect.tap(() => Deferred.succeed(observed, undefined))),
        },
        launch,
        { label: "Federated notes", enabled: true },
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(observed);
      expect(waiting.pollUnsafe()).toBeUndefined();
      presentation = "partial";
      yield* TestClock.adjust("250 millis");
      expect(waiting.pollUnsafe()).toBeUndefined();
      expect(device.state.openPresses).toBe(0);
      presentation = "ready";
      yield* TestClock.adjust("500 millis");
      const observation = yield* Fiber.join(waiting);
      expect(observation.decision).toBe("accepted");
      expect(observation.observations[0]).toEqual([]);
      expect(yield* device.nativeSettings).toBe("Settings");
      expect(device.state.openPresses).toBe(1);
    }),
  ),
);

it.effect("does not let the real device transport replay Open after a pool response failure", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixtureDevice = yield* fixture();
      const executed: ReadonlyArray<string>[] = [];
      const execute = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const childProcess: typeof NodeChildProcess = NodeModule.createRequire(import.meta.url)(
            "node:child_process",
          );
          const spy = vi
            .spyOn(childProcess, "execFile")
            .mockImplementation((_file, args, _options, callback) => {
              executed.push(args as ReadonlyArray<string>);
              const error = Object.assign(new Error("Unknown result"), {
                stderr: "Daemon request timed out",
              });
              (callback as (error: Error, stdout: string, stderr: string) => void)(
                error,
                "",
                error.stderr,
              );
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
      const accepting = yield* acceptIosOpenPrompt(
        { ...transport, snapshotOnce: fixtureDevice.snapshotOnce },
        launch,
      ).pipe(Effect.flip, Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust("25 seconds");
      expect((yield* Fiber.join(accepting)).message).toContain("Daemon request timed out");
      expect(execute).toHaveBeenCalledTimes(1);
      expect(executed).toEqual([
        ["press", "@e3", "--platform", "ios", "--udid", "owned-simulator"],
      ]);
    }),
  ),
);

it.effect(
  "uncovers native Settings when its JS route is already ready behind the launch alert",
  () =>
    Effect.gen(function* () {
      const device = yield* fixture();
      expect(device.state.route).toBe("Settings");
      expect((yield* device.nativeSettings.pipe(Effect.flip)).message).toContain("hidden");

      const accepting = yield* acceptIosOpenPrompt(device, launch).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* TestClock.adjust("250 millis");
      const observation = yield* Fiber.join(accepting);
      expect(yield* device.nativeSettings).toBe("Settings");
      expect(observation).toMatchObject({ decision: "accepted", openRef: "e3" });
      expect(observation.nodes).toContainEqual(
        expect.objectContaining({ type: "Alert", label: "Open in “T3 Code Dev”?" }),
      );
      expect(yield* acceptIosOpenPrompt(device, launch)).toMatchObject({ decision: "absent" });
      expect(device.state).toEqual({ alertVisible: false, route: "Settings", openPresses: 1 });
    }),
);

it.effect("awaits disappearance of the exact launch alert before allowing native interaction", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const device = yield* fixture(undefined, true);
      const opening = yield* acceptIosOpenPrompt(device, launch).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Deferred.await(device.pressed);
      expect(opening.pollUnsafe()).toBeUndefined();
      expect(device.state.alertVisible).toBe(true);
      yield* device.finishDismissal;
      yield* TestClock.adjust("250 millis");
      expect(yield* Fiber.join(opening)).toMatchObject({ decision: "accepted" });
      expect(yield* device.nativeSettings).toBe("Settings");
      expect(device.state.openPresses).toBe(1);
    }),
  ),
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
    transform: (nodes: AxNode[]) =>
      nodes.map((node) =>
        node.type === "Alert" ? { ...node, label: "Open in “Another App”?" } : node,
      ),
  },
  {
    name: "an unrelated permission dialog",
    transform: (nodes: AxNode[]) =>
      nodes.map((node) =>
        node.type === "Alert" ? { ...node, label: "Allow access to your contacts?" } : node,
      ),
  },
  {
    name: "ambiguous alerts",
    transform: (nodes: AxNode[]) => [...nodes, { ...nodes[0]!, index: 4, ref: "e5" }],
  },
  {
    name: "an Open control outside the expected alert",
    transform: (nodes: AxNode[]) =>
      nodes.map((node) => (node.label === "Open" ? { ...node, parentIndex: 10 } : node)),
  },
  {
    name: "a disabled Open control",
    transform: (nodes: AxNode[]) =>
      nodes.map((node) => (node.label === "Open" ? { ...node, enabled: false } : node)),
  },
  {
    name: "a hidden Open control",
    transform: (nodes: AxNode[]) =>
      nodes.map((node) => (node.label === "Open" ? { ...node, hittable: false } : node)),
  },
  {
    name: "ambiguous Open controls",
    transform: (nodes: AxNode[]) => [...nodes, { ...nodes[2]!, index: 4, ref: "e5" }],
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

const stalledRead = (args: string) =>
  new DeviceError({ message: `agent-device ${args} failed: no response ETIMEDOUT` });

it.effect("reads the screen again after stalled reads before anything is pressed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const device = yield* fixture();
      device.state.alertVisible = false;
      const limits: number[] = [];
      const failures = [
        stalledRead("snapshot --json"),
        new DeviceError({ message: "agent-device snapshot --json failed: MAIN_THREAD_TIMEOUT" }),
      ];
      const accepting = yield* acceptIosOpenPrompt(
        {
          ...device,
          snapshotOnce: (timeoutMs) => {
            limits.push(timeoutMs);
            const failure = failures.shift();
            return failure
              ? Effect.sleep(timeoutMs).pipe(Effect.andThen(Effect.fail(failure)))
              : device.nodes;
          },
        },
        launch,
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust("41 seconds");
      expect(yield* Fiber.join(accepting)).toMatchObject({ decision: "absent" });
      // Each read is capped at 20 seconds and at what remains of the 60-second window.
      expect(limits).toEqual([20_000, 20_000, 19_500]);
      expect(device.state.openPresses).toBe(0);
    }),
  ),
);

it.effect.each([
  { name: "without a target", target: undefined },
  { name: "with a target", target: { label: "Federated notes", enabled: true } },
])("fails when another alert replaces the accepted prompt, $name", ({ target }) =>
  Effect.gen(function* () {
    const device = yield* fixture();
    const permission: AxNode[] = [
      { index: 0, type: "Alert", label: "Allow access to your local network?", enabled: true },
    ];
    const accepting = yield* acceptIosOpenPrompt(
      {
        ...device,
        snapshotOnce: () =>
          device.nodes.pipe(
            Effect.map((nodes) => (device.state.openPresses === 0 ? nodes : permission)),
          ),
      },
      launch,
      target,
    ).pipe(Effect.flip, Effect.forkScoped({ startImmediately: true }));
    yield* TestClock.adjust("250 millis");
    expect((yield* Fiber.join(accepting)).message).toContain("An unexpected iOS alert");
    expect(device.state.openPresses).toBe(1);
  }),
);

it.effect("reads again after a stalled read that follows Open, without pressing again", () =>
  Effect.gen(function* () {
    const device = yield* fixture();
    let reads = 0;
    const accepting = yield* acceptIosOpenPrompt(
      {
        ...device,
        snapshotOnce: (timeoutMs) =>
          ++reads === 2
            ? Effect.sleep(timeoutMs).pipe(Effect.andThen(Effect.fail(stalledRead("snapshot"))))
            : device.nodes,
      },
      launch,
    ).pipe(Effect.forkScoped({ startImmediately: true }));
    yield* TestClock.adjust("20 seconds");
    expect(accepting.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(accepting)).toMatchObject({ decision: "accepted" });
    expect(reads).toBe(3);
    expect(device.state.openPresses).toBe(1);
  }),
);

it.effect("is never ready when every read after Open stalls, and does not press again", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const device = yield* fixture();
      let reads = 0;
      const accepting = yield* acceptIosOpenPrompt(
        {
          ...device,
          snapshotOnce: () =>
            reads++ === 0 ? device.nodes : Effect.fail(stalledRead("snapshot --json")),
        },
        launch,
      ).pipe(Effect.flip, Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust("60 seconds");
      const error = yield* Fiber.join(accepting);
      expect(error.message).toContain("was not ready within 60 seconds");
      expect(error.nativeCode).toBeUndefined();
      expect(reads).toBeGreaterThan(2);
      expect(device.state.openPresses).toBe(1);
    }),
  ),
);

/** Follows one link: each read may stall for its whole limit, and Open may be pressed. */
const followLink = Effect.fn(function* (
  read: (count: number, openPresses: number) => "stall" | "prompt" | "page",
  pressFailure?: DeviceError,
) {
  const device = yield* fixture(undefined, false, pressFailure);
  let reads = 0;
  const following = yield* acceptIosLinkPrompt(
    {
      ...device,
      snapshotOnce: (timeoutMs) => {
        const screen = read(++reads, device.state.openPresses);
        device.state.alertVisible = screen === "prompt";
        return screen === "stall"
          ? Effect.sleep(timeoutMs).pipe(Effect.andThen(Effect.fail(stalledRead("snapshot"))))
          : device.nodes;
      },
    },
    launch,
    { label: "Federated notes", enabled: true },
  ).pipe(
    Effect.match({ onSuccess: ({ decision }) => decision, onFailure: (error) => error }),
    Effect.forkScoped({ startImmediately: true }),
  );
  return { device, following, reads: () => reads };
});

it.effect("gives a link one more window when the first read nothing and pressed nothing", () =>
  Effect.gen(function* () {
    const link = yield* followLink((count, presses) =>
      count <= 3 ? "stall" : presses === 0 ? "prompt" : "page",
    );
    yield* TestClock.adjust("59 seconds");
    expect(link.following.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("2 seconds");
    expect(yield* Fiber.join(link.following)).toBe("accepted");
    expect(link.device.state.openPresses).toBe(1);
  }),
);

it.effect("fails a link after a second window that reads nothing", () =>
  Effect.gen(function* () {
    const link = yield* followLink(() => "stall");
    yield* TestClock.adjust("119 seconds");
    expect(link.following.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(link.following)).toMatchObject({
      nativeCode: IOS_LAUNCH_READ_TIMEOUT,
    });
    const reads = link.reads();
    yield* TestClock.adjust("2 minutes");
    expect(link.reads()).toBe(reads);
    expect(link.device.state.openPresses).toBe(0);
  }),
);

it.effect.each([
  {
    name: "a screen was read",
    read: (count: number) => (count === 1 ? "prompt-hidden" : "stall"),
    presses: 0,
  },
  {
    name: "Open was pressed",
    read: (count: number) => (count === 1 ? "prompt" : "stall"),
    presses: 1,
  },
])("does not give a link a second window once $name", ({ read, presses }) =>
  Effect.gen(function* () {
    let windowEnded = false;
    const device = yield* fixture(
      presses === 0
        ? (nodes) =>
            nodes.map((node) => (node.label === "Open" ? { ...node, hittable: false } : node))
        : undefined,
    );
    let reads = 0;
    const following = yield* acceptIosLinkPrompt(
      {
        ...device,
        snapshotOnce: (timeoutMs) => {
          expect(windowEnded).toBe(false);
          return read(++reads) === "stall"
            ? Effect.sleep(timeoutMs).pipe(Effect.andThen(Effect.fail(stalledRead("snapshot"))))
            : device.nodes;
        },
      },
      launch,
    ).pipe(Effect.flip, Effect.forkScoped({ startImmediately: true }));
    yield* TestClock.adjust("60 seconds");
    windowEnded = true;
    const error = yield* Fiber.join(following);
    expect(error.message).toContain("was not ready within 60 seconds");
    expect(error.nativeCode).toBeUndefined();
    expect(device.state.openPresses).toBe(presses);
  }),
);

it.effect("does not repeat a link whose Open press has an unknown result", () =>
  Effect.gen(function* () {
    const failure = new DeviceError({ message: "Open dispatched; native response unavailable." });
    const link = yield* followLink(() => "prompt", failure);
    expect(yield* Fiber.join(link.following)).toBe(failure);
    expect(link.device.state.openPresses).toBe(1);
  }),
);

it.layer(NodeServices.layer)("native client launch", (it) => {
  it.effect.each([
    { phase: "open-failed", readsStallUntil: 60_000, fails: false },
    { phase: "loading", readsStallUntil: 60_000, fails: false },
    { phase: "ready", readsStallUntil: 60_000, fails: false },
    { phase: "ready", readsStallUntil: Infinity, fails: true },
  ] as const)(
    "survives a launch window with no screen read in the $phase phase (fails: $fails)",
    ({ phase, readsStallUntil, fails }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const diagnostics = yield* fs.makeTempDirectoryScoped();
          const start = yield* Clock.currentTimeMillis;
          const calls = { open: 0, press: 0, reads: 0 };
          const page: AxNode[] = [{ label: "Settings", enabled: true, hittable: true }];
          const device = {
            run: () => Effect.fail(new DeviceError({ message: "Android only." })),
            runOnce: (args: ReadonlyArray<string>) => {
              if (args[0] === "open") {
                calls.open++;
                return phase === "open-failed"
                  ? Effect.fail(new DeviceError({ message: "Launch acknowledgement lost." }))
                  : Effect.succeed("");
              }
              calls.press++;
              return Effect.fail(new DeviceError({ message: `Unexpected ${args.join(" ")}.` }));
            },
            evaluate: () =>
              Clock.currentTimeMillis.pipe(
                Effect.map((now) => (phase !== "loading" || now - start >= 60_000 ? "object" : "")),
              ),
            snapshotOnce: (timeoutMs: number) =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((now) =>
                  now - start < readsStallUntil
                    ? Effect.sleep(timeoutMs).pipe(
                        Effect.andThen(Effect.fail(stalledRead("snapshot --json"))),
                      )
                    : Effect.sync(() => {
                        calls.reads++;
                        return page;
                      }),
                ),
              ),
          };
          const opening = yield* openNativeClient({
            device: device as unknown as Parameters<typeof openNativeClient>[0]["device"],
            platform: "ios",
            metro: "http://127.0.0.1:8081",
            launchUrl: launch.url,
            diagnostics,
            observed: { openFailure: null, lastProbeFailure: null, lastProbeResult: null },
          }).pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
          yield* TestClock.adjust("3 minutes");
          const exit = yield* Fiber.join(opening);
          expect(calls).toMatchObject({ open: 1, press: 0 });
          if (fails) {
            // The ready phase retries once; a second window with no read stays fatal.
            const error = exit._tag === "Failure" ? Cause.squash(exit.cause) : undefined;
            expect(error).toMatchObject({ nativeCode: IOS_LAUNCH_READ_TIMEOUT });
            expect(calls.reads).toBe(0);
          } else {
            expect(exit._tag).toBe("Success");
            // The final read stays mandatory and lands after the stalled window.
            expect(calls.reads).toBeGreaterThan(0);
            expect(yield* fs.readDirectory(diagnostics)).toContain(
              phase === "ready" ? "launch-prompt-ready-retry.json" : "launch-prompt-ready.json",
            );
          }
        }),
      ),
  );
});
