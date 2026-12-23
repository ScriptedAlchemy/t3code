import { describe, expect, it } from "@rstest/core";

import { render } from "../../../test/render";
import { attachTimelineViewport } from "./timelineViewport";
import { within } from "@testing-library/dom";
import { pressKeys } from "../../../test/browserActions";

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

    button.focus();
    await pressKeys(" ");
    await pressKeys("{Shift>} {/Shift}");

    expect(navigations).toEqual([
      { source: "key", key: " ", direction: "up" },
      { source: "key", key: " ", direction: "down" },
    ]);
    viewport.dispose();
  });
});
