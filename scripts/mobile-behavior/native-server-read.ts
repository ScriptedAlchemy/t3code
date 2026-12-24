// oxlint-disable effecttsgo/global-json-in-effect -- Quotes selector, probe and diagnostic strings.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { DeviceError, type Device } from "./device.ts";

const READ_BUTTON = "Read server thread context";
const REFUSAL = "Server read: ";
/** The fixture's result once its page has no live server session. */
export const SERVER_READ_UNAVAILABLE = `${REFUSAL}unavailable`;

/**
 * Taps the fixture's read once and waits for `expected`. The page keeps its last result until the
 * next one lands, so an older context only means the read is pending; another refusal is final.
 */
export const readServerContext = Effect.fn("nativeServerRead.read")(function* (
  device: Pick<Device, "nodes" | "runOnce">,
  expected: string,
) {
  yield* device.runOnce(["press", `label=${JSON.stringify(READ_BUTTON)}`]);
  const deadline = (yield* Clock.currentTimeMillis) + 60_000;
  while (true) {
    const texts = (yield* device.nodes).flatMap((node) =>
      [node.label, node.value].filter((text) => text !== undefined),
    );
    if (texts.includes(expected)) return;
    const refusal = texts.find((text) => text.startsWith(REFUSAL));
    if (refusal !== undefined)
      return yield* new DeviceError({
        message: `Expected "${expected}"; the page shows "${refusal}".`,
      });
    if ((yield* Clock.currentTimeMillis) >= deadline)
      return yield* new DeviceError({
        message: `The page never showed "${expected}". Visible: ${JSON.stringify(texts)}`,
      });
    yield* Effect.sleep("500 millis");
  }
});

/** Waits for the app itself to notice; a tap before then races the closing socket. */
export const waitForServerDisconnect = Effect.fn("nativeServerRead.waitForDisconnect")(function* (
  device: Pick<Device, "evaluate">,
  environmentId: string,
) {
  const deadline = (yield* Clock.currentTimeMillis) + 60_000;
  while (true) {
    const phase = yield* device.evaluate(
      `__t3Behavior.connectionPhase(${JSON.stringify(environmentId)})`,
    );
    if (typeof phase === "string" && phase !== "connected") return phase;
    if ((yield* Clock.currentTimeMillis) >= deadline)
      return yield* new DeviceError({
        message: `The app never noticed its server stopped. Connection phase: ${String(phase)}.`,
      });
    yield* Effect.sleep("500 millis");
  }
});
