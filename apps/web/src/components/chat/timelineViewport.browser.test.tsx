import { pressKeys } from "../../../test/browserActions";
import { describe, expect, it } from "@rstest/core";

import { render } from "../../../test/render";
import { attachTimelineViewport, navigationReleasesFollow } from "./timelineViewport";
import { within } from "@testing-library/dom";

describe("attachTimelineViewport", () => {
  it("hears upward wheel and keyboard navigation in the thread pop-out's DOM", () => {
    const popout = window.open("about:blank", "", "popup,width=400,height=300");
    if (!popout) throw new Error("could not open test pop-out");
    using _popout = { [Symbol.dispose]: () => popout.close() };
    const view = popout as typeof window;
    const timeline = view.document.createElement("div");
    const message = view.document.createElement("p");
    view.document.body.append(timeline);
    timeline.append(message);
    expect(message).not.toBeInstanceOf(Element);
    const viewport = attachTimelineViewport(timeline);
    using _viewport = { [Symbol.dispose]: viewport.dispose };
    const navigations: unknown[] = [];
    viewport.subscribe((navigation) => navigations.push(navigation));
    message.dispatchEvent(new view.WheelEvent("wheel", { bubbles: true, deltaY: -80 }));
    message.dispatchEvent(new view.KeyboardEvent("keydown", { bubbles: true, key: "PageUp" }));
    view.document.body.dispatchEvent(
      new view.KeyboardEvent("keydown", { bubbles: true, key: "Home" }),
    );
    expect(navigations).toEqual([
      { source: "wheel", direction: "up" },
      { source: "key", key: "PageUp", direction: "up" },
      { source: "key", key: "Home", direction: "up" },
    ]);
  });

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
    const timeline = within(screen.container).getByTestId("timeline") as HTMLElement;
    const viewport = attachTimelineViewport(timeline);
    const navigations: unknown[] = [];
    viewport.subscribe((navigation) => navigations.push(navigation));

    await screen.getByTestId("timeline").click({ position: { x: 10, y: 150 } });
    await screen.getByTestId("timeline").click({
      position: { x: timeline.offsetWidth - 2, y: 150 },
    });

    expect(navigations).toEqual([
      { source: "pointer", onScrollbar: false },
      { source: "pointer", onScrollbar: true },
    ]);
    viewport.dispose();
  });

  it("keeps following until middle-button autoscroll moves the timeline up", async () => {
    await using screen = await render(
      <div data-testid="timeline" style={{ height: 300, width: 400, overflowY: "auto" }}>
        <div style={{ height: 1200 }} />
      </div>,
      { router: false },
    );
    const timeline = within(screen.container).getByTestId("timeline");
    timeline.scrollTop = timeline.scrollHeight;
    const viewport = attachTimelineViewport(timeline);
    using _viewport = { [Symbol.dispose]: viewport.dispose };
    const releases: boolean[] = [];
    viewport.subscribe((navigation) =>
      releases.push(
        navigationReleasesFollow(navigation, {
          contentScrollsUp: () => timeline.scrollTop > 0,
          awayFromEnd: () => false,
        }),
      ),
    );
    // Native middle-button autoscroll is platform-dependent. Replay its input
    // sequence, including the release before scrolling in click-to-scroll mode.
    timeline.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse", button: 1 }),
    );
    timeline.dispatchEvent(
      new PointerEvent("pointerup", { bubbles: true, pointerType: "mouse", button: 1 }),
    );
    expect(releases).toEqual([false]);
    const scrolled = new Promise((resolve) =>
      timeline.addEventListener("scroll", resolve, { once: true }),
    );
    timeline.scrollTop -= timeline.clientHeight;
    await scrolled;
    expect(releases).toEqual([false, true]);
  });

  it("reports Shift+Space, Ctrl+Home, and Ctrl+End as key navigation without firing on space-activated controls", async () => {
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
    const timeline = within(screen.container).getByTestId("timeline") as HTMLElement;
    const link = within(screen.container).getByTestId("link") as HTMLAnchorElement;
    const button = within(screen.container).getByTestId("button") as HTMLButtonElement;
    const viewport = attachTimelineViewport(timeline);
    const navigations: unknown[] = [];
    viewport.subscribe((navigation) => navigations.push(navigation));

    timeline.scrollTop = timeline.scrollHeight;
    link.focus();
    await pressKeys("{Shift>} {/Shift}");
    await pressKeys(" ");
    await pressKeys("{Shift>}{ArrowUp}{/Shift}");
    await pressKeys("{Control>}{Shift>} {/Shift}{/Control}");
    await pressKeys("{Control>}{ArrowUp}{/Control}");
    await pressKeys("{Control>}{Home}{/Control}");
    await pressKeys("{Control>}{End}{/Control}");

    button.focus();
    await pressKeys(" ");
    await pressKeys("{Shift>} {/Shift}");

    expect(navigations).toEqual([
      { source: "key", key: " ", direction: "up" },
      { source: "key", key: " ", direction: "down" },
      { source: "key", key: "Home", direction: "up" },
      { source: "key", key: "End", direction: "down" },
    ]);
    viewport.dispose();
  });
});
