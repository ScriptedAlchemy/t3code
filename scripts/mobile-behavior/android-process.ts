import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { DeviceError } from "./device.ts";

export const waitForAndroidProcessExit = Effect.fn("nativeDevice.waitForAndroidProcessExit")(
  function* (serial: string, pid: number) {
    if (!Number.isSafeInteger(pid) || pid <= 0)
      return yield* new DeviceError({ message: `Invalid Android process identity: ${pid}.` });
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const observe = Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(
            "adb",
            [
              "-s",
              serial,
              "shell",
              `if test -d /proc/${pid}; then echo T3_PROCESS_PRESENT; else echo T3_PROCESS_ABSENT; fi`,
            ],
            { stdin: "ignore", killSignal: "SIGKILL" },
          ),
        );
        const [stdout, stderr, code] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(child.stdout)),
            Stream.mkString(Stream.decodeText(child.stderr)),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        if (Number(code) !== 0 || stderr.trim() !== "")
          return yield* new DeviceError({
            message: `Cannot observe Android PID ${pid}: adb exited ${code}: ${stderr.trim() || stdout.trim()}`,
          });
        const state = stdout.trim();
        if (state === "T3_PROCESS_PRESENT") return true;
        if (state === "T3_PROCESS_ABSENT") return false;
        return yield* new DeviceError({
          message: `Cannot observe Android PID ${pid}: unexpected adb response '${state}'.`,
        });
      }),
    );
    // force-stop queues process cleanup. Match agent-device's exit budget while observing the
    // exact old PID; the shared deadline also interrupts and reaps any pending adb observation.
    yield* observe.pipe(
      Effect.repeat({ while: (present) => present, schedule: Schedule.spaced("50 millis") }),
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () =>
          Effect.fail(
            new DeviceError({
              message: `Android PID ${pid} did not disappear from /proc within 10 seconds after force-stop.`,
            }),
          ),
      }),
    );
  },
  Effect.mapError((error) =>
    error._tag === "DeviceError"
      ? error
      : new DeviceError({ message: `Cannot observe Android process exit: ${error.message}` }),
  ),
);
