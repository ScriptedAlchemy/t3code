// oxlint-disable-next-line effecttsgo/node-builtin-import -- The fake CLI must write bytes to the same temporary path as Peekaboo.
import * as NodeFSP from "node:fs/promises";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId, PluginPreviewError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { PNG } from "pngjs";
import { makePeekaboo, type PeekabooHost } from "./peekaboo.ts";

const scope = {
  environmentId: EnvironmentId.make("mac"),
  projectId: ProjectId.make("project"),
  threadId: ThreadId.make("thread"),
};
const target = {
  executionHostId: scope.environmentId,
  sourceSessionId: "37.9007199254740993",
  targetId: "45",
  title: "Notes",
};
const snapshot = "ps1_" + "a".repeat(32);
const fixture = (scale: number, fraction = 0) => {
  const state = {
    generation: "9007199254740993",
    width: 64 + fraction,
    x: -50 - fraction,
    duplicate: false,
    id: 45,
    selected: 45,
    denied: "",
    preflights: 0,
    captures: 0,
    clicks: 0,
    corrupt: false,
    confirm: true,
    scale,
  };
  const size = { width: (64 + fraction) * scale, height: 48 * scale };
  const host: PeekabooHost = {
    platform: "darwin",
    execute: async (args) => {
      const flag = (name: string) => args[args.indexOf(name) + 1];
      const data = (value: unknown, effect?: string) =>
        JSON.stringify({ success: true, data: value, effect });
      switch (args[0]) {
        case "permissions":
          return data({
            source: "bridge",
            permissions: ["Screen Recording", "Accessibility", "Event Synthesizing"].map(
              (name) => ({ name, isGranted: name !== state.denied }),
            ),
          });
        case "app":
          return data({
            apps: [{ name: "Notes", pid: 37, process_start_identity_decimal: state.generation }],
          });
        case "window":
          state.preflights++;
          expect(flag("--pid")).toBe("37");
          return data({
            target_application_info: { pid: 37 },
            windows: Array.from({ length: state.duplicate ? 2 : 1 }, () => ({
              window_id: state.id,
              window_title: "Test",
              bounds: { x: Math.trunc(state.x), y: 72, width: Math.trunc(state.width), height: 48 },
            })),
          });
        case "see": {
          state.captures++;
          expect(flag("--window-id")).toBe("45");
          expect(flag("--pid")).toBe("37");
          const file = flag("--path")!;
          const image = new PNG(size);
          image.data.fill(0);
          image.data[4 * (12 * scale * size.width + 23 * scale)] = 255;
          const bytes = PNG.sync.write(image);
          if (state.corrupt) bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
          await NodeFSP.writeFile(file, bytes);
          return data({
            files: [{ window_id: state.selected, path: file, mime_type: "image/png" }],
            snapshot_id: snapshot,
            observations: [
              {
                coordinates: {
                  coordinate_space: "global_display_points",
                  logical_bounds: [
                    [-50 - fraction, 72],
                    [64 + fraction, 48],
                  ],
                  scale_factor: state.scale,
                  image_size_pixels: size,
                },
              },
            ],
          });
        }
        case "click":
          state.clicks++;
          expect(args).toEqual([
            "click",
            "--pid",
            "37",
            "--window-id",
            "45",
            "--snapshot",
            snapshot,
            "--at",
            "23,12",
          ]);
          return data(
            {
              targetWindowId: 45,
              deliveryMode: "background",
              coordinateSpace: "window_relative",
              inputCoordinates: { x: 23, y: 12 },
            },
            state.confirm ? "confirmed" : "unverifiable",
          );
        default:
          throw new Error("Unexpected command");
      }
    },
  };
  const { implementation } = makePeekaboo(host);
  const capture = (
    purpose: "agent" | "viewer" = "agent",
    authorize: Effect.Effect<void, PluginPreviewError> = Effect.void,
  ) => Effect.scoped(implementation.capture({ scope, target, purpose, authorize }));
  const click = (
    token: string,
    x = 23,
    y = 12,
    authorize: Effect.Effect<void, PluginPreviewError> = Effect.void,
  ) => Effect.scoped(implementation.click({ target, receipt: token, x, y, authorize }));
  return { state, capture, click, host };
};

it.effect.each([1, 2])("delivers the same window-local point from a %ix image", (scale) =>
  Effect.gen(function* () {
    const { state, capture, click } = fixture(scale);
    expect((yield* capture("viewer")).receipt).toBeUndefined();
    const frame = yield* capture();
    expect(frame.geometry).toEqual({
      coordinateSystem: "window",
      origin: { x: -50, y: 72 },
      logicalSize: { width: 64, height: 48 },
      pixelScale: scale,
      rotation: 0,
    });
    const image = PNG.sync.read(Buffer.from(frame.bytes));
    const pixel = image.data.indexOf(255) / 4;
    yield* click(
      frame.receipt!,
      (pixel % image.width) / frame.geometry!.pixelScale,
      Math.floor(pixel / image.width) / frame.geometry!.pixelScale,
    );
    expect(state.clicks).toBe(1);
  }),
);

it.effect(
  "keeps the exact Retina snapshot when the list truncates a negative origin and size",
  () =>
    Effect.gen(function* () {
      const { state, capture, click } = fixture(2, 0.5);
      const frame = yield* capture();
      expect(frame.geometry).toMatchObject({
        origin: { x: -50.5, y: 72 },
        logicalSize: { width: 64.5, height: 48 },
        pixelScale: 2,
      });
      expect(JSON.parse(frame.receipt!)).toMatchObject({
        snapshot,
        bounds: { x: -50.5, width: 64.5 },
      });
      expect(yield* Effect.flip(click(frame.receipt!, 23.5))).toMatchObject({
        reason: "invalid-point",
      });
      state.width = 65;
      expect(yield* Effect.flip(click(frame.receipt!))).toMatchObject({ reason: "window-changed" });
      state.width = 64.5;
      state.x = -51;
      expect(yield* Effect.flip(capture())).toMatchObject({ reason: "window-changed" });
      state.x = -50.5;
      state.duplicate = true;
      expect(yield* Effect.flip(capture())).toMatchObject({ reason: "window-lost" });
      expect(state.clicks).toBe(0);
      state.duplicate = false;
      yield* click(frame.receipt!);
      expect(state.clicks).toBe(1);
    }),
);

it.effect(
  "refuses changed images, lost targets, stale or revoked input and reports uncertain delivery",
  () =>
    Effect.gen(function* () {
      const { state, capture, click } = fixture(2);
      for (const purpose of ["agent", "viewer"] as const) {
        const before = state.preflights;
        const denied = Effect.suspend(() => {
          expect(state.preflights).toBeGreaterThan(before);
          return Effect.fail(new PluginPreviewError({ code: "forbidden" }));
        });
        expect(yield* Effect.flip(capture(purpose, denied))).toMatchObject({ code: "forbidden" });
      }
      expect(state.captures).toBe(0);
      const { receipt } = yield* capture();
      const reject = (reason: string, x = 23, y = 12) =>
        Effect.gen(function* () {
          expect(yield* Effect.flip(click(receipt!, x, y))).toMatchObject({ reason });
        });
      yield* reject("invalid-point", 64);
      yield* reject("invalid-point", 23, 48);
      state.width = 78;
      yield* reject("window-changed");
      state.width = 64;
      state.id = 46;
      yield* reject("window-lost");
      state.id = 45;
      state.generation = "9007199254740992";
      yield* reject("window-lost");
      state.generation = "9007199254740993";
      state.denied = "Accessibility";
      yield* reject("accessibility-denied");
      state.denied = "";
      expect(
        yield* Effect.flip(
          click(receipt!, 23, 12, Effect.fail(new PluginPreviewError({ code: "forbidden" }))),
        ),
      ).toMatchObject({ code: "forbidden" });
      yield* TestClock.adjust("11 seconds");
      yield* reject("stale-observation");
      expect(state.clicks).toBe(0);
      state.confirm = false;
      expect(yield* Effect.flip(click((yield* capture()).receipt!))).toMatchObject({
        code: "input-uncertain",
        reason: "input-unconfirmed",
      });
      expect(state.clicks).toBe(1);
    }),
);

it.effect(
  "rejects a different window, inconsistent scale and damaged PNG before granting a receipt",
  () =>
    Effect.gen(function* () {
      const { state, capture } = fixture(2);
      state.selected = 41;
      expect(yield* Effect.flip(capture())).toMatchObject({ reason: "window-lost" });
      state.selected = 45;
      state.scale = 1;
      expect(yield* Effect.flip(capture())).toMatchObject({ reason: "invalid-image" });
      state.scale = 2;
      state.corrupt = true;
      expect(yield* Effect.flip(capture())).toMatchObject({ reason: "invalid-image" });
    }),
);

it.effect("distinguishes unsupported hosts, missing CLI and denied local permissions", () =>
  Effect.gen(function* () {
    const { host, state } = fixture(1);
    const missing = {
      ...host,
      execute: async () => {
        throw Object.assign(new Error(), { code: "ENOENT" });
      },
    };
    expect(yield* Effect.flip(makePeekaboo({ ...missing, platform: "linux" }).apps)).toBe(
      "unsupported-host",
    );
    expect(yield* Effect.flip(makePeekaboo(missing).apps)).toBe("peekaboo-not-installed");
    expect(
      yield* Effect.flip(makePeekaboo({ ...host, execute: async () => '{"success":false}' }).apps),
    ).toBe("peekaboo-bridge-unavailable");
    state.denied = "Screen Recording";
    expect(yield* Effect.flip(makePeekaboo(host).apps)).toBe("screen-recording-denied");
    state.denied = "Event Synthesizing";
    expect(yield* Effect.flip(makePeekaboo(host).apps)).toBe("event-synthesizing-denied");
    const commands: string[] = [];
    const readiness = makePeekaboo({
      ...host,
      execute: (args, signal) => {
        commands.push(args[0]!);
        return host.execute(args, signal);
      },
    }).implementation.readiness;
    expect(yield* readiness).toEqual([
      { permission: "screen-recording", granted: true },
      { permission: "accessibility", granted: true },
      { permission: "event-synthesizing", granted: false },
    ]);
    expect(commands).toEqual(["permissions"]);
    expect(yield* Effect.flip(makePeekaboo(missing).implementation.readiness)).toMatchObject({
      reason: "peekaboo-not-installed",
    });
  }),
);
