// oxlint-disable effecttsgo/node-builtin-import -- This Node-only proof invokes a local executable and reads its output file.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { PLUGIN_PREVIEW_MAX_FRAME_BYTES } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

/**
 * One exact window of one process. The standalone preflight and the opt-in emitted proof both
 * select it through this module, so neither can drift from the other's bounds.
 */
export interface PeekabooWindow {
  readonly executable: string;
  readonly pid: string;
  readonly windowId: string;
}

export interface PeekabooOptions {
  readonly signal?: AbortSignal;
  /** Tests substitute the host OS to exercise a fake executable off macOS. */
  readonly platform?: string;
}

const failures = {
  "invalid-selection":
    "Peekaboo requires an absolute executable path, a numeric PID and a numeric window ID, set together.",
  "unsupported-host": "Peekaboo window capture requires a macOS execution host.",
  "window-lost": "The selected PID no longer lists exactly the selected window.",
  "capture-failed":
    "Peekaboo could not capture the selected window. Check window ownership and Screen Recording permission.",
  "invalid-image": "The captured image failed T3's preview image validation.",
  "invalid-point": "Provide one integer window-local x,y point inside the observed window.",
  "input-uncertain":
    "Peekaboo click outcome is uncertain. Inspect the test window before another action.",
  "reobserve-failed":
    "Peekaboo reported click success but re-observation failed. Inspect the test window.",
} as const;
export type PeekabooWindowFailure = keyof typeof failures;

/** The message is fixed text: it never carries CLI output, paths or the executable. */
export class PeekabooWindowError extends Schema.TaggedError<PeekabooWindowError>()(
  "PeekabooWindowError",
  { reason: Schema.Literals(Object.keys(failures) as [PeekabooWindowFailure]) },
) {
  override get message() {
    return failures[this.reason];
  }
}

export interface PeekabooCapture {
  readonly bytes: Uint8Array;
  readonly contentType: "image/png";
  readonly width: number;
  readonly height: number;
  readonly snapshotId: string;
  readonly geometry: {
    readonly coordinateSystem: "window";
    readonly origin: { readonly x: number; readonly y: number };
    readonly logicalSize: { readonly width: number; readonly height: number };
    readonly pixelScale: number;
    readonly rotation: 0;
  };
}

const MAX_IDENTIFIER = 2_147_483_647;
const MAX_DIMENSION = 8192;
const MAX_PIXELS = 33_554_432;
const identifier = /^[1-9][0-9]{0,9}$/;
const point = /^(0|[1-9][0-9]{0,4}),(0|[1-9][0-9]{0,4})$/;

export function peekabooPoint(at: string) {
  const match = point.exec(at);
  if (match === null) throw new PeekabooWindowError({ reason: "invalid-point" });
  return { x: Number(match[1]), y: Number(match[2]) };
}

/**
 * Selects the window all at once or not at all. Absent input means "not configured"; any partial
 * or malformed input fails closed instead of falling back to the synthetic default.
 */
export function peekabooWindow(input: {
  readonly executable?: string | undefined;
  readonly pid?: string | undefined;
  readonly windowId?: string | undefined;
}): PeekabooWindow | undefined {
  const { executable, pid, windowId } = input;
  if (executable === undefined && pid === undefined && windowId === undefined) return undefined;
  if (
    executable === undefined ||
    pid === undefined ||
    windowId === undefined ||
    executable.length > 1024 ||
    executable.includes("\0") ||
    !NodePath.isAbsolute(executable) ||
    !identifier.test(pid) ||
    !identifier.test(windowId) ||
    Number(pid) > MAX_IDENTIFIER ||
    Number(windowId) > MAX_IDENTIFIER
  )
    throw new PeekabooWindowError({ reason: "invalid-selection" });
  return { executable, pid, windowId };
}

const positive = Schema.Int.check(Schema.isGreaterThan(0));
const finite = Schema.Finite;
const pair = Schema.Tuple([finite, finite]);
const snapshotId = Schema.String.check(Schema.isPattern(/^ps1_[0-9a-f]{32}$/));
export const PeekabooClickReceipt = Schema.fromJsonString(
  Schema.Struct({
    snapshotId,
    logicalSize: Schema.Struct({
      width: finite.check(Schema.isGreaterThan(0)),
      height: finite.check(Schema.isGreaterThan(0)),
    }),
  }),
);
const envelope = <S extends Schema.Struct.Fields>(data: Schema.Struct<S>) =>
  Schema.fromJsonString(
    Schema.Struct({
      success: Schema.Literal(true),
      effect: Schema.optionalKey(Schema.String),
      error: Schema.optionalKey(Schema.Never),
      data,
    }),
  );
const listOutput = envelope(
  Schema.Struct({
    target_application_info: Schema.Struct({ pid: positive }),
    windows: Schema.Array(Schema.Struct({ window_id: Schema.optionalKey(positive) })),
  }),
);
const seeOutput = envelope(
  Schema.Struct({
    files: Schema.Tuple([
      Schema.Struct({
        window_id: positive,
        path: Schema.String,
        mime_type: Schema.Literal("image/png"),
      }),
    ]),
    snapshot_id: snapshotId,
    observations: Schema.Tuple([
      Schema.Struct({
        coordinates: Schema.Struct({
          coordinate_space: Schema.Literal("global_display_points"),
          logical_bounds: Schema.Tuple([pair, pair]),
          image_size_pixels: Schema.Struct({ width: positive, height: positive }),
          scale_factor: finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(16)),
        }),
      }),
    ]),
  }),
);
const clickOutput = Schema.fromJsonString(
  Schema.Struct({
    success: Schema.Literal(true),
    effect: Schema.Literal("confirmed"),
    error: Schema.optionalKey(Schema.Never),
    data: Schema.Struct({
      targetWindowId: positive,
      deliveryMode: Schema.Literal("background"),
      coordinateSpace: Schema.Literal("window_relative"),
      inputCoordinates: Schema.Struct({ x: finite, y: finite }),
    }),
  }),
);

// The child sees only what a window capture needs, never the host process environment.
const childEnvironment = () => ({
  HOME: NodeOS.homedir(),
  PATH: "/usr/bin:/bin",
  TMPDIR: NodeOS.tmpdir(),
});

// Settles only after the child has exited, so an aborted or timed-out run never outlives the
// caller's cleanup. Node reports abort and timeout before the child is reaped.
function run(window: PeekabooWindow, args: ReadonlyArray<string>, signal: AbortSignal | undefined) {
  return new Promise<string>((resolve, reject) => {
    let result: { readonly error: Error | null; readonly stdout: string } | undefined;
    NodeChildProcess.execFile(
      window.executable,
      [...args, "--json"],
      {
        env: childEnvironment(),
        timeout: 15_000,
        maxBuffer: 1024 * 1024,
        killSignal: "SIGKILL",
        ...(signal && { signal }),
      },
      (error, stdout) => {
        result ??= { error, stdout };
      },
    ).once("close", () =>
      result === undefined || result.error !== null
        ? reject(new Error("Peekaboo command failed."))
        : resolve(result.stdout),
    );
  });
}

function decode<S extends Schema.Top>(
  schema: S,
  stdout: string,
  reason: PeekabooWindowFailure,
): S["Type"] {
  try {
    return Schema.decodeUnknownSync(schema as never)(stdout);
  } catch {
    throw new PeekabooWindowError({ reason });
  }
}

const channelsFor: Readonly<Record<number, ReadonlyArray<number>>> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};
const channelCount: Readonly<Record<number, number>> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

/**
 * Decodes the whole container: chunk framing, every CRC, the header, and an inflated pixel stream
 * of exactly the size the header implies. A signature and header alone never pass.
 */
function decodesAsPng(bytes: Buffer, width: number, height: number): boolean {
  if (bytes.length < 57 || !PNG_SIGNATURE.every((value, index) => bytes[index] === value))
    return false;
  let offset = 8;
  let header: Buffer | undefined;
  let palette = false;
  let ended = false;
  let afterData = false;
  const data: Buffer[] = [];
  while (offset < bytes.length && !ended) {
    if (offset + 12 > bytes.length) return false;
    const length = bytes.readUInt32BE(offset);
    const end = offset + 8 + length;
    if (length > 0x7fffffff || end + 4 > bytes.length) return false;
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) return false;
    if (NodeZlib.crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) return false;
    const body = bytes.subarray(offset + 8, end);
    offset = end + 4;
    if (header === undefined) {
      if (type !== "IHDR" || length !== 13) return false;
      header = body;
      continue;
    }
    if (type === "IHDR") return false;
    if (type === "IDAT") {
      if (afterData) return false;
      data.push(body);
      continue;
    }
    if (data.length > 0) afterData = true;
    if (type === "IEND") {
      if (length !== 0) return false;
      ended = true;
    } else if (type === "PLTE") {
      if (data.length > 0 || palette || length === 0 || length % 3 !== 0) return false;
      palette = true;
    } else if (type[0] === type[0]!.toUpperCase()) {
      // An unknown critical chunk is one this decoder cannot vouch for.
      return false;
    }
  }
  if (!ended || offset !== bytes.length || header === undefined || data.length === 0) return false;

  const [headerWidth, headerHeight] = [header.readUInt32BE(0), header.readUInt32BE(4)];
  const [depth, colorType, compression, filter, interlace] = [
    header[8]!,
    header[9]!,
    header[10]!,
    header[11]!,
    header[12]!,
  ];
  if (
    headerWidth !== width ||
    headerHeight !== height ||
    width < 1 ||
    height < 1 ||
    width > MAX_DIMENSION ||
    height > MAX_DIMENSION ||
    width * height > MAX_PIXELS ||
    !channelsFor[colorType]?.includes(depth) ||
    (colorType === 3 && !palette) ||
    compression !== 0 ||
    filter !== 0 ||
    interlace !== 0
  )
    return false;
  const rowBytes = Math.ceil((width * channelCount[colorType]! * depth) / 8);
  const expected = height * (1 + rowBytes);
  let raw: Buffer;
  try {
    raw = NodeZlib.inflateSync(Buffer.concat(data), { maxOutputLength: expected + 1 });
  } catch {
    return false;
  }
  if (raw.length !== expected) return false;
  for (let row = 0; row < height; row++) if (raw[row * (1 + rowBytes)]! > 4) return false;
  return true;
}

async function readBounded(file: string): Promise<Buffer> {
  const handle = await NodeFSP.open(file, "r");
  try {
    const { size } = await handle.stat();
    if (size < 57 || size > PLUGIN_PREVIEW_MAX_FRAME_BYTES) throw new Error("size");
    const bytes = Buffer.alloc(size);
    const { bytesRead } = await handle.read(bytes, 0, size, 0);
    if (bytesRead !== size) throw new Error("short");
    return bytes;
  } finally {
    await handle.close();
  }
}

/** Exact selection: the PID must list this window once, and nothing else is ever targeted. */
async function selectWindow(selected: PeekabooWindow, signal: AbortSignal | undefined) {
  let listed: typeof listOutput.Type;
  try {
    listed = decode(
      listOutput,
      await run(selected, ["window", "list", "--pid", selected.pid], signal),
      "window-lost",
    );
  } catch {
    throw new PeekabooWindowError({ reason: "window-lost" });
  }
  const matches = listed.data.windows.filter(
    (candidate) => String(candidate.window_id) === selected.windowId,
  );
  if (String(listed.data.target_application_info.pid) !== selected.pid || matches.length !== 1)
    throw new PeekabooWindowError({ reason: "window-lost" });
}

/** One bounded capture of the selected window. It never retries. */
export async function capturePeekabooWindow(
  input: PeekabooWindow,
  options: PeekabooOptions = {},
): Promise<PeekabooCapture> {
  const selected = peekabooWindow(input);
  if (selected === undefined) throw new PeekabooWindowError({ reason: "invalid-selection" });
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This standalone native proof checks the OS that will spawn the CLI.
  if ((options.platform ?? NodeOS.platform()) !== "darwin")
    throw new PeekabooWindowError({ reason: "unsupported-host" });
  await selectWindow(selected, options.signal);

  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-peekaboo-"));
  try {
    const file = NodePath.join(directory, "window.png");
    let output: typeof seeOutput.Type;
    try {
      output = decode(
        seeOutput,
        await run(
          selected,
          [
            "see",
            "--pid",
            selected.pid,
            "--window-id",
            selected.windowId,
            "--no-elements",
            "--format",
            "png",
            "--path",
            file,
          ],
          options.signal,
        ),
        "capture-failed",
      );
    } catch {
      throw new PeekabooWindowError({ reason: "capture-failed" });
    }
    const [saved] = output.data.files;
    const { coordinates } = output.data.observations[0];
    const [[x, y], [width, height]] = coordinates.logical_bounds;
    const pixels = coordinates.image_size_pixels;
    const scale = coordinates.scale_factor;
    if (
      String(saved.window_id) !== selected.windowId ||
      saved.path !== file ||
      width <= 0 ||
      height <= 0 ||
      Math.abs(width * scale - pixels.width) > 1 ||
      Math.abs(height * scale - pixels.height) > 1
    )
      throw new PeekabooWindowError({ reason: "invalid-image" });
    const bytes = await readBounded(file).catch(() => {
      throw new PeekabooWindowError({ reason: "invalid-image" });
    });
    if (!decodesAsPng(bytes, pixels.width, pixels.height))
      throw new PeekabooWindowError({ reason: "invalid-image" });
    return {
      bytes: Uint8Array.from(bytes),
      contentType: "image/png",
      width: pixels.width,
      height: pixels.height,
      snapshotId: output.data.snapshot_id,
      geometry: {
        coordinateSystem: "window",
        origin: { x, y },
        logicalSize: { width, height },
        pixelScale: scale,
        rotation: 0,
      },
    };
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
}

export async function clickObservedPeekabooWindow(
  selected: PeekabooWindow,
  observation: typeof PeekabooClickReceipt.Type,
  { x, y }: ReturnType<typeof peekabooPoint>,
  options: PeekabooOptions = {},
) {
  const { width, height } = observation.logicalSize;
  if (!point.test(`${x},${y}`) || x >= width || y >= height)
    throw new PeekabooWindowError({ reason: "invalid-point" });
  try {
    const { data } = decode(
      clickOutput,
      await run(
        selected,
        [
          "click",
          "--pid",
          selected.pid,
          "--window-id",
          selected.windowId,
          "--snapshot",
          observation.snapshotId,
          "--at",
          `${x},${y}`,
        ],
        options.signal,
      ),
      "input-uncertain",
    );
    if (
      String(data.targetWindowId) !== selected.windowId ||
      data.inputCoordinates.x !== x ||
      data.inputCoordinates.y !== y
    )
      throw new PeekabooWindowError({ reason: "input-uncertain" });
  } catch {
    throw new PeekabooWindowError({ reason: "input-uncertain" });
  }
}

export async function clickPeekabooWindow(
  input: PeekabooWindow,
  at: string,
  options: PeekabooOptions = {},
) {
  const point = peekabooPoint(at);
  const before = await capturePeekabooWindow(input, options);
  await clickObservedPeekabooWindow(
    input,
    { snapshotId: before.snapshotId, logicalSize: before.geometry.logicalSize },
    point,
    options,
  );
  try {
    return { before, after: await capturePeekabooWindow(input, options) };
  } catch {
    throw new PeekabooWindowError({ reason: "reobserve-failed" });
  }
}
