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
  "window-lost": "Peekaboo could not verify the selected process and window.",
  "capture-failed":
    "Peekaboo could not capture the selected window. Check window ownership and Screen Recording permission.",
  "invalid-image": "The captured image failed T3's preview image validation.",
  "invalid-point": "Provide one integer window-local x,y point inside the observed window.",
  "input-uncertain":
    "Peekaboo click outcome is uncertain. Inspect the test window before another action.",
  "reobserve-failed":
    "The click outcome is uncertain because re-observation failed. Inspect the test window.",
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
const logicalRect = Schema.Tuple([pair, pair]);
const coordinates = Schema.Struct({ x: finite, y: finite });
const snapshotId = Schema.String.check(Schema.isPattern(/^ps1_[0-9a-f]{32}$/));
const processStart = Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,19}$/));
export const PeekabooClickReceipt = Schema.fromJsonString(
  Schema.Struct({
    snapshotId,
    processStart: Schema.optionalKey(processStart),
    origin: coordinates,
    logicalSize: Schema.Struct({
      width: finite.check(Schema.isGreaterThan(0)),
      height: finite.check(Schema.isGreaterThan(0)),
    }),
  }),
);
const targetEvidence = Schema.Struct({
  target_receipt: Schema.optionalKey(
    Schema.Struct({
      pid: positive,
      window_id: Schema.optionalKey(positive),
      process_start_identity: Schema.optionalKey(finite),
      process_start_identity_decimal: Schema.optionalKey(processStart),
    }),
  ),
  target_identity: Schema.optionalKey(
    Schema.Struct({
      kind: Schema.Literal("window"),
      pid: positive,
      window_id: positive,
      process_start_identity_decimal: Schema.optionalKey(processStart),
    }),
  ),
});

function verifyTarget(
  selected: PeekabooWindow,
  { target_receipt: receipt, target_identity: identity }: typeof targetEvidence.Type,
  expectedStart?: string,
) {
  const numeric = receipt?.process_start_identity;
  const decimal = receipt?.process_start_identity_decimal;
  if (
    numeric !== undefined &&
    (numeric <= 0 ||
      (decimal === undefined ? !Number.isSafeInteger(numeric) : numeric !== Number(decimal)))
  )
    throw new PeekabooWindowError({ reason: "window-lost" });

  let start = expectedStart;
  for (const target of [receipt, identity]) {
    if (!target) continue;
    if (
      String(target.pid) !== selected.pid ||
      (target.window_id !== undefined && String(target.window_id) !== selected.windowId)
    )
      throw new PeekabooWindowError({ reason: "window-lost" });
    const reported =
      target.process_start_identity_decimal ??
      (target === receipt && numeric !== undefined ? String(numeric) : undefined);
    if (reported !== undefined && start !== undefined && reported !== start)
      throw new PeekabooWindowError({ reason: "window-lost" });
    start ??= reported;
  }
  return start;
}

const success = {
  ...targetEvidence.fields,
  success: Schema.Literal(true),
  error: Schema.optionalKey(Schema.Never),
};
const outcomeFields = {
  refusal_reason: Schema.optionalKey(Schema.Never),
  retry_safe: Schema.Literal(false),
};
const confirmed = {
  ...outcomeFields,
  effect: Schema.Literal("confirmed"),
  requires_fresh_observation: Schema.Literal(false),
  retry_safety: Schema.Literal("not_applicable"),
  escalation: Schema.Literal("none"),
};
const confirmedChange = {
  ...confirmed,
  state: Schema.Literal("confirmed_change"),
  evidence: Schema.Literal("verified_change"),
};
const unverified = {
  ...outcomeFields,
  state: Schema.Literal("dispatched_unverified"),
  effect: Schema.Literal("unverifiable"),
  evidence: Schema.Literals(["delivery_accepted", "operation_still_running"]),
  requires_fresh_observation: Schema.Literal(true),
  retry_safety: Schema.Literal("unsafe"),
  escalation: Schema.Literal("observe_before_retry"),
};
const dispatch = {
  dispatch_state: Schema.Literal("dispatched"),
  delivery_mode: Schema.Literal("background"),
  mutation_dispatched: Schema.Literal(true),
  dispatched_unit_count: Schema.optionalKey(positive),
};
const captureDispatch = {
  ...dispatch,
  route: Schema.Literal("local"),
  delivery_mechanism: Schema.Literal("capture_pipeline"),
};
const observationOutcome = Schema.Union([
  Schema.Struct({
    ...confirmed,
    state: Schema.Literal("confirmed_no_change"),
    route: Schema.Literal("local"),
    evidence: Schema.Literal("verified_no_change"),
    dispatch_state: Schema.Literal("none"),
    mutation_dispatched: Schema.Literal(false),
    dispatched_unit_count: Schema.optionalKey(Schema.Never),
    delivery_mode: Schema.optionalKey(Schema.Never),
    delivery_mechanism: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({ ...captureDispatch, ...confirmedChange }),
  Schema.Struct({ ...captureDispatch, ...unverified }),
]);
const effect = Schema.Literals(["confirmed", "unverifiable"]);
const listOutput = Schema.fromJsonString(
  Schema.Struct({
    ...success,
    effect: Schema.optionalKey(Schema.Never),
    outcome: Schema.optionalKey(Schema.Never),
    data: Schema.Struct({
      target_application_info: Schema.Struct({ pid: positive }),
      windows: Schema.Array(Schema.Struct({ window_id: Schema.optionalKey(positive) })),
    }),
  }),
);
const seeOutput = Schema.fromJsonString(
  Schema.Struct({
    ...success,
    effect: Schema.optionalKey(effect),
    outcome: Schema.optionalKey(observationOutcome),
    data: Schema.Struct({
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
          target: Schema.optionalKey(
            Schema.Struct({
              window_id: Schema.optionalKey(positive),
              bounds: Schema.optionalKey(logicalRect),
            }),
          ),
          coordinates: Schema.Struct({
            coordinate_space: Schema.Literal("global_display_points"),
            logical_bounds: logicalRect,
            image_size_pixels: Schema.Struct({ width: positive, height: positive }),
            scale_factor: finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(16)),
          }),
        }),
      ]),
    }),
  }).check(Schema.makeFilter(({ effect, outcome }) => effect === outcome?.effect)),
);
const clickDispatch = {
  ...dispatch,
  route: Schema.Literals(["local", "bridge"]),
  delivery_mechanism: Schema.Literals([
    "accessibility_action",
    "accessibility_value",
    "window_targeted_events",
  ]),
};
const clickOutput = Schema.fromJsonString(
  Schema.Struct({
    ...success,
    effect,
    outcome: Schema.Union([
      Schema.Struct({ ...clickDispatch, ...confirmedChange }),
      Schema.Struct({ ...clickDispatch, ...unverified }),
    ]),
    data: Schema.Struct({
      targetWindowId: positive,
      deliveryMode: Schema.Literal("background"),
      coordinateSpace: Schema.Literal("window_relative"),
      inputCoordinates: coordinates,
      clickLocation: coordinates,
      screenCoordinates: Schema.optionalKey(coordinates),
      clickType: Schema.optionalKey(Schema.Literal("single")),
      targetPoint: Schema.optionalKey(
        Schema.Struct({
          source: Schema.Literal("coordinates"),
          original: coordinates,
          resolved: Schema.optionalKey(coordinates),
          coordinate: Schema.optionalKey(
            Schema.Struct({
              coordinateSpace: Schema.Literal("window_relative"),
              input: coordinates,
              resolved: Schema.optionalKey(coordinates),
              targetPID: Schema.optionalKey(positive),
              targetWindow: Schema.optionalKey(
                Schema.Struct({
                  windowID: positive,
                  bounds: Schema.optionalKey(
                    Schema.Struct({ ...coordinates.fields, width: finite, height: finite }),
                  ),
                }),
              ),
            }),
          ),
        }),
      ),
    }),
  }).check(
    Schema.makeFilter(({ effect, outcome }) => {
      const units = outcome.delivery_mechanism === "window_targeted_events" ? 3 : 1;
      return (
        effect === outcome.effect &&
        (outcome.dispatched_unit_count === units ||
          (outcome.route === "local" && outcome.dispatched_unit_count === undefined))
      );
    }),
  ),
);

function verifyClick(
  selected: PeekabooWindow,
  output: typeof clickOutput.Type,
  local: typeof coordinates.Type,
  { origin, logicalSize }: Pick<PeekabooCapture["geometry"], "origin" | "logicalSize">,
  expectedStart?: string,
) {
  const { data } = output;
  const diagnostic = data.targetPoint?.coordinate;
  const bounds = diagnostic?.targetWindow?.bounds;
  const inputs = [data.inputCoordinates, data.targetPoint?.original, diagnostic?.input];
  const resolved = [
    data.clickLocation,
    data.screenCoordinates,
    data.targetPoint?.resolved,
    diagnostic?.resolved,
  ];
  if (
    String(data.targetWindowId) !== selected.windowId ||
    (diagnostic?.targetPID !== undefined && String(diagnostic.targetPID) !== selected.pid) ||
    (diagnostic?.targetWindow && String(diagnostic.targetWindow.windowID) !== selected.windowId) ||
    (bounds &&
      (bounds.x !== origin.x ||
        bounds.y !== origin.y ||
        bounds.width !== logicalSize.width ||
        bounds.height !== logicalSize.height)) ||
    inputs.some((p) => p && (p.x !== local.x || p.y !== local.y)) ||
    resolved.some((p) => p && (p.x !== origin.x + local.x || p.y !== origin.y + local.y))
  )
    throw new PeekabooWindowError({ reason: "input-uncertain" });
  return verifyTarget(selected, output, expectedStart);
}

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
  4: [8, 16],
  6: [8, 16],
};
const channelCount: Readonly<Record<number, number>> = { 0: 1, 2: 3, 4: 2, 6: 4 };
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
  let ended = false;
  let afterData = false;
  const data: Buffer[] = [];
  while (offset < bytes.length && !ended) {
    if (offset + 12 > bytes.length) return false;
    const length = bytes.readUInt32BE(offset);
    const end = offset + 8 + length;
    if (length > 0x7fffffff || end + 4 > bytes.length) return false;
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type)) return false;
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
    } else if (
      type[0] === type[0]!.toUpperCase() ||
      type === "acTL" ||
      type === "fcTL" ||
      type === "fdAT"
    ) {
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
    compression !== 0 ||
    filter !== 0 ||
    interlace !== 0
  )
    return false;
  const rowBytes = Math.ceil((width * channelCount[colorType]! * depth) / 8);
  const expected = height * (1 + rowBytes);
  let raw: Buffer;
  try {
    const options = { maxOutputLength: expected, rejectGarbageAfterEnd: true };
    raw = NodeZlib.inflateSync(Buffer.concat(data), options);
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
async function selectWindow(
  selected: PeekabooWindow,
  signal: AbortSignal | undefined,
  expectedStart?: string,
) {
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
  return verifyTarget(selected, listed, expectedStart);
}

/** One bounded capture of the selected window. It never retries. */
export async function capturePeekabooWindow(
  input: PeekabooWindow,
  options: PeekabooOptions = {},
): Promise<PeekabooCapture> {
  return (await capturePeekabooObservation(input, options)).capture;
}

export async function capturePeekabooObservation(
  input: PeekabooWindow,
  options: PeekabooOptions,
  expectedStart?: string,
) {
  const selected = peekabooWindow(input);
  if (selected === undefined) throw new PeekabooWindowError({ reason: "invalid-selection" });
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This standalone native proof checks the OS that will spawn the CLI.
  if ((options.platform ?? NodeOS.platform()) !== "darwin")
    throw new PeekabooWindowError({ reason: "unsupported-host" });
  const listedStart = await selectWindow(selected, options.signal, expectedStart);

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
    const start = verifyTarget(selected, output, listedStart);
    const { coordinates, target } = output.data.observations[0];
    const [[x, y], [width, height]] = coordinates.logical_bounds;
    const [[targetX, targetY], [targetWidth, targetHeight]] =
      target?.bounds ?? coordinates.logical_bounds;
    const pixels = coordinates.image_size_pixels;
    const scale = coordinates.scale_factor;
    if (
      String(saved.window_id) !== selected.windowId ||
      (target?.window_id !== undefined && String(target.window_id) !== selected.windowId) ||
      saved.path !== file ||
      width <= 0 ||
      height <= 0 ||
      targetX !== x ||
      targetY !== y ||
      targetWidth !== width ||
      targetHeight !== height ||
      Math.abs(width * scale - pixels.width) > Number.EPSILON * pixels.width ||
      Math.abs(height * scale - pixels.height) > Number.EPSILON * pixels.height
    )
      throw new PeekabooWindowError({ reason: "invalid-image" });
    const bytes = await readBounded(file).catch(() => {
      throw new PeekabooWindowError({ reason: "invalid-image" });
    });
    if (!decodesAsPng(bytes, pixels.width, pixels.height))
      throw new PeekabooWindowError({ reason: "invalid-image" });
    const capture: PeekabooCapture = {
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
    const receipt = {
      snapshotId: capture.snapshotId,
      origin: capture.geometry.origin,
      logicalSize: capture.geometry.logicalSize,
      ...(start !== undefined && { processStart: start }),
    };
    return { capture, receipt, selected };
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
    const output = decode(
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
    const start = verifyClick(selected, output, { x, y }, observation, observation.processStart);
    return { effect: output.effect, start };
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
  const { capture: before, receipt, selected } = await capturePeekabooObservation(input, options);
  const clicked = await clickObservedPeekabooWindow(selected, receipt, point, options);
  try {
    const { capture: after } = await capturePeekabooObservation(selected, options, clicked.start);
    return { before, after, effect: clicked.effect };
  } catch {
    throw new PeekabooWindowError({ reason: "reobserve-failed" });
  }
}
