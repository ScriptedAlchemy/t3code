import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { DeviceError, type DeviceOptions } from "./device.ts";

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
      const editors = snapshot.data.nodes.filter(
        (node) =>
          node.editable === true &&
          node.enabled === true &&
          (node.visibleToUser === true || node.hittable === true) &&
          node.rect !== undefined &&
          Object.values(node.rect).every(Number.isFinite) &&
          node.rect.width > 0 &&
          node.rect.height > 0,
      );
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
