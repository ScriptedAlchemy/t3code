// oxlint-disable effecttsgo/node-builtin-import -- Federated adapters run without host filesystem or process services.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import {
  PLUGIN_PREVIEW_MAX_FRAME_BYTES,
  PluginPreviewError,
  type NativePreviewFailure,
  type PluginPreviewTarget,
} from "@t3tools/contracts";
import type { FeaturePreviewImplementation } from "@t3tools/plugin-api/feature-preview";
import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { PNG } from "pngjs";
import { preview } from "./release.ts";

type Failure = typeof NativePreviewFailure.Type;
const run = NodeUtil.promisify(NodeChildProcess.execFile);
const positive = Schema.Int.check(Schema.isGreaterThan(0));
const identity = {
  pid: positive,
  process_start_identity_decimal: Schema.String,
  window_id: positive,
};
const envelope = Schema.Struct({
  success: Schema.Literal(true),
  effect: Schema.optionalKey(Schema.String),
  outcome: Schema.optionalKey(Schema.Unknown),
  target_identity: Schema.optionalKey(
    Schema.Struct({ ...identity, kind: Schema.Literal("window") }),
  ),
  target_receipt: Schema.optionalKey(
    Schema.Struct({ ...identity, process_start_identity: Schema.BigInt }),
  ),
  error: Schema.optionalKey(Schema.Never),
  data: Schema.Unknown,
});
const json = Schema.decodeUnknownEffect(
  Schema.fromJsonString(envelope, {
    // The receipt repeats the process generation as a UInt64 beyond JS integer precision.
    reviver: (key, value: unknown, context) =>
      key === "process_start_identity" && typeof value === "number" && context?.source
        ? BigInt(context.source)
        : value,
  }),
);
const listedBounds = Schema.Struct({
  x: Schema.Int,
  y: Schema.Int,
  width: positive,
  height: positive,
});
const dimension = Schema.Finite.check(Schema.isGreaterThan(0));
const bounds = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: dimension,
  height: dimension,
});
const appList = Schema.Struct({
  apps: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      pid: positive,
      process_start_identity_decimal: Schema.optionalKey(Schema.String),
    }),
  ),
});
const windowList = Schema.Struct({
  target_application_info: Schema.Struct({ pid: positive }),
  windows: Schema.Array(
    Schema.Struct({
      window_title: Schema.String,
      window_id: Schema.optionalKey(positive),
      bounds: Schema.optionalKey(listedBounds),
    }),
  ),
});
const permissions = Schema.Struct({
  source: Schema.Literal("bridge"),
  permissions: Schema.Array(Schema.Struct({ name: Schema.String, isGranted: Schema.Boolean })),
});
const pair = Schema.Tuple([Schema.Finite, Schema.Finite]);
const rect = Schema.Tuple([pair, pair]);
const readBounds = ([[x, y], [width, height]]: typeof rect.Type) => ({ x, y, width, height });
const isObservationOutcome = Schema.is(
  Schema.Struct({
    state: Schema.Literals(["confirmed_change", "confirmed_no_change", "dispatched_unverified"]),
    effect: Schema.Literals(["confirmed", "unverifiable"]),
    refusal_reason: Schema.optionalKey(Schema.Never),
  }),
);
const snapshot = Schema.String.check(Schema.isPattern(/^ps1_[a-f0-9]{32}$/));
const captureResult = Schema.Struct({
  files: Schema.Tuple([
    Schema.Struct({
      window_id: positive,
      path: Schema.String,
      mime_type: Schema.Literal("image/png"),
    }),
  ]),
  snapshot_id: snapshot,
  observations: Schema.Tuple([
    Schema.Struct({
      target: Schema.optionalKey(
        Schema.Struct({
          window_id: Schema.optionalKey(positive),
          bounds: Schema.optionalKey(rect),
          resolved_kind: Schema.optionalKey(Schema.String),
        }),
      ),
      coordinates: Schema.Struct({
        coordinate_space: Schema.Literal("global_display_points"),
        logical_bounds: rect,
        image_size_pixels: Schema.Struct({ width: positive, height: positive }),
        scale_factor: Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(16)),
      }),
    }),
  ]),
});
const receipt = Schema.fromJsonString(
  Schema.Struct({
    snapshot,
    appId: Schema.String,
    windowId: Schema.String,
    bounds,
    captured: Schema.Finite,
  }),
);
const point = Schema.Struct({ x: Schema.Finite, y: Schema.Finite });
const windowRelative = Schema.Literal("window_relative");
const isClick = Schema.is(
  Schema.Struct({
    targetWindowId: positive,
    deliveryMode: Schema.Literal("background"),
    clickType: Schema.Literal("single"),
    clickedElement: Schema.optionalKey(Schema.Never),
    modifiers: Schema.optionalKey(Schema.Never),
    coordinateSpace: windowRelative,
    inputCoordinates: point,
    screenCoordinates: point,
    clickLocation: point,
    targetPoint: Schema.Struct({
      source: Schema.Literal("coordinates"),
      elementId: Schema.optionalKey(Schema.Never),
      original: point,
      resolved: point,
      snapshotId: Schema.optionalKey(snapshot),
      windowAdjustment: Schema.optionalKey(Schema.Never),
      coordinate: Schema.Struct({
        coordinateSpace: windowRelative,
        input: point,
        resolved: point,
        targetPID: positive,
        targetWindow: Schema.Struct({ windowID: positive, bounds }),
      }),
    }),
  }),
);
// Peekaboo 4.9.12 also reports success for dispatched_unverified. Only the
// projected action outcome can confirm an exact-window background click.
const isConfirmedChange = Schema.is(
  Schema.Struct({
    state: Schema.Literal("confirmed_change"),
    effect: Schema.Literal("confirmed"),
    route: Schema.Literal("bridge"),
    evidence: Schema.Literal("verified_change"),
    delivery_mode: Schema.Literal("background"),
    delivery_mechanism: Schema.Literals([
      "accessibility_action",
      "accessibility_value",
      "window_targeted_events",
    ]),
    dispatch_state: Schema.Literal("dispatched"),
    dispatched_unit_count: positive,
    mutation_dispatched: Schema.Literal(true),
    retry_safety: Schema.Literal("not_applicable"),
    retry_safe: Schema.Literal(false),
    requires_fresh_observation: Schema.Literal(false),
    escalation: Schema.Literal("none"),
    refusal_reason: Schema.optionalKey(Schema.Never),
  }).check(
    Schema.makeFilter(
      (outcome) =>
        outcome.dispatched_unit_count ===
        (outcome.delivery_mechanism === "window_targeted_events" ? 3 : 1),
    ),
  ),
);

export interface PeekabooHost {
  readonly platform: string;
  readonly execute: (args: ReadonlyArray<string>, signal: AbortSignal) => Promise<string>;
}

export const localHost: PeekabooHost = {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- This Node remote always runs on the execution host.
  platform: NodeOS.platform(),
  execute: async (args, signal) => {
    // Do not resolve executables from a project's working directory or PATH.
    const executable =
      NodeOS.machine() === "arm64" ? "/opt/homebrew/bin/peekaboo" : "/usr/local/bin/peekaboo";
    // Snapshot references belong to one long-lived producer, including across CLI invocations.
    const home = NodeOS.userInfo().homedir;
    const socket = NodePath.join(home, "Library/Application Support/Peekaboo/bridge.sock");
    const result = await run(executable, [...args, "--bridge-socket", socket, "--json"], {
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      signal,
      timeout: 5000,
      maxBuffer: 1024 * 1024,
      killSignal: "SIGKILL",
    });
    return result.stdout;
  },
};

const osPermissions = [
  ["Screen Recording", "screen-recording"],
  ["Accessibility", "accessibility"],
  ["Event Synthesizing", "event-synthesizing"],
] as const;
const failed = (reason: Failure) => Effect.fail(reason);
const unrecognized = () => "peekaboo-incompatible" as const;
const nativeError = (reason: Failure | PluginPreviewError) =>
  typeof reason === "string" ? new PluginPreviewError({ code: "capture", reason }) : reason;
// Exact-window see publishes a receipt even without an outcome. Background click
// also projects the same target as target_identity.
const matchesTarget = (
  response: typeof envelope.Type,
  target: PluginPreviewTarget,
  command: "see" | "click",
) => {
  const { target_identity: projected, target_receipt: received } = response;
  return (
    received !== undefined &&
    String(received.window_id) === target.targetId &&
    received.pid + "." + received.process_start_identity_decimal === target.sourceSessionId &&
    String(received.process_start_identity) === received.process_start_identity_decimal &&
    (projected === undefined
      ? command === "see"
      : projected.pid === received.pid &&
        projected.window_id === received.window_id &&
        projected.process_start_identity_decimal === received.process_start_identity_decimal)
  );
};
// The product can be one representable number above or below the integer pixel count.
const matchesPixels = (size: number, scale: number, pixels: number) =>
  Math.abs(size * scale - pixels) <= Number.EPSILON * pixels;
const at = (value: typeof point.Type, x: number, y: number) => value.x === x && value.y === y;
const matchesBounds = (a: typeof bounds.Type, b: typeof bounds.Type) =>
  at(a, b.x, b.y) && a.width === b.width && a.height === b.height;
// Peekaboo 4.9.12 window list uses Swift Int(CGFloat), truncating toward zero.
// Only the list loses precision. The Bridge checks the original snapshot's exact CGRect at click.
const matchesList = (exact: typeof bounds.Type, listed: typeof listedBounds.Type) =>
  Math.trunc(exact.x) === listed.x &&
  Math.trunc(exact.y) === listed.y &&
  Math.trunc(exact.width) === listed.width &&
  Math.trunc(exact.height) === listed.height;

const readPng = async (file: string, width: number, height: number) => {
  if (width > 8192 || height > 8192 || width * height > 33_554_432)
    throw new Error("Invalid frame size");
  const handle = await NodeFSP.open(file, "r");
  try {
    const { size } = await handle.stat();
    if (size < 33 || size > PLUGIN_PREVIEW_MAX_FRAME_BYTES) throw new Error("Invalid PNG length");
    const bytes = Buffer.alloc(size);
    const { bytesRead } = await handle.read(bytes);
    if (
      bytesRead !== size ||
      bytes.readUInt32BE(8) !== 13 ||
      bytes.readUInt32BE(12) !== 0x49484452 ||
      bytes.readUInt32BE(16) !== width ||
      bytes.readUInt32BE(20) !== height
    )
      throw new Error("Invalid PNG header");
    await new Promise<void>((resolve, reject) => {
      new PNG({ checkCRC: true }).parse(bytes, (error) => (error ? reject(error) : resolve()));
    });
    return new Uint8Array(bytes);
  } finally {
    await handle.close();
  }
};

export function makePeekaboo(host: PeekabooHost) {
  const execute = (args: string[], failure: Failure) =>
    Effect.tryPromise({
      try: (signal) => host.execute(args, signal),
      catch: (error): Failure =>
        error instanceof Error && "code" in error && error.code === "ENOENT"
          ? "peekaboo-not-installed"
          : failure,
    }).pipe(Effect.flatMap((output) => json(output).pipe(Effect.mapError(() => failure))));
  const command = <A>(
    args: string[],
    schema: Schema.Codec<A, unknown>,
    failure: Failure = "peekaboo-incompatible",
  ) =>
    execute(args, failure).pipe(
      Effect.flatMap(({ data }) =>
        Schema.decodeUnknownEffect(schema)(data).pipe(Effect.mapError(unrecognized)),
      ),
    );
  // Reads the Bridge's grants. Peekaboo never prompts for a status read.
  const grants = Effect.gen(function* () {
    if (host.platform !== "darwin") return yield* failed("unsupported-host");
    const status = yield* command(
      ["permissions", "status"],
      permissions,
      "peekaboo-bridge-unavailable",
    );
    return osPermissions.map(([name, permission]) => ({
      permission,
      granted: status.permissions.some((p) => p.name === name && p.isGranted),
    }));
  });
  const ready = Effect.gen(function* () {
    const missing = (yield* grants).find((grant) => !grant.granted);
    if (missing) return yield* failed(`${missing.permission}-denied`);
  });
  const apps = Effect.gen(function* () {
    yield* ready;
    const { apps } = yield* command(["app", "list"], appList);
    const selectable = apps.flatMap((app) => {
      const generation = app.process_start_identity_decimal;
      return generation && /^[1-9]\d{0,19}$/.test(generation)
        ? [{ appId: app.pid + "." + generation, name: app.name.slice(0, 128), pid: app.pid }]
        : [];
    });
    if (apps.length && !selectable.length) return yield* failed("peekaboo-incompatible");
    return selectable;
  });
  const windows = Effect.fn("Peekaboo.windows")(function* (appId: string) {
    const app = (yield* apps).find((a) => a.appId === appId);
    if (!app) return yield* failed("window-lost");
    const result = yield* command(
      ["window", "list", "--pid", String(app.pid)],
      windowList,
      "window-lost",
    );
    if (result.target_application_info.pid !== app.pid) return yield* failed("window-lost");
    return result.windows.flatMap((w) =>
      w.window_id && w.bounds
        ? [
            {
              id: String(w.window_id),
              bounds: w.bounds,
              pid: String(app.pid),
              title: (app.name + ": " + w.window_title).slice(0, 256),
            },
          ]
        : [],
    );
  });
  const resolve = Effect.fn("Peekaboo.resolve")(function* (target: PluginPreviewTarget) {
    const rows = (yield* windows(target.sourceSessionId)).filter((w) => w.id === target.targetId);
    if (rows.length !== 1) return yield* failed("window-lost");
    const row = rows[0]!;
    return { bounds: row.bounds, pid: row.pid, args: ["--pid", row.pid, "--window-id", row.id] };
  });
  const capture = Effect.fn("Peekaboo.capture")(function* ({
    target,
    purpose,
    authorize,
  }: Parameters<FeaturePreviewImplementation["capture"]>[0]) {
    const selected = yield* resolve(target);
    const directory = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-peekaboo-")),
        catch: unrecognized,
      }),
      (dir) => Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true })),
    );
    const file = NodePath.join(directory, "window.png");
    const captured = yield* Clock.currentTimeMillis;
    yield* authorize;
    const response = yield* execute(
      ["see", ...selected.args, "--no-elements", "--format", "png", "--path", file],
      "window-lost",
    );
    if (!matchesTarget(response, target, "see")) return yield* failed("window-lost");
    if (response.outcome !== undefined || response.effect !== undefined) {
      const { effect, outcome } = response;
      if (
        !isObservationOutcome(outcome) ||
        outcome.effect !== effect ||
        (effect === "unverifiable") !== (outcome.state === "dispatched_unverified")
      )
        return yield* failed("peekaboo-incompatible");
    }
    const result = yield* Schema.decodeUnknownEffect(captureResult)(response.data).pipe(
      Effect.mapError(unrecognized),
    );
    const saved = result.files[0];
    const { coordinates, target: observed } = result.observations[0];
    if (
      String(saved.window_id) !== target.targetId ||
      saved.path !== file ||
      (observed?.resolved_kind !== undefined && observed.resolved_kind !== "window-id") ||
      (observed?.window_id !== undefined && observed.window_id !== saved.window_id)
    )
      return yield* failed("window-lost");
    const exact = readBounds(coordinates.logical_bounds);
    const { x, y, width, height } = exact;
    const pixels = coordinates.image_size_pixels;
    const scale = coordinates.scale_factor;
    if (
      (observed?.bounds && !matchesBounds(exact, readBounds(observed.bounds))) ||
      !matchesList(exact, selected.bounds)
    )
      return yield* failed("window-changed");
    if (!matchesPixels(width, scale, pixels.width) || !matchesPixels(height, scale, pixels.height))
      return yield* failed("invalid-image");
    const bytes = yield* Effect.tryPromise({
      try: () => readPng(file, pixels.width, pixels.height),
      catch: () => "invalid-image" as const,
    });
    const current = yield* resolve(target);
    if (!matchesList(exact, current.bounds)) return yield* failed("window-changed");
    return {
      ...pixels,
      bytes,
      contentType: "image/png" as const,
      capturedAt: DateTime.formatIso(DateTime.makeUnsafe(captured)),
      geometry: {
        coordinateSystem: "window" as const,
        origin: { x, y },
        logicalSize: { width, height },
        pixelScale: scale,
        rotation: 0 as const,
      },
      ...(purpose === "agent" && {
        receipt: yield* Schema.encodeEffect(receipt)({
          appId: target.sourceSessionId,
          windowId: target.targetId,
          snapshot: result.snapshot_id,
          bounds: exact,
          captured,
        }).pipe(Effect.mapError(unrecognized)),
      }),
    };
  }, Effect.mapError(nativeError));
  const click = Effect.fn("Peekaboo.click")(function* ({
    target,
    receipt: token,
    x,
    y,
    authorize,
  }: Parameters<NonNullable<FeaturePreviewImplementation["click"]>>[0]) {
    const frame = yield* Schema.decodeEffect(receipt)(token).pipe(
      Effect.mapError(() => "stale-observation" as const),
    );
    if (frame.appId !== target.sourceSessionId || frame.windowId !== target.targetId)
      return yield* failed("window-lost");
    if (
      !Number.isInteger(x) ||
      !Number.isInteger(y) ||
      x < 0 ||
      y < 0 ||
      x >= frame.bounds.width ||
      y >= frame.bounds.height
    )
      return yield* failed("invalid-point");
    const selected = yield* resolve(target);
    if (!matchesList(frame.bounds, selected.bounds)) return yield* failed("window-changed");
    yield* authorize;
    const age = (yield* Clock.currentTimeMillis) - frame.captured;
    if (age < 0 || age > 10_000) return yield* failed("stale-observation");
    const response = yield* execute(
      ["click", ...selected.args, "--snapshot", frame.snapshot, "--at", x + "," + y],
      "input-unconfirmed",
    ).pipe(
      Effect.mapError((reason) => new PluginPreviewError({ code: "input-uncertain", reason })),
    );
    const { data, effect, outcome } = response;
    const uncertain = new PluginPreviewError({
      code: "input-uncertain",
      reason: "input-unconfirmed",
    });
    if (
      effect !== "confirmed" ||
      !isConfirmedChange(outcome) ||
      !matchesTarget(response, target, "click") ||
      !isClick(data)
    )
      return yield* uncertain;
    const { targetPoint } = data;
    const { coordinate } = targetPoint;
    const { targetPID, targetWindow } = coordinate;
    if (
      String(data.targetWindowId) !== target.targetId ||
      (targetPoint.snapshotId !== undefined && targetPoint.snapshotId !== frame.snapshot) ||
      String(targetPID) !== selected.pid ||
      targetWindow.windowID !== data.targetWindowId ||
      !matchesBounds(targetWindow.bounds, frame.bounds) ||
      ![data.inputCoordinates, targetPoint.original, coordinate.input].every((p) => at(p, x, y)) ||
      ![
        data.screenCoordinates,
        data.clickLocation,
        targetPoint.resolved,
        coordinate.resolved,
      ].every((p) => at(p, frame.bounds.x + x, frame.bounds.y + y))
    )
      return yield* uncertain;
  }, Effect.mapError(nativeError));
  return {
    apps,
    windows,
    implementation: {
      declaration: preview,
      capture,
      click,
      readiness: grants.pipe(Effect.mapError(nativeError)),
    },
  };
}
