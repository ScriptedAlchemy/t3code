import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { DeviceError, type Device, type DeviceOptions } from "./device.ts";

const nativeEditors = <Node extends (typeof Snapshot.Type)["data"]["nodes"][number]>(
  nodes: ReadonlyArray<Node>,
) =>
  nodes.filter(
    (node) =>
      node.editable === true &&
      node.enabled === true &&
      (node.visibleToUser === true || node.hittable === true) &&
      node.rect !== undefined &&
      Object.values(node.rect).every(Number.isFinite) &&
      node.rect.width > 0 &&
      node.rect.height > 0,
  );

export const reconcileNativeDraft = Effect.fn("nativeDevice.reconcileNativeDraft")(function* (
  device: Pick<Device, "state" | "nodes">,
  error: DeviceError,
  target: { readonly environmentId: string; readonly threadId: string },
  text: string,
) {
  if (error.nativeCode !== "TEXT_INPUT_COMMIT_NOT_OBSERVED") return yield* error;
  const state = yield* device.state;
  const key = `${target.environmentId}:${target.threadId}`;
  if (
    state.route?.name !== "Thread" ||
    state.route.params.environmentId !== target.environmentId ||
    state.route.params.threadId !== target.threadId ||
    state.composer.key !== key ||
    state.composer.draft !== text ||
    state.composer.drafts[key] !== text ||
    state.composer.error !== null
  )
    return yield* error;
  // XCTest can miss an already committed fill. Reconcile from a fresh native snapshot and the
  // exact thread's draft; never replay the input or accept only the JavaScript editor props.
  const editors = nativeEditors(yield* device.nodes);
  if (editors.length !== 1 || editors[0]!.value !== text) return yield* error;
});

const Snapshot = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Struct({
      nodes: Schema.Array(
        Schema.Struct({
          editable: Schema.optional(Schema.Boolean),
          enabled: Schema.optional(Schema.Boolean),
          visibleToUser: Schema.optional(Schema.Boolean),
          hittable: Schema.optional(Schema.Boolean),
          rect: Schema.optional(
            Schema.Struct({
              x: Schema.Number,
              y: Schema.Number,
              width: Schema.Number,
              height: Schema.Number,
            }),
          ),
        }),
      ),
    }),
  }),
);
const decodeSnapshot = Schema.decodeUnknownEffect(Snapshot);

export const waitForNativeEditor = Effect.fn("nativeDevice.waitForNativeEditor")(function* (
  options: DeviceOptions,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const observe = Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(options.agentDevice, ["snapshot", "--json", ...options.targetArgs], {
          stdin: "ignore",
          killSignal: "SIGKILL",
        }),
      );
      const [stdout, stderr, code] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(child.stdout)),
          Stream.mkString(Stream.decodeText(child.stderr)),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      if (Number(code) !== 0)
        return yield* new DeviceError({
          message: `Cannot observe the native editor: agent-device exited ${code}: ${stderr.trim() || stdout.trim()}`,
        });
      const snapshot = yield* decodeSnapshot(stdout).pipe(
        Effect.mapError(
          (cause) =>
            new DeviceError({ message: "The native editor snapshot was malformed.", cause }),
        ),
      );
      const editors = nativeEditors(snapshot.data.nodes);
      if (editors.length > 1)
        return yield* new DeviceError({
          message: `Expected one native composer editor; observed ${editors.length}.`,
        });
      return editors[0];
    }),
  );
  // The JS feed can be ready before its native editor appears. A shared deadline also cancels
  // a pending snapshot process; no fill is attempted until a usable native target is observed.
  const editor = yield* observe.pipe(
    Effect.repeat({ while: (node) => node === undefined, schedule: Schedule.spaced("250 millis") }),
    Effect.timeoutOrElse({
      duration: "60 seconds",
      orElse: () =>
        Effect.fail(
          new DeviceError({
            message: "The actual native composer was not editable within 60 seconds.",
          }),
        ),
    }),
    Effect.mapError((error) =>
      error._tag === "DeviceError"
        ? error
        : new DeviceError({ message: `Cannot observe the native editor: ${error.message}` }),
    ),
  );
  return { rect: editor!.rect! };
});
