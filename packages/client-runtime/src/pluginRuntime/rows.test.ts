import { describe, expect, it } from "@rstest/core";

import { createPluginRuntimeClient } from "./client.ts";
import { createPluginRuntimeHost } from "./host.ts";
import { PLUGIN_ROW_TEXT_MAX, PLUGIN_ROWS_MAX, type RowsMount } from "./protocol.ts";
import {
  createPluginRowsBoundsWatch,
  createPluginRowsSession,
  pluginRowFrame,
  pluginRowsLayout,
  pluginRowsOnScreen,
  pluginRowTouchSlots,
  rowDataMatches,
} from "./rows.ts";
import { touchRegionsFor } from "./touchRegions.ts";

const message = (id: string, y: number, text = id) => ({
  id,
  rect: { x: 0, y, width: 390, height: 0 },
  originalHeight: 40,
  scope: { projectId: "project", threadId: "thread" },
  data: { messageId: id, role: "assistant" as const, text, streaming: false },
});
const sidebarRow = (id: string) => ({
  id,
  rect: { x: 0, y: 0, width: 300, height: 0 },
  originalHeight: 48,
  scope: { projectId: "project", threadId: id },
  data: { title: id, active: false },
});

describe("plugin rows", () => {
  it("sends only rows that fit their view and one message, never cut short", () => {
    expect(rowDataMatches("timeline.message", message("m", 0).data)).toBe(true);
    expect(rowDataMatches("sidebar.thread", message("m", 0).data)).toBe(false);
    expect(rowDataMatches("sidebar.thread", sidebarRow("t").data)).toBe(true);
    const layout = pluginRowsLayout("timeline.message", 3, [
      message("a", 0),
      message("huge", 40, "x".repeat(PLUGIN_ROW_TEXT_MAX + 1)),
      sidebarRow("wrong-view"),
      message("b", 80),
    ]);
    expect(layout.revision).toBe(3);
    expect(layout.rows.map(({ id }) => id)).toEqual(["a", "b"]);
    const many = Array.from({ length: PLUGIN_ROWS_MAX + 5 }, (_, index) =>
      message(`m${index}`, index),
    );
    expect(pluginRowsLayout("timeline.message", 0, many).rows).toHaveLength(PLUGIN_ROWS_MAX);
  });

  it("checks each row against its own view, so one page serves a message and its actions", () => {
    const actions = { ...message("m:actions", 60), view: "timeline.actions" as const };
    const layout = pluginRowsLayout("timeline.message", 0, [message("m", 0), actions]);
    expect(layout.rows.map(({ id, view }) => [id, view])).toEqual([
      ["m", undefined],
      ["m:actions", "timeline.actions"],
    ]);
    // A row naming the sidebar view with message data fits neither, and stays native.
    expect(
      pluginRowsLayout("timeline.message", 0, [{ ...message("x", 0), view: "sidebar.thread" }])
        .rows,
    ).toEqual([]);
    const placed = pluginRowsOnScreen(
      [
        {
          id: "m:actions",
          view: "timeline.actions",
          rect: { x: 0, y: 60, width: 390, height: 24 },
          originalHeight: 24,
          scope: { projectId: "project", threadId: "thread" },
          data: message("m", 0).data,
        },
      ],
      { height: 700 },
    );
    expect(placed[0]?.view).toBe("timeline.actions");
  });

  it("revises only when the rows change and applies only the latest layout's sizes", () => {
    const session = createPluginRowsSession();
    const first = session.next("timeline.message", [message("a", 0), message("b", 50)]);
    expect(session.next("timeline.message", [message("a", 0), message("b", 50)])).toBe(first);
    const scrolled = session.next("timeline.message", [message("b", 10), message("c", 60)]);
    expect(scrolled.revision).toBe(first.revision + 1);
    // The page answered the layout before the scroll: nothing changes.
    expect(
      session.accept({
        revision: first.revision,
        rows: [{ id: "a", height: 20, original: true, originalTop: 0 }],
      }),
    ).toBeNull();
    // Rows the latest layout lacks are ignored.
    expect(
      session.accept({
        revision: scrolled.revision,
        rows: [
          { id: "a", height: 20, original: true, originalTop: 0 },
          { id: "c", height: 30, original: false, originalTop: 0 },
        ],
      }),
    ).toEqual(new Map([["c", { height: 30, original: false, originalTop: 0 }]]));
  });

  it("frames each native row inside its views and takes touches only around it", () => {
    const session = createPluginRowsSession();
    const layout = session.next("timeline.message", [
      message("wrapped", 100),
      message("replaced", 300),
      message("empty", 500),
    ]);
    const sizes = session.accept({
      revision: layout.revision,
      rows: [
        // 20 points before the 40-point native row, 30 after.
        { id: "wrapped", height: 90, original: true, originalTop: 20 },
        // A replacement 25 points tall drew instead of the native row.
        { id: "replaced", height: 25, original: false, originalTop: 0 },
        { id: "empty", height: 40, original: true, originalTop: 0 },
      ],
    })!;
    expect(pluginRowFrame(sizes.get("wrapped"), 40)).toEqual({
      paddingTop: 20,
      paddingBottom: 30,
      hidden: false,
    });
    expect(pluginRowFrame(sizes.get("replaced"), 40)).toEqual({
      paddingTop: 25,
      paddingBottom: 0,
      hidden: true,
    });
    // Views that draw nothing around the row leave it exactly as it is.
    expect(pluginRowFrame(sizes.get("empty"), 40)).toEqual({
      paddingTop: 0,
      paddingBottom: 0,
      hidden: false,
    });
    expect(pluginRowFrame(undefined, 40)).toBeNull();
    const slots = pluginRowTouchSlots("page", layout, sizes);
    expect(slots.map(({ id, rect }) => [id, rect.y, rect.height])).toEqual([
      ["wrapped:before", 100, 20],
      // The native row's own 40 points, from 120 to 160, keep its touches.
      ["wrapped:after", 160, 30],
      ["replaced:replacement", 300, 25],
    ]);
    const viewport = { width: 390, height: 700 };
    expect(touchRegionsFor({ slots, pageKey: "page", viewport, scrolling: false })).toHaveLength(3);
    // A new page has measured nothing, so it takes no touches until its rows report.
    expect(touchRegionsFor({ slots, pageKey: "next-page", viewport, scrolling: false })).toEqual(
      [],
    );
  });

  it("lays out only the rows on screen or near it, top to bottom", () => {
    const placed = (id: string, y: number) => ({
      id,
      rect: { x: 0, y, width: 390, height: 60 },
      originalHeight: 60,
      scope: { projectId: "project", threadId: "thread" },
      data: message(id, y).data,
    });
    expect(
      pluginRowsOnScreen(
        [placed("below", 760), placed("far", 2000), placed("top", 0), placed("above", -100)],
        { height: 700 },
        100,
      ).map(({ id }) => id),
    ).toEqual(["above", "top", "below"]);
  });

  it("carries rows to the page and sizes back through the bridge, for the rows mount only", () => {
    const session = createPluginRowsSession();
    const first = session.next("timeline.message", [message("a", 0)]);
    const mount: RowsMount = {
      surface: "rows",
      view: "timeline.message",
      environmentId: "environment",
      admitted: [{ pluginId: "example/rows", releaseId: "v1" }],
      layout: first,
    };
    const shown: number[] = [];
    const accepted: Array<ReturnType<typeof session.accept>> = [];
    const page = createPluginRuntimeClient((message) => host.receive(JSON.stringify(message)));
    const host = createPluginRuntimeHost({
      mount,
      theme: "light",
      locale: "en",
      handlers: () => ({}),
      send: (message) => page.receive(JSON.stringify(message)),
      onState: () => {},
      onRowSizes: (sizes) => accepted.push(session.accept(sizes)),
    });
    page.onMount(({ mount: mounted }) => {
      if (mounted.surface === "rows") shown.push(mounted.layout.revision);
    });
    page.onRows((layout) => shown.push(layout.revision));
    // Rows sent before the page loads reach it with its mount.
    const scrolled = session.next("timeline.message", [message("b", 0)]);
    host.rows(scrolled);
    page.post({ _tag: "ready" });
    expect(shown).toEqual([scrolled.revision]);
    page.post({
      _tag: "rowSizes",
      sizes: {
        revision: scrolled.revision,
        rows: [{ id: "b", height: 30, original: true, originalTop: 0 }],
      },
    });
    page.post({
      _tag: "rowSizes",
      sizes: {
        revision: first.revision,
        rows: [{ id: "a", height: 30, original: true, originalTop: 0 }],
      },
    });
    expect(accepted).toEqual([
      new Map([["b", { height: 30, original: true, originalTop: 0 }]]),
      null,
    ]);
    // After the host leaves, nothing more reaches the page.
    host.dispose();
    host.rows(session.next("timeline.message", [message("c", 0)]));
    expect(shown).toEqual([scrolled.revision]);
  });
});

describe("createPluginRowsBoundsWatch", () => {
  it("re-measures when an iPhone Duo folds, unfolds, rotates or moves its rail", () => {
    const watch = createPluginRowsBoundsWatch();
    const folded = { width: 390, height: 844, left: 0, right: 0 };
    expect(watch.changed(folded)).toBe(false);
    expect(watch.changed({ ...folded, width: 390.3 })).toBe(false);
    expect(watch.changed({ width: 744, height: 844, left: 0, right: 0 })).toBe(true);
    expect(watch.changed({ width: 744, height: 844, left: 0, right: 0 })).toBe(false);
    expect(watch.changed({ width: 844, height: 744, left: 0, right: 0 })).toBe(true);
    // Same size, but the vertical rail moved from no side to the left.
    expect(watch.changed({ width: 844, height: 744, left: 74, right: 0 })).toBe(true);
    expect(watch.changed(folded)).toBe(true);
  });
});
