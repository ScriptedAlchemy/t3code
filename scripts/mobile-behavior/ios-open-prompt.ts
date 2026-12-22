import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import { APP_ID, SCHEME, DeviceError, type AxNode, type Device } from "./device.ts";

const TITLE = "Open in “T3 Code Dev”?";
const TITLE_SELECTOR = `label=${JSON.stringify(TITLE)}`;
/** No screen read completed, and nothing was pressed, within one launch window. */
export const IOS_LAUNCH_READ_TIMEOUT = "IOS_LAUNCH_READ_TIMEOUT";
const MAX_READ_MILLIS = 20_000;

/** A read that `runOnce` killed, or XCTest gave up on, while the launching app was busy. */
const readTimedOut = (error: DeviceError) =>
  error.message.endsWith(" ETIMEDOUT") || error.message.includes("MAIN_THREAD_TIMEOUT");

/** A ready JS route can be covered by the OS confirmation, including after a public link. */
export const acceptIosOpenPrompt = Effect.fn("device.acceptIosOpenPrompt")(function* (
  device: Pick<Device, "snapshotOnce" | "runOnce">,
  launch: { readonly appId: string; readonly url: string },
  target?: { readonly label: string; readonly enabled: boolean },
) {
  if (launch.appId !== APP_ID || URL.parse(launch.url)?.protocol !== `${SCHEME}:`)
    return yield* new DeviceError({ message: "The iOS launch must target T3 Code Dev." });

  const deadline = (yield* Clock.currentTimeMillis) + 60_000;
  const timeoutError = () =>
    observations.length === 0 && openRef === undefined
      ? new DeviceError({
          message: "No iOS screen read completed within 60 seconds; nothing was pressed.",
          nativeCode: IOS_LAUNCH_READ_TIMEOUT,
        })
      : new DeviceError({ message: "The iOS launch target was not ready within 60 seconds." });
  const remaining = Clock.currentTimeMillis.pipe(
    Effect.flatMap((now) =>
      now < deadline ? Effect.succeed(deadline - now) : Effect.fail(timeoutError()),
    ),
  );
  const observations: Array<ReadonlyArray<AxNode>> = [];
  let openRef: string | undefined;
  const inspect = Effect.fn("device.inspectIosLaunch")(function* () {
    // A read cannot touch the screen, so a stalled one may be repeated until Open is pressed.
    const snapshot = yield* device.snapshotOnce(Math.min(yield* remaining, MAX_READ_MILLIS)).pipe(
      Effect.catchIf(
        (error) =>
          error.message.includes("APP_NOT_RUNNING") ||
          (openRef === undefined && readTimedOut(error)),
        () => Effect.succeed(null),
      ),
    );
    if (!snapshot) return false;
    observations.push(snapshot);
    const alerts = snapshot.filter((node) => node.type === "Alert" || node.kind === "alert");
    if (alerts.length > 0) {
      const alert = alerts[0]!;
      if (
        alerts.length !== 1 ||
        alert.label !== TITLE ||
        alert.enabled !== true ||
        alert.index === undefined
      )
        return yield* new DeviceError({
          message: "An unexpected iOS alert blocks the requested T3 Code Dev launch.",
        });
      if (openRef !== undefined)
        return yield* new DeviceError({
          message: "The accepted iOS launch alert reappeared; Open will not be replayed.",
        });

      const buttons = snapshot.filter(
        (node) =>
          node.parentIndex === alert.index && (node.type === "Button" || node.kind === "button"),
      );
      const open = buttons.filter((node) => node.label === "Open");
      const cancel = buttons.filter((node) => node.label === "Cancel");
      if (
        buttons.some((node) => node.label !== "Open" && node.label !== "Cancel") ||
        open.length > 1 ||
        cancel.length > 1
      )
        return yield* new DeviceError({
          message: "The T3 Code Dev launch alert has unexpected or ambiguous controls.",
        });
      if (
        open.length !== 1 ||
        cancel.length !== 1 ||
        !buttons.every(
          (node) => node.enabled === true && node.hittable === true && Boolean(node.ref),
        )
      )
        return false;

      openRef = open[0]!.ref!;
      // A pool transport failure may follow a successful native touch. Never retry this mutation.
      yield* device.runOnce(["press", `@${openRef}`], yield* remaining);
      yield* device.runOnce(
        ["wait", "absent", TITLE_SELECTOR, "15000"],
        Math.min(20_000, yield* remaining),
      );
    }
    if (
      target &&
      (alerts.length > 0 ||
        !snapshot.some(
          (node) =>
            node.label === target.label &&
            node.enabled === target.enabled &&
            node.hittable === true,
        ))
    )
      return false;
    return true;
  });
  yield* inspect().pipe(
    Effect.repeat({ while: (ready) => !ready, schedule: Schedule.spaced("250 millis") }),
    Effect.timeoutOrElse({
      duration: "60 seconds",
      orElse: () => Effect.fail(timeoutError()),
    }),
  );
  return {
    decision: openRef === undefined ? ("absent" as const) : ("accepted" as const),
    openRef,
    nodes: observations[0]!,
    observations,
  };
});
