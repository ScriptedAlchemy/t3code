// oxlint-disable effecttsgo/node-builtin-import -- The proof drives a disposable fake executable and its temporary files.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  fakeClickReply,
  fakeSeeReply,
  fakeWindowList,
  createFakePeekaboo,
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
const clicked = (x = 12, y = 34): FakeStep => ({
  stdout: fakeClickReply({ windowId: WINDOW, x, y }),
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
        click: {
          stdout: fakeClickReply({ windowId: WINDOW, x: 12, y: 34 }).replace(
            "background",
            "foreground",
          ),
        },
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

  it("reports an unobserved result without clicking again", () =>
    withFake(async (fake) => {
      await fake.script({
        window: [listed, listed],
        see: [seen(), { exit: 1 }],
        click: [clicked(), clicked()],
      });
      const error = await outcome(clickPeekabooWindow(select(fake.executable), "12,34", darwin));
      expect((error as PeekabooWindowError).reason).toBe("reobserve-failed");
      const made = (await fake.calls()).map((call) => call.args[0]);
      expect(made).toEqual(["window", "see", "click", "window", "see"]);
    }));

  it("does not click when the initial observation is invalid", () =>
    withFake(async (fake) => {
      await fake.script({ window: [listed], see: [seen(flip(good, 45))], click: [clicked()] });
      const error = await outcome(clickPeekabooWindow(select(fake.executable), "12,34", darwin));
      expect((error as PeekabooWindowError).reason).toBe("invalid-image");
      expect((await fake.calls()).some((call) => call.args[0] === "click")).toBe(false);
    }));
});
