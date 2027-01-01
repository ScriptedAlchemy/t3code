// oxlint-disable effecttsgo/node-builtin-import -- This Node-only fixture writes a disposable fake executable.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

/**
 * A disposable stand-in for the window CLI the proof runs. Tests and the emitted proof script its
 * replies per subcommand; nothing here reaches a real window, a real display or the OS.
 */
export interface FakeStep {
  /** Raw stdout. `$PATH` becomes the `--path` argument the caller passed. */
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exit?: number;
  /** Bytes copied to the `--path` argument of `see`. */
  readonly png?: Uint8Array;
  /** Never answers, records its PID and waits to be killed. */
  readonly hang?: boolean;
}
export type FakeScript = Partial<Record<"window" | "see" | "click", ReadonlyArray<FakeStep>>>;
export interface FakeCall {
  readonly args: ReadonlyArray<string>;
  readonly sentinel: string | null;
}

const fakeProgram = `
import * as fs from "node:fs";
import * as path from "node:path";
const [directory, command, ...rest] = process.argv.slice(2);
const log = path.join(directory, "calls.jsonl");
const earlier = fs.existsSync(log)
  ? fs.readFileSync(log, "utf8").split("\\n").filter(Boolean).map((line) => JSON.parse(line))
  : [];
const index = earlier.filter((call) => call.args[0] === command).length;
fs.appendFileSync(
  log,
  JSON.stringify({ args: [command, ...rest], sentinel: process.env.T3_WINDOW_PROOF_SENTINEL ?? null }) + "\\n",
);
const script = JSON.parse(fs.readFileSync(path.join(directory, "script.json"), "utf8"));
const step = script[command]?.[index];
if (!step) process.exit(64);
const file = rest[rest.indexOf("--path") + 1];
if (step.hang) {
  // Rename so the watcher sees a complete PID.
  fs.writeFileSync(path.join(directory, "hung.tmp"), String(process.pid));
  fs.renameSync(path.join(directory, "hung.tmp"), path.join(directory, "hung.pid"));
  // A killed proof cannot stop this process, so it also ends itself.
  setTimeout(() => process.exit(70), 60_000);
} else {
  if (step.png !== undefined && file !== undefined)
    fs.copyFileSync(path.join(directory, step.png), file);
  if (step.stderr) process.stderr.write(step.stderr.replaceAll("$PATH", file ?? ""));
  if (step.stdout) process.stdout.write(step.stdout.replaceAll("$PATH", file ?? ""));
  process.exit(step.exit ?? 0);
}
`;

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export async function createFakeProofCli(directory: string) {
  const program = NodePath.join(directory, "fake.mjs");
  const executable = NodePath.join(directory, "proof-cli");
  await NodeFSP.writeFile(program, fakeProgram);
  await NodeFSP.writeFile(
    executable,
    `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(program)} ${quote(directory)} "$@"\n`,
    { mode: 0o755 },
  );
  return {
    executable,
    async script(script: FakeScript) {
      await NodeFSP.rm(NodePath.join(directory, "calls.jsonl"), { force: true });
      await NodeFSP.rm(NodePath.join(directory, "hung.pid"), { force: true });
      const files: Record<string, ReadonlyArray<unknown>> = {};
      for (const [command, steps] of Object.entries(script)) {
        files[command] = await Promise.all(
          steps.map(async ({ png, ...step }, index) => {
            if (png === undefined) return step;
            const name = `${command}-${index}.png`;
            await NodeFSP.writeFile(NodePath.join(directory, name), png);
            return { ...step, png: name };
          }),
        );
      }
      await NodeFSP.writeFile(NodePath.join(directory, "script.json"), JSON.stringify(files));
    },
    async calls(): Promise<ReadonlyArray<FakeCall>> {
      const text = await NodeFSP.readFile(NodePath.join(directory, "calls.jsonl"), "utf8").catch(
        () => "",
      );
      return text
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as FakeCall);
    },
    /** Resolves with the PID of the next `hang` step once it runs. Call before the action. */
    hung(): Promise<number> {
      return new Promise((resolve) => {
        const read = () => {
          try {
            const pid = Number(NodeFS.readFileSync(NodePath.join(directory, "hung.pid"), "utf8"));
            if (pid > 0) {
              watcher.close();
              resolve(pid);
            }
          } catch {
            // The step has not run yet.
          }
        };
        const watcher = NodeFS.watch(directory, (_event, name) => {
          if (name === "hung.pid") read();
        });
        read();
      });
    },
  };
}

const fakeSnapshotId = `ps1_${"0123456789abcdef".repeat(2)}`;

const pngChunk = (type: string, body: Uint8Array) => {
  const chunk = Buffer.alloc(12 + body.length);
  chunk.writeUInt32BE(body.length, 0);
  chunk.write(type, 4, "latin1");
  chunk.set(body, 8);
  chunk.writeUInt32BE(NodeZlib.crc32(chunk.subarray(4, 8 + body.length)), 8 + body.length);
  return chunk;
};

/** A valid RGBA PNG. `noise` makes it incompressible so a small frame can exceed the byte limit. */
export function syntheticPng(width: number, height: number, noise = false): Uint8Array {
  const rowBytes = 4 * width;
  const raw = Buffer.alloc(height * (1 + rowBytes));
  for (let row = 0; row < height; row++) {
    const start = row * (1 + rowBytes) + 1;
    for (let column = 0; column < rowBytes; column++)
      raw[start + column] = noise ? Math.imul(row * rowBytes + column, 2654435761) >>> 24 : column;
  }
  return pngWithData(width, height, NodeZlib.deflateSync(raw, { level: noise ? 0 : 6 }));
}

export function pngWithData(
  width: number,
  height: number,
  compressed: Uint8Array,
  palette?: Uint8Array,
) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, palette ? 3 : 6, 0, 0, 0], 8);
  return Uint8Array.from(
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      pngChunk("IHDR", header),
      ...(palette ? [pngChunk("PLTE", palette)] : []),
      pngChunk("IDAT", compressed),
      pngChunk("IEND", new Uint8Array()),
    ]),
  );
}

/** The window-list reply for one PID. */
export const fakeWindowList = (pid: number, windowIds: ReadonlyArray<number>) =>
  JSON.stringify({
    success: true,
    data: {
      target_application_info: { pid },
      windows: windowIds.map((window_id) => ({ window_title: "Proof", window_id })),
    },
  });

const defaultOrigin = { x: 10, y: 20 };

/** A `see` reply describing a window of `logical` points captured at `scale`. */
export const fakeSeeReply = (input: {
  readonly pid?: number;
  readonly windowId: number;
  readonly origin?: typeof defaultOrigin;
  readonly logical: { readonly width: number; readonly height: number };
  readonly scale: number;
  readonly pixels?: { readonly width: number; readonly height: number };
  readonly snapshotId?: string;
}) =>
  JSON.stringify({
    success: true,
    target_receipt:
      input.pid === undefined ? undefined : { pid: input.pid, window_id: input.windowId },
    data: {
      files: [{ window_id: input.windowId, path: "$PATH", mime_type: "image/png" }],
      snapshot_id: input.snapshotId ?? fakeSnapshotId,
      observations: [
        {
          coordinates: {
            coordinate_space: "global_display_points",
            logical_bounds: [
              [(input.origin ?? defaultOrigin).x, (input.origin ?? defaultOrigin).y],
              [input.logical.width, input.logical.height],
            ],
            image_size_pixels: input.pixels ?? {
              width: input.logical.width * input.scale,
              height: input.logical.height * input.scale,
            },
            scale_factor: input.scale,
          },
        },
      ],
    },
  });

export function fakeClickResult(input: {
  readonly windowId: number;
  readonly x: number;
  readonly y: number;
  readonly origin?: typeof defaultOrigin;
  readonly effect?: string;
  readonly targetPID?: number;
}) {
  const origin = input.origin ?? defaultOrigin;
  const local = { x: input.x, y: input.y };
  const resolved = { x: origin.x + input.x, y: origin.y + input.y };
  const effect = input.effect ?? "confirmed";
  const confirmed = effect === "confirmed";
  return {
    success: true,
    effect,
    outcome: {
      state: confirmed ? "confirmed_change" : "dispatched_unverified",
      effect,
      route: "local",
      delivery_mode: "background",
      delivery_mechanism: "accessibility_action",
      evidence: confirmed ? "verified_change" : "delivery_accepted",
      dispatch_state: "dispatched",
      mutation_dispatched: true,
      dispatched_unit_count: 1,
      retry_safety: confirmed ? "not_applicable" : "unsafe",
      retry_safe: false,
      requires_fresh_observation: !confirmed,
      escalation: confirmed ? "none" : "observe_before_retry",
    },
    data: {
      targetWindowId: input.windowId,
      deliveryMode: "background",
      clickType: "single",
      coordinateSpace: "window_relative",
      inputCoordinates: local,
      clickLocation: resolved,
      screenCoordinates: resolved,
      targetPoint: {
        source: "coordinates",
        original: local,
        resolved,
        coordinate: {
          coordinateSpace: "window_relative",
          input: local,
          resolved,
          targetPID: input.targetPID,
          targetWindow: { windowID: input.windowId },
        },
      },
    },
  };
}

export const fakeClickReply = (input: Parameters<typeof fakeClickResult>[0]) =>
  JSON.stringify(fakeClickResult(input));
