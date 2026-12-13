import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { useRef } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import { attachTimelineViewport, type TimelineViewport } from "./timelineViewport";
import { useTimelineFollow } from "./useTimelineFollow";

describe("attachTimelineViewport", () => {
  it("reports a scrollbar press but not a click on the scroller's empty padding", async () => {
    await using screen = await render(
      <div
        data-testid="timeline"
        style={{ height: 300, width: 400, overflowY: "auto", padding: "0 42px" }}
      >
        <div style={{ height: 1200 }} />
      </div>,
      { router: false },
    );
    const timeline = screen.getByTestId("timeline").element() as HTMLElement;
    const viewport = attachTimelineViewport(timeline);
    const navigations: unknown[] = [];
    viewport.subscribe((navigation) => navigations.push(navigation));

    await userEvent.click(screen.getByTestId("timeline"), { position: { x: 10, y: 150 } });
    await userEvent.click(screen.getByTestId("timeline"), {
      position: { x: timeline.offsetWidth - 2, y: 150 },
    });

    expect(navigations).toEqual([
      { source: "pointer", onScrollbar: false },
      { source: "pointer", onScrollbar: true },
    ]);
    viewport.dispose();
  });

  it("reports Shift+Space as upward key navigation without firing on space-activated controls", async () => {
    await using screen = await render(
      <div data-testid="timeline" style={{ height: 300, width: 400, overflowY: "auto" }}>
        <div style={{ height: 900 }} />
        <a href="https://example.com" data-testid="link">
          Example
        </a>
        <button type="button" data-testid="button">
          Action
        </button>
      </div>,
      { router: false },
    );
    const timeline = screen.getByTestId("timeline").element() as HTMLElement;
    const link = screen.getByTestId("link").element() as HTMLAnchorElement;
    const button = screen.getByTestId("button").element() as HTMLButtonElement;
    const viewport = attachTimelineViewport(timeline);
    const navigations: unknown[] = [];
    viewport.subscribe((navigation) => navigations.push(navigation));

    timeline.scrollTop = timeline.scrollHeight;
    link.focus();
    await userEvent.keyboard("{Shift>} {/Shift}");
    await userEvent.keyboard(" ");
    await userEvent.keyboard("{Shift>}{ArrowUp}{/Shift}");
    await userEvent.keyboard("{Control>}{Shift>} {/Shift}{/Control}");

    button.focus();
    await userEvent.keyboard(" ");
    await userEvent.keyboard("{Shift>} {/Shift}");

    expect(navigations).toEqual([
      { source: "key", key: " ", direction: "up" },
      { source: "key", key: " ", direction: "down" },
    ]);
    viewport.dispose();
  });
});

it("keeps approval navigation from being overwritten by a queued live-end scroll", async () => {
  const legendListRef = { current: null as LegendListRef | null };

  function Timeline() {
    const viewport = useRef<TimelineViewport | null>(null);
    const follow = useTimelineFollow({
      legendListRef,
      composerTimelineInset: 0,
      routeThreadKey: "approval-navigation",
      activeThreadKey: "approval-navigation",
      isServerThread: false,
      serverProjection: null,
      threadStatus: "live",
      activeActivityRun: null,
      activeRunningTurnId: null,
      timelineEntries: [],
      timelineAnchorMessageId: null,
      setTimelineAnchor: () => {},
    });
    return (
      <div
        ref={(element) => {
          if (!element) return;
          const attached = attachTimelineViewport(element);
          viewport.current = attached;
          const detach = follow.attachTimelineViewport(attached);
          return () => {
            viewport.current = null;
            detach();
            attached.dispose();
          };
        }}
      >
        <LegendList
          ref={legendListRef}
          data={["Command approval"]}
          renderItem={({ item }) => <div>{item}</div>}
          style={{ height: 100 }}
          recycleItems={false}
        />
        <button
          type="button"
          onClick={() => {
            follow.onTimelineFooterGrowStable();
            viewport.current?.navigate({ releasesFollow: true });
          }}
        >
          Navigate to approval
        </button>
        <button type="button" onClick={() => follow.scrollToEnd()}>
          Scroll to end
        </button>
      </div>
    );
  }

  await using screen = await render(<Timeline />);
  const list = legendListRef.current;
  if (!list) throw new Error("The timeline list did not mount");
  using scrollToEnd = vi.spyOn(list, "scrollToEnd").mockResolvedValue(undefined);
  using _frames = fakeTimers();
  await act(() => {
    (screen.getByRole("button", { name: "Navigate to approval" }).element() as HTMLElement).click();
    vi.advanceTimersToNextFrame();
  });
  expect(scrollToEnd).not.toHaveBeenCalled();

  await act(() => {
    (screen.getByRole("button", { name: "Scroll to end" }).element() as HTMLElement).click();
    vi.advanceTimersToNextFrame();
  });
  expect(scrollToEnd).toHaveBeenCalledOnce();
});
