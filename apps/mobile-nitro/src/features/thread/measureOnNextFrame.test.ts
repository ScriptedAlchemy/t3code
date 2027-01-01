import { describe, expect, it } from "@rstest/core";

import { measureOnNextFrame } from "./measureOnNextFrame.ts";

/** Frames the test runs by hand, as a render loop would. */
function manualFrames() {
  const pending = new Map<number, () => void>();
  let next = 0;
  return {
    frames: {
      request: (callback: () => void) => {
        pending.set(++next, callback);
        return next;
      },
      cancel: (id: number) => void pending.delete(id),
    },
    run: () => {
      const callbacks = [...pending.values()];
      pending.clear();
      for (const callback of callbacks) callback();
    },
  };
}

describe("measureOnNextFrame", () => {
  it("measures the rows after the frame each render lays out, and only a laid-out height", () => {
    const { frames, run } = manualFrames();
    const heights: number[] = [];
    let frame: number | undefined = 0;
    // First render: the rows are not laid out yet.
    measureOnNextFrame(
      () => frame,
      (height) => heights.push(height),
      frames,
    );
    expect(heights).toEqual([]);
    run();
    expect(heights).toEqual([]);
    // The next render, after layout, reports the rows rounded up to whole points.
    frame = 87.2;
    measureOnNextFrame(
      () => frame,
      (height) => heights.push(height),
      frames,
    );
    run();
    expect(heights).toEqual([88]);
    // A row changes (a longer working directory wraps); the render after it measures again.
    frame = 120;
    measureOnNextFrame(
      () => frame,
      (height) => heights.push(height),
      frames,
    );
    run();
    expect(heights).toEqual([88, 120]);
  });

  it("drops a measurement that a newer render superseded", () => {
    const { frames, run } = manualFrames();
    const heights: number[] = [];
    const cancel = measureOnNextFrame(
      () => 40,
      (height) => heights.push(height),
      frames,
    );
    // The effect's cleanup runs before the next render's effect.
    cancel();
    measureOnNextFrame(
      () => 64,
      (height) => heights.push(height),
      frames,
    );
    run();
    expect(heights).toEqual([64]);
  });
});
