import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import { APP_ID, SCHEME, DeviceError, type AxNode, type Device } from "./device.ts";

const TITLE = "Open in “T3 Code Dev”?";

interface AlertReading {
  readonly message: string;
  readonly items: ReadonlyArray<string>;
}

const readAlert = (output: string): AlertReading | null => {
  const { success, data } = JSON.parse(output) as {
    success?: boolean;
    data?: Partial<AlertReading> & { kind?: string; status?: string; alert?: unknown };
  };
  if (
    success === true &&
    data?.kind === "alertStatus" &&
    data.status === "none" &&
    data.alert === null
  )
    return null;
  return { message: data?.message ?? "", items: data?.items ?? [] };
};

const readNodes = (output: string) =>
  (JSON.parse(output) as { data: { nodes: ReadonlyArray<AxNode> } }).data.nodes;

// Older runners report an absent alert as a command failure.
const alertAbsent = (error: DeviceError) => error.message.includes("ALERT_NOT_FOUND");

/** A ready JS route can be covered by the OS confirmation, including after a public link. */
export const acceptIosOpenPromptOnce = Effect.fn("device.acceptIosOpenPrompt")(function* (
  device: Pick<Device, "runOnce">,
  launch: {
    readonly appId: string;
    readonly url: string;
    readonly promptState?: { openAttempted: boolean };
  },
  target?: { readonly label: string; readonly enabled: boolean },
) {
  if (launch.appId !== APP_ID || URL.parse(launch.url)?.protocol !== `${SCHEME}:`)
    return yield* new DeviceError({ message: "The iOS launch must target T3 Code Dev." });

  const deadline = (yield* Clock.currentTimeMillis) + 60_000;
  const timeoutError = new DeviceError({
    message: "The iOS launch target was not ready within 60 seconds.",
  });
  const readTimedOut = (error: DeviceError) =>
    error.message.includes("MAIN_THREAD_TIMEOUT") || error.message.endsWith(" ETIMEDOUT");
  const remaining = Clock.currentTimeMillis.pipe(
    Effect.flatMap((now) =>
      now < deadline ? Effect.succeed(deadline - now) : Effect.fail(timeoutError),
    ),
  );
  const promptState = launch.promptState ?? { openAttempted: false };
  const observations: Array<AlertReading | null> = [];
  let openRef: string | undefined;
  // SpringBoard owns the confirmation. XCTest can time out reading it while the app launches.
  // Reserve time for one more read if the synchronous CLI itself times out.
  const getAlert = remaining.pipe(
    Effect.flatMap((timeout) =>
      device.runOnce(["alert", "get", "--json"], Math.min(timeout, 30_000)),
    ),
    Effect.retry({ times: 1, while: readTimedOut }),
    Effect.map(readAlert),
    Effect.catchIf(alertAbsent, () => Effect.succeed(null)),
  );
  const inspect = Effect.fn("device.inspectIosLaunch")(function* () {
    const reading = yield* getAlert;
    observations.push(reading);
    if (reading !== null) {
      if (reading.message !== TITLE || reading.items.length !== 2)
        return yield* new DeviceError({
          message: "An unexpected iOS alert blocks the requested T3 Code Dev launch.",
        });
      if (!reading.items.includes("Cancel") || !reading.items.includes("Open"))
        return yield* new DeviceError({
          message: "The T3 Code Dev launch alert has unexpected or ambiguous controls.",
        });
      const timeout = yield* remaining;
      if (promptState.openAttempted)
        return yield* new DeviceError({
          message: "The accepted iOS launch alert reappeared; Open will not be replayed.",
        });

      promptState.openAttempted = true;
      openRef = "Open";
      // A pool transport failure may follow a successful native touch. Never retry this mutation.
      yield* device.runOnce(["alert", "accept"], timeout);
      const after = yield* getAlert;
      if (after?.message === TITLE)
        return yield* new DeviceError({
          message: "The accepted iOS launch alert is still on screen.",
        });
      // The alert is gone, so the target is readable now; re-inspect once on the next pass.
      return false;
    }
    if (
      target &&
      !readNodes(yield* device.runOnce(["snapshot", "--json"], yield* remaining)).some(
        (node) =>
          node.label === target.label && node.enabled === target.enabled && node.hittable === true,
      )
    )
      return false;
    return true;
  });
  yield* inspect().pipe(
    Effect.repeat({ while: (ready) => !ready, schedule: Schedule.spaced("250 millis") }),
    Effect.timeoutOrElse({
      duration: "60 seconds",
      orElse: () => Effect.fail(timeoutError),
    }),
    // Only the first read is safe to defer. A later timeout can follow a native touch.
    Effect.mapError((error) =>
      observations.length === 0 && (error === timeoutError || readTimedOut(error))
        ? new DeviceError({
            message: error.message,
            nativeCode: "IOS_ALERT_READ_TIMEOUT",
            cause: error,
          })
        : error,
    ),
  );
  return {
    decision: openRef === undefined ? ("absent" as const) : ("accepted" as const),
    openRef,
    nodes: observations[0],
    observations,
  };
});

// A required inspection gets one fresh window only if XCTest never returned an observation.
export const acceptIosOpenPrompt = (...args: Parameters<typeof acceptIosOpenPromptOnce>) =>
  acceptIosOpenPromptOnce(...args).pipe(
    Effect.retry({ times: 1, while: (error) => error.nativeCode === "IOS_ALERT_READ_TIMEOUT" }),
  );
