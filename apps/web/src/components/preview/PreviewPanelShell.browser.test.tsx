import type { ReactNode } from "react";
import { page } from "@rstest/browser";
import { describe, expect, it, rs } from "@rstest/core";

import stylesheet from "~/index.css?inline";
import { act, render, type Screen, stubGlobal } from "../../../test/render";
import { PreviewPanelShell } from "./PreviewPanelShell";
import { within } from "@testing-library/dom";

function Workspace(props: { open: boolean; present?: boolean; children?: ReactNode }) {
  return (
    <div>
      <div data-workspace-area="composer">
        <input aria-label="Message New thread" />
      </div>
      <button type="button" aria-label="Toggle right panel" data-right-panel-toggle />
      {(props.present ?? true) ? (
        <PreviewPanelShell mode="inline" open={props.open}>
          {props.children ?? <div role="region" aria-label="Open a surface" tabIndex={-1} />}
        </PreviewPanelShell>
      ) : null}
    </div>
  );
}

// Mirrors rightPanel.toggle from the composer: the panel opens and the shortcut focuses its content.
async function openPanelFromComposer(screen: Screen) {
  await screen.getByRole("textbox", { name: "Message New thread" }).click();
  await screen.rerender(<Workspace open />);
  await act(() => within(screen.container).getByRole("region", { name: "Open a surface" }).focus());
}

describe("PreviewPanelShell focus", () => {
  it("returns focus to the composer when a panel opened from it collapses", async () => {
    await using screen = await render(<Workspace open={false} />);
    await openPanelFromComposer(screen);

    await screen.rerender(<Workspace open={false} />);

    await expect.element(screen.getByRole("textbox", { name: "Message New thread" })).toBeFocused();
  });

  it("returns focus to the composer when a panel opened from it unmounts", async () => {
    await using screen = await render(<Workspace open={false} />);
    await openPanelFromComposer(screen);

    await screen.rerender(<Workspace open={false} present={false} />);

    await expect.element(screen.getByRole("textbox", { name: "Message New thread" })).toBeFocused();
  });
});

describe("PreviewPanelShell resize", () => {
  it("resizes the clipped content without changing the width property on its descendants", async () => {
    const storageKey = "test:preview-panel-live-width";
    const styles = document.createElement("style");
    styles.textContent = stylesheet;
    document.head.append(styles);
    const panel = (open: boolean) => (
      <div style={{ width: 1000 }}>
        <PreviewPanelShell
          mode="inline"
          defaultWidth={400}
          widthStorageKey={storageKey}
          open={open}
        >
          <div role="region" aria-label="Panel content" />
        </PreviewPanelShell>
      </div>
    );
    const { innerWidth, innerHeight } = window;
    // The content never grows past the window, so the window must fit the widths dragged to.
    await page.viewport(1000, 800);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight),
    };
    try {
      using _width = stubGlobal("innerWidth", 1000);
      await using screen = await render(panel(true));
      const handle = within(screen.container).getByRole("separator");
      const host = handle.parentElement!;
      const content = within(screen.container).getByRole("region", {
        name: "Panel content",
      });
      const inheritedWidth = () => getComputedStyle(content).getPropertyValue("--resizable-width");
      const before = inheritedWidth();
      const pointer = { bubbles: true, pointerId: 1, button: 0 };
      // Synthetic events have no active browser pointer to capture.
      using _capture = rs.spyOn(handle, "setPointerCapture").mockImplementation(() => {});
      await act(() => {
        handle.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, clientX: 500 }));
        handle.dispatchEvent(new PointerEvent("pointermove", { ...pointer, clientX: 460 }));
      });

      await rs.waitFor(() => {
        expect(host.getBoundingClientRect().width).toBe(440);
        expect(content.getBoundingClientRect().width).toBe(439);
      });
      expect(inheritedWidth()).toBe(before);

      await act(() => {
        handle.dispatchEvent(new PointerEvent("pointerup", { ...pointer, clientX: 460 }));
      });
      await screen.rerender(panel(false));
      expect(content.getBoundingClientRect().width).toBe(439);
    } finally {
      styles.remove();
      localStorage.removeItem(storageKey);
    }
  });

  it("clamps panel width to the row container without a synchronous clientWidth read on mount", async () => {
    const storageKey = "test:preview-panel-clamp-width";
    const styles = document.createElement("style");
    styles.textContent = stylesheet;
    document.head.append(styles);
    const clientWidthSpy = rs.spyOn(Element.prototype, "clientWidth", "get");
    const panel = (rowWidth: number) => (
      <div style={{ width: rowWidth }}>
        <PreviewPanelShell mode="inline" defaultWidth={600} widthStorageKey={storageKey} open>
          <div role="region" aria-label="Clamped panel" />
        </PreviewPanelShell>
      </div>
    );
    try {
      using _width = stubGlobal("innerWidth", 1280);
      await using screen = await render(panel(800));
      const host = within(screen.container).getByRole("separator").parentElement!;

      // 800 - 360 (sibling column min width) = 440px cap delivered by ResizeObserver.
      await rs.waitFor(() => {
        expect(host.getBoundingClientRect().width).toBe(440);
      });
      expect(clientWidthSpy).not.toHaveBeenCalled();

      await screen.rerender(panel(760));
      await rs.waitFor(() => {
        expect(host.getBoundingClientRect().width).toBe(400);
      });
    } finally {
      clientWidthSpy.mockRestore();
      styles.remove();
      localStorage.removeItem(storageKey);
    }
  });
});

describe("PreviewPanelShell compact width", () => {
  it("keeps its content on screen when the saved width is wider than the window", async () => {
    const { innerWidth, innerHeight } = window;
    await page.viewport(320, 740);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(innerWidth, innerHeight),
    };
    const styles = document.createElement("style");
    styles.textContent = stylesheet;
    document.head.append(styles);
    try {
      await using screen = await render(
        <div style={{ width: 320, display: "flex", overflow: "hidden" }}>
          <PreviewPanelShell
            mode="inline"
            defaultWidth={400}
            widthStorageKey="test:preview-panel-compact-width"
            open
          >
            <div role="region" aria-label="Panel content" style={{ height: 10 }} />
          </PreviewPanelShell>
        </div>,
      );
      const content = within(screen.container).getByRole("region", { name: "Panel content" });
      const bounds = content.getBoundingClientRect();
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(320);
    } finally {
      styles.remove();
    }
  });
});
