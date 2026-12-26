import { expect, it } from "effect-rstest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  readServerContext,
  SERVER_READ_UNAVAILABLE,
  waitForServerDisconnect,
} from "./native-server-read.ts";

const page = (...screens: ReadonlyArray<string>) => {
  const presses: string[][] = [];
  let read = 0;
  return {
    presses,
    device: {
      runOnce: (args: ReadonlyArray<string>) =>
        Effect.sync(() => {
          presses.push([...args]);
          return "";
        }),
      nodes: Effect.sync(() => [{ label: screens[Math.min(read++, screens.length - 1)]! }]),
    },
  };
};

it.effect("waits past the previous result and taps the read once", () =>
  Effect.gen(function* () {
    const { device, presses } = page("acme / A", "acme / A", SERVER_READ_UNAVAILABLE);
    const reading = yield* readServerContext(device, SERVER_READ_UNAVAILABLE).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(reading);
    expect(presses).toEqual([["press", 'label="Read server thread context"']]);
  }),
);

it.effect("fails at once when the server refuses the read for another reason", () =>
  Effect.gen(function* () {
    const { device } = page("Server read: forbidden");
    const error = yield* readServerContext(device, SERVER_READ_UNAVAILABLE).pipe(Effect.flip);
    expect(error.message).toContain("Server read: forbidden");
  }),
);

it.effect("never accepts another project's context", () =>
  Effect.gen(function* () {
    const { device } = page("acme / A");
    const reading = yield* readServerContext(device, "other / A").pipe(
      Effect.flip,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* TestClock.adjust("60 seconds");
    expect((yield* Fiber.join(reading)).message).toContain('Visible: ["acme / A"]');
  }),
);

it.effect("treats an unreadable connection as unknown, not disconnected", () =>
  Effect.gen(function* () {
    const phases = [null, "connected", "backoff"];
    const evaluate = () => Effect.sync(() => phases.shift());
    const waiting = yield* waitForServerDisconnect({ evaluate }, "env-a").pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(waiting)).toBe("backoff");
  }),
);
