import { afterEach, describe, expect, it, rs } from "effect-rstest";

describe("onLiveThreadShellDrawn", () => {
  afterEach(() => {
    rs.unstubAllGlobals();
    rs.resetModules();
  });

  it("holds its listeners until the frame after the live thread list was submitted", async () => {
    const frames: Array<() => void> = [];
    rs.stubGlobal("requestAnimationFrame", (callback: () => void) => frames.push(callback));
    const trace = await import("./startupTrace.ts");
    const started = rs.fn();
    trace.onLiveThreadShellDrawn(started);

    trace.markLiveThreadShellSubmitted();
    // Still inside the commit that submits the rows: starting work here delays their frame.
    expect(started).not.toHaveBeenCalled();

    for (const frame of frames) frame();
    expect(started).toHaveBeenCalledTimes(1);

    const late = rs.fn();
    trace.onLiveThreadShellDrawn(late);
    expect(late).toHaveBeenCalledTimes(1);
  });
});
