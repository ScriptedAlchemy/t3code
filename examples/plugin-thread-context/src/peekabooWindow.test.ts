// oxlint-disable effecttsgo/node-builtin-import -- The proof drives a disposable fake executable and its temporary files.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import { describe, expect, it } from "vite-plus/test";

import {
  fakeClickReply,
  fakeClickResult,
  fakeSeeReply,
  fakeWindowList,
  createFakePeekaboo,
  pngWithData,
  syntheticPng,
  type FakeScript,
  type FakeStep,
} from "./peekabooFake.ts";
import {
  capturePeekabooWindow,
  clickPeekabooWindow,
  peekabooWindow,
  PeekabooWindowError,
  type PeekabooWindowFailure,
} from "./peekabooWindow.ts";

const PID = 4242;
const WINDOW = 77;
const logical = { width: 320, height: 200 };
const good = syntheticPng(640, 400);
const listed: FakeStep = { stdout: fakeWindowList(PID, [WINDOW]) };
const seen = (png: Uint8Array = good, stdout?: string): FakeStep => ({
  stdout: stdout ?? fakeSeeReply({ windowId: WINDOW, logical, scale: 2 }),
  png,
});
const withTargetBounds = (capture: FakeStep, bounds: unknown): FakeStep => {
  const reply = JSON.parse(capture.stdout!) as { data: { observations: [{ target?: unknown }] } };
  reply.data.observations[0].target = { window_id: WINDOW, bounds };
  return { ...capture, stdout: JSON.stringify(reply) };
};
const clicked = (x = 12, y = 34): FakeStep => ({
  stdout: fakeClickReply({ windowId: WINDOW, x, y }),
});
const receipt = {
  pid: PID,
  window_id: WINDOW,
  process_start_identity: 7,
  process_start_identity_decimal: "7",
};
const identity = {
  kind: "window",
  pid: PID,
  window_id: WINDOW,
  process_start_identity_decimal: "7",
};
const confirmed = fakeClickResult({ windowId: WINDOW, x: 12, y: 34 });
const dispatch = fakeClickResult({
  windowId: WINDOW,
  x: 12,
  y: 34,
  targetPID: PID,
  effect: "unverifiable",
});
const { outcome: dispatched, data: clickData } = dispatch;
const noChange = {
  state: "confirmed_no_change",
  effect: "confirmed",
  route: "local",
  evidence: "verified_no_change",
  dispatch_state: "none",
  mutation_dispatched: false,
  retry_safety: "not_applicable",
  retry_safe: false,
  requires_fresh_observation: false,
  escalation: "none",
};
const captureDispatch = { ...dispatched, delivery_mechanism: "capture_pipeline" };
const bridgeEvents = {
  ...confirmed.outcome,
  route: "bridge",
  delivery_mechanism: "window_targeted_events",
  dispatched_unit_count: 3,
};
const replyWith = (step: FakeStep, fields: Readonly<Record<string, unknown>>): FakeStep => ({
  ...step,
  stdout: JSON.stringify({ ...(JSON.parse(step.stdout!) as Record<string, unknown>), ...fields }),
});
const unverified = {
  stdout: JSON.stringify({ ...dispatch, target_receipt: receipt, target_identity: identity }),
};
const wrongScreen = { x: 234, y: 54 };
const { targetPoint } = clickData;
const withCoordinate = (fields: Readonly<Record<string, unknown>>) =>
  replyWith(unverified, {
    data: {
      ...clickData,
      targetPoint: { ...targetPoint, coordinate: { ...targetPoint.coordinate, ...fields } },
    },
  });
const flip = (bytes: Uint8Array, index: number) => {
  const copy = Uint8Array.from(bytes);
  copy[index] = copy[index]! ^ 0xff;
  return copy;
};

async function withFake<A>(
  body: (fake: Awaited<ReturnType<typeof createFakePeekaboo>>) => Promise<A>,
) {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-peekaboo-test-"));
  try {
    return await body(await createFakePeekaboo(directory));
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
}
const outcome = (run: Promise<unknown>) =>
  run.then(
    () => undefined,
    (error: unknown) => error,
  );
const select = (executable: string) => ({
  executable,
  pid: String(PID),
  windowId: String(WINDOW),
});
const darwin = { platform: "darwin" } as const;
const exists = (path: string) =>
  NodeFSP.access(path).then(
    () => true,
    () => false,
  );
const savedPath = (args: ReadonlyArray<string>) => args[args.indexOf("--path") + 1]!;

describe("exact Peekaboo window selection", () => {
  it("requires the executable, PID and window ID together and rejects unbounded values", () => {
    expect(peekabooWindow({})).toBeUndefined();
    for (const input of [
      { executable: "/bin/peekaboo" },
      { pid: "1" },
      { windowId: "1" },
      { executable: "/bin/peekaboo", pid: "1" },
      { executable: "relative/peekaboo", pid: "1", windowId: "2" },
      { executable: "", pid: "1", windowId: "2" },
      { executable: "/bin/peekaboo", pid: "0", windowId: "2" },
      { executable: "/bin/peekaboo", pid: "1", windowId: "2 --all" },
      { executable: "/bin/peekaboo", pid: "-1", windowId: "2" },
      { executable: "/bin/peekaboo", pid: "99999999999", windowId: "2" },
      { executable: "/bin/peekaboo", pid: "1", windowId: "3000000000" },
      { executable: "/bin/peek\0aboo", pid: "1", windowId: "2" },
    ])
      expect(() => peekabooWindow(input), JSON.stringify(input)).toThrow(PeekabooWindowError);
    expect(peekabooWindow({ executable: "/bin/peekaboo", pid: "1", windowId: "2" })).toEqual({
      executable: "/bin/peekaboo",
      pid: "1",
      windowId: "2",
    });
  });
});

describe("capturePeekabooWindow", () => {
  it("selects the PID's one window, captures it and reports exact geometry", () =>
    withFake(async (fake) => {
      await fake.script({ window: [listed], see: [seen()] });
      const previous = process.env.T3_PEEKABOO_PROOF_SENTINEL;
      process.env.T3_PEEKABOO_PROOF_SENTINEL = "must-not-reach-the-child";
      const capture = await capturePeekabooWindow(select(fake.executable), darwin).finally(() => {
        if (previous === undefined) delete process.env.T3_PEEKABOO_PROOF_SENTINEL;
        else process.env.T3_PEEKABOO_PROOF_SENTINEL = previous;
      });
      const calls = await fake.calls();
      expect(calls.map((call) => call.args.slice(0, 4))).toEqual([
        ["window", "list", "--pid", String(PID)],
        ["see", "--pid", String(PID), "--window-id"],
      ]);
      expect(calls[0]!.args).toEqual(["window", "list", "--pid", String(PID), "--json"]);
      expect(calls[1]!.args.slice(0, 8)).toEqual([
        "see",
        "--pid",
        String(PID),
        "--window-id",
        String(WINDOW),
        "--no-elements",
        "--format",
        "png",
      ]);
      expect(calls[1]!.args.at(-1)).toBe("--json");
      // The child gets a bounded environment and a private directory that is gone afterwards.
      expect(calls.map((call) => call.sentinel)).toEqual([null, null]);
      expect(savedPath(calls[1]!.args).startsWith(NodeOS.tmpdir())).toBe(true);
      expect(await exists(NodePath.dirname(savedPath(calls[1]!.args)))).toBe(false);
      expect(capture.bytes).toEqual(good);
      expect(capture).toMatchObject({ width: 640, height: 400, contentType: "image/png" });
      expect(capture.geometry).toEqual({
        coordinateSystem: "window",
        origin: { x: 10, y: 20 },
        logicalSize: logical,
        pixelScale: 2,
        rotation: 0,
      });
    }));

  it.each([
    [1.1, 440, 330],
    [1.15, 460, 345],
  ] as const)("accepts a matching frame despite roundoff at scale %s", (scale, width, height) =>
    withFake(async (fake) => {
      const png = syntheticPng(width, height);
      const stdout = fakeSeeReply({
        windowId: WINDOW,
        logical: { width: 400, height: 300 },
        scale,
        pixels: { width, height },
      });
      await fake.script({ window: [listed], see: [seen(png, stdout)] });
      const frame = await capturePeekabooWindow(select(fake.executable), darwin);
      expect(frame.geometry.pixelScale).toBe(scale);
      expect(frame.bytes).toEqual(png);
    }),
  );

  it("fails closed without a retry, a leaked path or a leftover frame", async () => {
    const oversizedStdout = JSON.stringify({ padding: "x".repeat(1024 * 1024 + 1) });
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly script: FakeScript;
      readonly failure: PeekabooWindowFailure;
      readonly calls: number;
    }> = [
      // Selection is exact before any pixels are read.
      {
        name: "another PID owns the window",
        script: { window: [{ stdout: fakeWindowList(PID + 1, [WINDOW]) }], see: [seen()] },
        failure: "window-lost",
        calls: 1,
      },
      {
        name: "the PID lists no such window",
        script: { window: [{ stdout: fakeWindowList(PID, [WINDOW + 1]) }], see: [seen()] },
        failure: "window-lost",
        calls: 1,
      },
      {
        name: "the PID lists the window twice",
        script: { window: [{ stdout: fakeWindowList(PID, [WINDOW, WINDOW]) }], see: [seen()] },
        failure: "window-lost",
        calls: 1,
      },
      {
        name: "listing fails",
        script: { window: [{ exit: 1, stdout: "{}" }], see: [seen()] },
        failure: "window-lost",
        calls: 1,
      },
      {
        name: "a read-only window list claims a dispatch",
        script: {
          window: [replyWith(listed, { effect: "unverifiable", outcome: captureDispatch })],
        },
        failure: "window-lost",
        calls: 1,
      },
      // Command and protocol failures.
      {
        name: "the capture command fails",
        script: { window: [listed], see: [{ exit: 1, stderr: "denied $PATH", stdout: "{}" }] },
        failure: "capture-failed",
        calls: 2,
      },
      {
        name: "stdout is malformed",
        script: { window: [listed], see: [{ ...seen(), stdout: "{not json" }] },
        failure: "capture-failed",
        calls: 2,
      },
      {
        name: "stdout is oversized",
        script: { window: [listed], see: [{ ...seen(), stdout: oversizedStdout }] },
        failure: "capture-failed",
        calls: 2,
      },
      {
        name: "the CLI reports failure with exit zero",
        script: { window: [listed], see: [{ stdout: JSON.stringify({ success: false }) }] },
        failure: "capture-failed",
        calls: 2,
      },
      {
        name: "the initial image is incomplete",
        script: {
          window: [listed],
          see: [{ ...seen(), stdout: JSON.stringify({ success: true, data: { files: [] } }) }],
        },
        failure: "capture-failed",
        calls: 2,
      },
      // The reply must describe the selected window and a decodable frame.
      {
        name: "the saved window is another window",
        script: {
          window: [listed],
          see: [seen(good, fakeSeeReply({ windowId: WINDOW + 1, logical, scale: 2 }))],
        },
        failure: "invalid-image",
        calls: 2,
      },
      {
        name: "the CLI saved the frame somewhere else",
        script: {
          window: [listed],
          see: [
            {
              ...seen(),
              stdout: fakeSeeReply({ windowId: WINDOW, logical, scale: 2 }).replace(
                '"$PATH"',
                '"/tmp/elsewhere.png"',
              ),
            },
          ],
        },
        failure: "invalid-image",
        calls: 2,
      },
      {
        name: "pixels disagree with logical size and scale",
        script: {
          window: [listed],
          see: [
            seen(
              good,
              fakeSeeReply({
                windowId: WINDOW,
                logical,
                scale: 2,
                pixels: { width: 641, height: 400 },
              }),
            ),
          ],
        },
        failure: "invalid-image",
        calls: 2,
      },
      {
        name: "the PNG is a bare 24-byte header",
        script: { window: [listed], see: [seen(good.slice(0, 24))] },
        failure: "invalid-image",
        calls: 2,
      },
      {
        name: "a chunk CRC is wrong",
        script: { window: [listed], see: [seen(flip(good, good.length - 13))] },
        failure: "invalid-image",
        calls: 2,
      },
      {
        name: "the compressed pixel data is corrupt",
        script: { window: [listed], see: [seen(flip(good, 45))] },
        failure: "invalid-image",
        calls: 2,
      },
      {
        name: "the header dimensions disagree with the reply",
        script: { window: [listed], see: [seen(syntheticPng(100, 100))] },
        failure: "invalid-image",
        calls: 2,
      },
      {
        name: "data trails the final chunk",
        script: { window: [listed], see: [seen(Uint8Array.from([...good, 0]))] },
        failure: "invalid-image",
        calls: 2,
      },
      {
        name: "the pixel stream is truncated",
        script: { window: [listed], see: [seen(syntheticPng(640, 400).slice(0, 80))] },
        failure: "invalid-image",
        calls: 2,
      },
      {
        name: "the image exceeds the frame byte limit",
        script: {
          window: [listed],
          see: [
            seen(
              syntheticPng(1100, 1100, true),
              fakeSeeReply({ windowId: WINDOW, logical: { width: 1100, height: 1100 }, scale: 1 }),
            ),
          ],
        },
        failure: "invalid-image",
        calls: 2,
      },
    ];
    for (const { name, script, failure, calls } of cases) {
      await withFake(async (fake) => {
        await fake.script(script);
        const error = await outcome(capturePeekabooWindow(select(fake.executable), darwin));
        expect(error, name).toBeInstanceOf(PeekabooWindowError);
        expect((error as PeekabooWindowError).reason, name).toBe(failure);
        // The message is fixed text that never carries CLI output, a path or the executable.
        expect((error as Error).message, name).not.toContain(NodeOS.tmpdir());
        const made = await fake.calls();
        expect(made.length, name).toBe(calls);
        const see = made.find((call) => call.args[0] === "see");
        if (see) expect(await exists(NodePath.dirname(savedPath(see.args))), name).toBe(false);
      });
    }
  });

  it("refuses a host that is not macOS before running anything", () =>
    withFake(async (fake) => {
      await fake.script({ window: [listed], see: [seen()] });
      const error = await outcome(
        capturePeekabooWindow(select(fake.executable), { platform: "linux" }),
      );
      expect((error as PeekabooWindowError).reason).toBe("unsupported-host");
      expect(await fake.calls()).toEqual([]);
    }));

  it("kills the child and removes the frame when the caller aborts", () =>
    withFake(async (fake) => {
      await fake.script({ window: [listed], see: [{ hang: true }] });
      const hung = fake.hung();
      const controller = new AbortController();
      const running = outcome(
        capturePeekabooWindow(select(fake.executable), { ...darwin, signal: controller.signal }),
      );
      const pid = await hung;
      controller.abort();
      const error = await running;
      expect((error as PeekabooWindowError).reason).toBe("capture-failed");
      expect(() => process.kill(pid, 0)).toThrow();
      const see = (await fake.calls()).find((call) => call.args[0] === "see")!;
      expect(await exists(NodePath.dirname(savedPath(see.args)))).toBe(false);
    }));
});

describe("clickPeekabooWindow", () => {
  it("clicks once in the observed snapshot and reports both frames", () =>
    withFake(async (fake) => {
      const after = syntheticPng(640, 400, true);
      await fake.script({
        window: [listed, listed],
        see: [seen(), seen(after)],
        click: [clicked()],
      });
      const result = await clickPeekabooWindow(select(fake.executable), "12,34", darwin);
      expect(result.effect).toBe("confirmed");
      expect(result.before.bytes).toEqual(good);
      expect(result.after.bytes).toEqual(after);
      const calls = await fake.calls();
      expect(calls.map((call) => call.args[0])).toEqual([
        "window",
        "see",
        "click",
        "window",
        "see",
      ]);
      expect(calls[2]!.args).toEqual([
        "click",
        "--pid",
        String(PID),
        "--window-id",
        String(WINDOW),
        "--snapshot",
        result.before.snapshotId,
        "--at",
        "12,34",
        "--json",
      ]);
    }));

  it("resolves a scaled window in logical points and accepts one three-event click", () =>
    withFake(async (fake) => {
      const origin = { x: -104.5, y: 10.25 };
      const result = fakeClickResult({ windowId: WINDOW, x: 20, y: 30, origin });
      result.outcome.delivery_mechanism = "window_targeted_events";
      result.outcome.dispatched_unit_count = 3;
      const before = withTargetBounds(
        seen(good, fakeSeeReply({ windowId: WINDOW, logical, scale: 2, origin })),
        [
          [origin.x, origin.y],
          [logical.width, logical.height],
        ],
      );
      await fake.script({
        window: [listed, listed],
        see: [replyWith(before, { effect: "unverifiable", outcome: captureDispatch }), seen()],
        click: [{ stdout: JSON.stringify(result) }],
      });
      const proof = await clickPeekabooWindow(select(fake.executable), "20,30", darwin);
      expect(proof.effect).toBe("confirmed");
      expect(proof.before.geometry.origin).toEqual(origin);
      expect((await fake.calls()).map((call) => call.args[0])).toEqual([
        "window",
        "see",
        "click",
        "window",
        "see",
      ]);
    }));

  it.each([
    ["Bridge window events", bridgeEvents],
    [
      "Bridge accessibility",
      { ...dispatched, route: "bridge", delivery_mechanism: "accessibility_value" },
    ],
    [
      "local accessibility without a count",
      { ...confirmed.outcome, dispatched_unit_count: undefined },
    ],
    [
      "local events without a count",
      {
        ...dispatched,
        delivery_mechanism: "window_targeted_events",
        dispatched_unit_count: undefined,
      },
    ],
  ] as const)("re-observes one valid click via %s", (_, projection) =>
    withFake(async (fake) => {
      await fake.script({
        window: [listed, listed],
        see: [seen(), seen()],
        click: [
          replyWith(clicked(), {
            effect: projection.effect,
            outcome: projection,
            data: {
              ...confirmed.data,
              screenCoordinates: undefined,
              targetPoint: undefined,
              clickType: undefined,
            },
          }),
        ],
      });
      const result = await clickPeekabooWindow(select(fake.executable), "12,34", darwin);
      expect(result.effect).toBe(projection.effect);
      expect((await fake.calls()).map((call) => call.args[0])).toEqual([
        "window",
        "see",
        "click",
        "window",
        "see",
      ]);
    }),
  );

  it("observes an unverifiable background dispatch once without claiming success", () =>
    withFake(async (fake) => {
      const after = syntheticPng(641, 401);
      const fractional = { width: 320.5, height: 200.5 };
      await fake.script({
        window: [listed, listed],
        see: [
          replyWith(seen(), {
            target_receipt: receipt,
            effect: "confirmed",
            outcome: noChange,
          }),
          seen(after, fakeSeeReply({ windowId: WINDOW, logical: fractional, scale: 2 })),
        ],
        click: [unverified],
      });
      const result = await clickPeekabooWindow(select(fake.executable), "12,34", darwin);
      expect(result.effect).toBe("unverifiable");
      expect(result.after.bytes).toEqual(after);
      expect(result.after.geometry.logicalSize).toEqual(fractional);
      expect((await fake.calls()).map((call) => call.args[0])).toEqual([
        "window",
        "see",
        "click",
        "window",
        "see",
      ]);
    }));

  it.each([
    [
      "a conflicting target width",
      withTargetBounds(seen(), [
        [10, 20],
        [10, 200],
      ]),
    ],
    [
      "a conflicting target origin",
      withTargetBounds(seen(), [
        [10, 20.5],
        [320, 200],
      ]),
    ],
    ["a malformed CGRect", withTargetBounds(seen(), [[10, 20], [320]])],
    [
      "refused evidence",
      replyWith(seen(), {
        effect: "confirmed",
        outcome: { ...noChange, evidence: "request_refused" },
      }),
    ],
    [
      "missing no-change evidence",
      replyWith(seen(), {
        effect: "confirmed",
        outcome: { ...noChange, evidence: undefined },
      }),
    ],
    ["unpaired capture effect", replyWith(seen(), { effect: "confirmed" })],
    [
      "missing capture mechanism",
      replyWith(seen(), {
        effect: "unverifiable",
        outcome: { ...captureDispatch, delivery_mechanism: undefined },
      }),
    ],
    [
      "click mechanism on a capture",
      replyWith(seen(), { effect: "unverifiable", outcome: dispatched }),
    ],
    [
      "foreground capture",
      replyWith(seen(), {
        effect: "unverifiable",
        outcome: { ...captureDispatch, delivery_mode: "foreground" },
      }),
    ],
    [
      "dispatch on a read-only Bridge observation",
      replyWith(seen(), {
        effect: "unverifiable",
        outcome: { ...captureDispatch, route: "bridge" },
      }),
    ],
    [
      "capture dispatch flag",
      replyWith(seen(), {
        effect: "unverifiable",
        outcome: { ...captureDispatch, mutation_dispatched: false },
      }),
    ],
    [
      "dispatch on a read-only capture",
      replyWith(seen(), {
        effect: "confirmed",
        outcome: { ...noChange, dispatched_unit_count: 1 },
      }),
    ],
    [
      "receipt and projection",
      replyWith(seen(), {
        target_receipt: receipt,
        target_identity: { ...identity, process_start_identity_decimal: "8" },
      }),
    ],
    ["refused capture", replyWith(seen(), { effect: "refused" })],
    ["capture outcome", replyWith(seen(), { effect: "confirmed", outcome: dispatched })],
    [
      "numeric and decimal process identities",
      replyWith(seen(), { target_receipt: { ...receipt, process_start_identity: 8 } }),
    ],
    ["receipt PID", replyWith(seen(), { target_receipt: { ...receipt, pid: PID + 1 } })],
    [
      "receipt window",
      replyWith(seen(), { target_receipt: { ...receipt, window_id: WINDOW + 1 } }),
    ],
    [
      "identity window",
      replyWith(seen(), { target_identity: { ...identity, window_id: WINDOW + 1 } }),
    ],
    [
      "a one-pixel error",
      seen(
        syntheticPng(641, 400),
        fakeSeeReply({ windowId: WINDOW, logical, scale: 2, pixels: { width: 641, height: 400 } }),
      ),
    ],
    [
      "a mismatched fractional height",
      seen(
        good,
        fakeSeeReply({
          windowId: WINDOW,
          logical: { width: 320, height: 199.75 },
          scale: 2,
          pixels: { width: 640, height: 400 },
        }),
      ),
    ],
  ] as const)("rejects a capture with %s before dispatch", (_, observation) =>
    withFake(async (fake) => {
      await fake.script({ window: [listed], see: [observation], click: [clicked()] });
      await expect(
        clickPeekabooWindow(select(fake.executable), "12,34", darwin),
      ).rejects.toBeInstanceOf(PeekabooWindowError);
      expect((await fake.calls()).map((call) => call.args[0])).toEqual(["window", "see"]);
    }),
  );

  it.each([
    [
      "missing palette entry",
      pngWithData(1, 1, NodeZlib.deflateSync(Buffer.of(0, 2)), Buffer.of(255, 0, 0)),
    ],
    ["unknown filter", pngWithData(1, 1, NodeZlib.deflateSync(Buffer.of(5, 0, 0, 0, 0)))],
    ["short row", pngWithData(1, 1, NodeZlib.deflateSync(Buffer.alloc(4)))],
    ["excess pixels", pngWithData(1, 1, NodeZlib.deflateSync(Buffer.alloc(7)))],
    [
      "trailing compressed data",
      pngWithData(1, 1, Buffer.concat([NodeZlib.deflateSync(Buffer.alloc(5)), Buffer.of(1)])),
    ],
  ] as const)("rejects a valid-CRC PNG with %s before dispatch", (_, png) =>
    withFake(async (fake) => {
      const stdout = fakeSeeReply({ windowId: WINDOW, logical: { width: 1, height: 1 }, scale: 1 });
      await fake.script({ window: [listed], see: [seen(png, stdout)], click: [clicked(0, 0)] });
      await expect(
        clickPeekabooWindow(select(fake.executable), "0,0", darwin),
      ).rejects.toMatchObject({ reason: "invalid-image" });
      expect((await fake.calls()).map((call) => call.args[0])).toEqual(["window", "see"]);
    }),
  );

  it.each([
    [
      "another coordinate PID",
      { stdout: fakeClickReply({ windowId: WINDOW, x: 12, y: 34, targetPID: PID + 1 }) },
    ],
    ["another PID", replyWith(clicked(), { target_receipt: { ...receipt, pid: PID + 1 } })],
    [
      "another window",
      replyWith(clicked(), { target_identity: { ...identity, window_id: WINDOW + 1 } }),
    ],
    [
      "another process generation",
      replyWith(clicked(), {
        target_identity: { ...identity, process_start_identity_decimal: "8" },
      }),
    ],
    [
      "a conflicting confirmation",
      replyWith(clicked(), {
        outcome: { ...confirmed.outcome, requires_fresh_observation: true },
      }),
    ],
    ["a contradictory dispatch", replyWith(clicked(), { outcome: dispatched })],
    ["a bare confirmation", replyWith(clicked(), { outcome: undefined })],
    ["a bare unverifiable response", replyWith(unverified, { outcome: undefined })],
    [
      "no dispatch state",
      replyWith(unverified, { outcome: { ...dispatched, dispatch_state: undefined } }),
    ],
    [
      "no dispatch evidence",
      replyWith(unverified, { outcome: { ...dispatched, evidence: undefined } }),
    ],
    [
      "a confirmation without a mechanism",
      replyWith(clicked(), { outcome: { ...confirmed.outcome, delivery_mechanism: undefined } }),
    ],
    [
      "an unverified dispatch without a mechanism",
      replyWith(unverified, { outcome: { ...dispatched, delivery_mechanism: undefined } }),
    ],
    [
      "Bridge window events without a count",
      replyWith(clicked(), { outcome: { ...bridgeEvents, dispatched_unit_count: undefined } }),
    ],
    [
      "a Bridge accessibility action without a count",
      replyWith(unverified, {
        outcome: { ...dispatched, route: "bridge", dispatched_unit_count: undefined },
      }),
    ],
    ...["route", "retry_safety", "escalation", "retry_safe", "requires_fresh_observation"].map(
      (field) =>
        [
          `a dispatch without ${field}`,
          replyWith(unverified, { outcome: { ...dispatched, [field]: undefined } }),
        ] as const,
    ),
    [
      "one window event",
      replyWith(unverified, {
        outcome: { ...dispatched, delivery_mechanism: "window_targeted_events" },
      }),
    ],
    [
      "three accessibility actions",
      replyWith(unverified, { outcome: { ...dispatched, dispatched_unit_count: 3 } }),
    ],
    [
      "a receipt missing clickLocation",
      replyWith(clicked(), { data: { ...confirmed.data, clickLocation: undefined } }),
    ],
    [
      "a conflicting click location",
      replyWith(clicked(), { data: { ...clickData, clickLocation: wrongScreen } }),
    ],
    [
      "a conflicting screen point",
      replyWith(clicked(), { data: { ...clickData, screenCoordinates: wrongScreen } }),
    ],
    [
      "a conflicting resolved target",
      replyWith(unverified, {
        data: { ...clickData, targetPoint: { ...targetPoint, resolved: wrongScreen } },
      }),
    ],
    ["a conflicting resolved coordinate", withCoordinate({ resolved: wrongScreen })],
    [
      "changed window bounds",
      withCoordinate({ targetWindow: { windowID: WINDOW, bounds: { x: 11, y: 20, ...logical } } }),
    ],
    ["no effect", replyWith(clicked(), { effect: undefined })],
    ["failed dispatch", replyWith(unverified, { success: false })],
    [
      "indeterminate dispatch",
      replyWith(unverified, { outcome: { ...dispatched, state: "indeterminate" } }),
    ],
    [
      "no dispatch",
      replyWith(unverified, { outcome: { ...dispatched, mutation_dispatched: false } }),
    ],
    [
      "foreground dispatch",
      replyWith(unverified, { outcome: { ...dispatched, delivery_mode: "foreground" } }),
    ],
    [
      "unverified wrong PID",
      replyWith(unverified, { target_identity: { ...identity, pid: PID + 1 } }),
    ],
    [
      "unverified wrong point",
      replyWith(clicked(13, 34), { effect: "unverifiable", outcome: dispatched }),
    ],
  ] as const)("does not re-observe or confirm %s", (_, click) =>
    withFake(async (fake) => {
      await fake.script({
        window: [listed, listed],
        see: [replyWith(seen(), { target_receipt: receipt }), seen()],
        click: [click],
      });
      await expect(
        clickPeekabooWindow(select(fake.executable), "12,34", darwin),
      ).rejects.toMatchObject({ reason: "input-uncertain" });
      expect((await fake.calls()).map((call) => call.args[0])).toEqual(["window", "see", "click"]);
    }),
  );

  it("rejects an unusable point before the CLI can click", async () => {
    for (const point of ["12", "-1,2", "1.5,2", "1,2,3", "a,b", "320,0", "0,200", "999,999"]) {
      await withFake(async (fake) => {
        await fake.script({ window: [listed], see: [seen()], click: [clicked()] });
        const error = await outcome(clickPeekabooWindow(select(fake.executable), point, darwin));
        expect((error as PeekabooWindowError).reason, point).toBe("invalid-point");
        const made = await fake.calls();
        expect(
          made.some((call) => call.args[0] === "click"),
          point,
        ).toBe(false);
      });
    }
  });

  it("never trusts an exit status alone and never retries the click", async () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly click: FakeStep;
      readonly failure: PeekabooWindowFailure;
    }> = [
      {
        name: "nonzero exit",
        click: { ...clicked(), exit: 1 },
        failure: "input-uncertain",
      },
      {
        name: "success without confirmation",
        click: { stdout: fakeClickReply({ windowId: WINDOW, x: 12, y: 34, effect: "queued" }) },
        failure: "input-uncertain",
      },
      {
        name: "exit zero with an empty reply",
        click: {},
        failure: "input-uncertain",
      },
      {
        name: "the CLI clicked another window",
        click: { stdout: fakeClickReply({ windowId: WINDOW + 1, x: 12, y: 34 }) },
        failure: "input-uncertain",
      },
      {
        name: "the CLI clicked another point",
        click: { stdout: fakeClickReply({ windowId: WINDOW, x: 13, y: 34 }) },
        failure: "input-uncertain",
      },
      {
        name: "foreground delivery",
        click: replyWith(clicked(), { data: { ...clickData, deliveryMode: "foreground" } }),
        failure: "input-uncertain",
      },
    ];
    for (const { name, click, failure } of cases) {
      await withFake(async (fake) => {
        await fake.script({
          window: [listed, listed],
          see: [seen(), seen()],
          click: [click, click],
        });
        const error = await outcome(clickPeekabooWindow(select(fake.executable), "12,34", darwin));
        expect((error as PeekabooWindowError).reason, name).toBe(failure);
        const made = (await fake.calls()).map((call) => call.args[0]);
        expect(made, name).toEqual(["window", "see", "click"]);
      });
    }
  });

  it.each([clicked(), unverified])("reports an unobserved result without clicking again", (click) =>
    withFake(async (fake) => {
      await fake.script({
        window: [listed, listed],
        see: [seen(), { exit: 1 }],
        click: [click, click],
      });
      const error = await outcome(clickPeekabooWindow(select(fake.executable), "12,34", darwin));
      expect((error as PeekabooWindowError).reason).toBe("reobserve-failed");
      const made = (await fake.calls()).map((call) => call.args[0]);
      expect(made).toEqual(["window", "see", "click", "window", "see"]);
    }),
  );

  it("does not click when the initial observation is invalid", () =>
    withFake(async (fake) => {
      await fake.script({ window: [listed], see: [seen(flip(good, 45))], click: [clicked()] });
      const error = await outcome(clickPeekabooWindow(select(fake.executable), "12,34", darwin));
      expect((error as PeekabooWindowError).reason).toBe("invalid-image");
      expect((await fake.calls()).some((call) => call.args[0] === "click")).toBe(false);
    }));
});
