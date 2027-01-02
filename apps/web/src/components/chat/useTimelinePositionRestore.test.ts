import { describe, expect, it, rs } from "@rstest/core";
import { measuredEndOffset, settleListScroll } from "./useTimelinePositionRestore";

describe("settleListScroll", () => {
  it("hands off when a streaming reply keeps moving the end", async () => {
    rs.useFakeTimers();
    // The node test environment has no animation frames; fake ones run on the fake clock.
    const defaultView = {
      requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 16),
    };
    // Every correction lands, then the reply grows before the next frame.
    const element = {
      scrollTop: 0,
      scrollHeight: 5_000,
      clientHeight: 800,
      ownerDocument: { defaultView },
    };
    const list = {
      getScrollableNode: () => element as unknown as HTMLElement,
      scrollToOffset: async ({ offset }: { offset: number }) => {
        element.scrollTop = offset;
        element.scrollHeight += 40;
      },
    };

    let settled = false;
    void settleListScroll(list, measuredEndOffset, () => false).then(() => {
      settled = true;
    });
    await rs.advanceTimersByTimeAsync(5_000);
    rs.useRealTimers();

    expect(settled).toBe(true);
  });
});
