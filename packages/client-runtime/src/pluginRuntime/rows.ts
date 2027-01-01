import {
  PLUGIN_ROW_TEXT_MAX,
  PLUGIN_ROWS_MAX,
  type PluginRowSizes,
  type PluginRowsLayout,
  type RowsMount,
} from "./protocol.ts";
import type { TouchRect, TouchSlot } from "./touchRegions.ts";

type Row = PluginRowsLayout["rows"][number];
type RowView = RowsMount["view"];

/** Whether a row's data is the shape its view's plugins receive, as on web. */
export function rowDataMatches(view: RowView, data: Row["data"]): boolean {
  return view === "sidebar.thread" ? "title" in data : "messageId" in data;
}

/**
 * The rows a host sends a rows page: the ones on screen, bounded. A row whose text exceeds what
 * one message carries, or whose data does not fit its view, is left native rather than cut short.
 */
export function pluginRowsLayout(
  view: RowView,
  revision: number,
  rows: ReadonlyArray<Row>,
): PluginRowsLayout {
  return {
    revision,
    rows: rows
      .filter(
        (row) =>
          rowDataMatches(row.view ?? view, row.data) &&
          (!("text" in row.data) || row.data.text.length <= PLUGIN_ROW_TEXT_MAX),
      )
      .slice(0, PLUGIN_ROWS_MAX),
  };
}

export interface PluginRowSize {
  readonly height: number;
  /** False once a replacement no longer shows the host's row, which the host then hides. */
  readonly original: boolean;
  /** Where the room the page left for the host's row starts, from the top of the row's views. */
  readonly originalTop: number;
}

/**
 * One rows page's layouts and sizes. Each changed set of rows is a new revision; sizes apply only
 * for the latest one, and only for rows it had. A page that answers an older layout changes nothing.
 */
export function createPluginRowsSession() {
  let sent: string | null = null;
  let current: { readonly layout: PluginRowsLayout; readonly ids: ReadonlySet<string> } | null =
    null;
  return {
    /** The layout to send for these rows: the current one when they did not change. */
    next(view: RowView, rows: ReadonlyArray<Row>): PluginRowsLayout {
      const json = JSON.stringify([view, rows]);
      if (current !== null && json === sent) return current.layout;
      sent = json;
      const layout = pluginRowsLayout(
        view,
        current === null ? 0 : current.layout.revision + 1,
        rows,
      );
      current = { layout, ids: new Set(layout.rows.map(({ id }) => id)) };
      return layout;
    },
    accept(sizes: PluginRowSizes): ReadonlyMap<string, PluginRowSize> | null {
      const latest = current;
      if (latest === null || sizes.revision !== latest.layout.revision) return null;
      return new Map(
        sizes.rows
          .filter(({ id }) => latest.ids.has(id))
          .map(
            ({ id, height, original, originalTop }) =>
              [id, { height, original, originalTop }] as const,
          ),
      );
    },
  };
}

/** How the host lays out one native row under the page's views for it. */
export interface PluginRowFrame {
  /** Room above the native row for what the views draw before it. */
  readonly paddingTop: number;
  /** Room below it for what they draw after it, including contributions. */
  readonly paddingBottom: number;
  /** A replacement that no longer shows the host's row: the native row takes no space. */
  readonly hidden: boolean;
}

/**
 * The frame for a native row of `nativeHeight`, from its views' latest size. Null while nothing
 * is measured or the views draw nothing, so the row stays exactly as it is without plugins.
 */
export function pluginRowFrame(
  size: PluginRowSize | undefined,
  nativeHeight: number,
): PluginRowFrame | null {
  if (size === undefined || size.height <= 0) return null;
  if (!size.original) return { paddingTop: size.height, paddingBottom: 0, hidden: true };
  const paddingTop = Math.max(0, Math.min(size.originalTop, size.height));
  return {
    paddingTop,
    paddingBottom: Math.max(0, size.height - paddingTop - nativeHeight),
    hidden: false,
  };
}

/**
 * Where each row's views take touches: above and below the room left for the host's row, so the
 * native row keeps its own touches, or the whole slot when a replacement drew instead of it.
 */
export function pluginRowTouchSlots(
  pageKey: string,
  layout: PluginRowsLayout,
  sizes: ReadonlyMap<string, PluginRowSize>,
): ReadonlyArray<TouchSlot> {
  return layout.rows.flatMap(({ id, rect, originalHeight }) => {
    const size = sizes.get(id);
    if (size === undefined || size.height <= 0) return [];
    const slot = (key: string, top: number, height: number): TouchSlot[] =>
      height > 0
        ? [
            {
              id: `${id}:${key}`,
              pageKey,
              rect: { x: rect.x, y: rect.y + top, width: rect.width, height },
            },
          ]
        : [];
    if (!size.original) return slot("replacement", 0, size.height);
    const frame = pluginRowFrame(size, originalHeight)!;
    return [
      ...slot("before", 0, frame.paddingTop),
      ...slot("after", frame.paddingTop + originalHeight, frame.paddingBottom),
    ];
  });
}

/** Where a measured row sits in the overlay, and whether any of it is on screen. */
export interface PluginRowPlacement {
  readonly id: string;
  /** Set when the row's slot belongs to another of the page's views than the mount's. */
  readonly view?: RowView;
  readonly rect: TouchRect;
  readonly originalHeight: number;
  readonly scope: Row["scope"];
  readonly data: Row["data"];
}

/**
 * The rows to lay out after the list settles: those measured on screen, or within `overscan`
 * points of it, top to bottom. Rows the list has recycled or scrolled far away are left out.
 */
export function pluginRowsOnScreen(
  placements: ReadonlyArray<PluginRowPlacement>,
  viewport: { readonly height: number },
  overscan = 0,
): ReadonlyArray<Row> {
  // filter returned a new array; Hermes has no `toSorted`.
  return placements
    .filter(
      ({ rect }) =>
        Number.isFinite(rect.y) &&
        rect.y + rect.height >= -overscan &&
        rect.y <= viewport.height + overscan,
    )
    .sort((left, right) => left.rect.y - right.rect.y)
    .map(({ id, view, rect, originalHeight, scope, data }) => ({
      id,
      ...(view === undefined ? {} : { view }),
      rect,
      originalHeight,
      scope,
      data,
    }));
}

/** The screen bounds a list of plugin rows lies in, with the side insets a rail or sidebar takes. */
export interface PluginRowsBounds {
  readonly width: number;
  readonly height: number;
  readonly left: number;
  readonly right: number;
}

/**
 * Tells a list when its rows moved without scrolling: a fold, an unfold, a rotation or a rail
 * that moved sides. The first bounds only set the baseline, because the rows measure as they
 * register. Sub-point differences are not a change.
 */
export function createPluginRowsBoundsWatch() {
  let last: string | null = null;
  return {
    changed(bounds: PluginRowsBounds): boolean {
      const key = [bounds.width, bounds.height, bounds.left, bounds.right]
        .map((value) => (Number.isFinite(value) ? Math.round(value) : 0))
        .join(",");
      const changed = last !== null && key !== last;
      last = key;
      return changed;
    },
  };
}
