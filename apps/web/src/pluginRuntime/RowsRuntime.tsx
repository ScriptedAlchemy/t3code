import type { PluginRuntimeClient } from "@t3tools/client-runtime/pluginRuntime/client";
import type { PluginRowsLayout, RowsMount } from "@t3tools/client-runtime/pluginRuntime/protocol";
import { rowDataMatches } from "@t3tools/client-runtime/pluginRuntime/rows";
import { FeatureClientProvider } from "@t3tools/plugin-api/feature-client";
import { UiViewSurface, type UiViewData } from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { unavailableFeatureClient } from "../federation/unavailableFeatureClient";
import { observeResize } from "../lib/observeResize";

type Bridge = Pick<PluginRuntimeClient, "post" | "onRows">;
type Row = PluginRowsLayout["rows"][number];
type Size = { readonly height: number; readonly original: boolean; readonly originalTop: number };

/**
 * Every visible row's plugin views on one page. The host draws its rows natively; each row's views
 * render at the slot the host placed, with that row's own scope and data, and report their size
 * and whether a replacement still shows the host's row.
 */
export function RowsRuntime(props: {
  readonly bridge: Bridge;
  readonly mount: RowsMount;
  readonly registry: ComposerUiRegistry;
  readonly locale: string;
}) {
  const { bridge, mount } = props;
  const [layout, setLayout] = useState(mount.layout);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native host sends the rows on screen as its list scrolls
  useEffect(() => bridge.onRows(setLayout), [bridge]);
  const layoutRef = useRef(layout);
  const sizes = useRef(new Map<string, Size>());
  const scheduled = useRef(false);
  // Posts once per microtask, for the layout on screen: after any row's size changes, and for
  // every new layout, so the host always has an answer to the revision it sent last.
  const [schedule] = useState(() => () => {
    if (scheduled.current) return;
    scheduled.current = true;
    queueMicrotask(() => {
      scheduled.current = false;
      bridge.post({
        _tag: "rowSizes",
        sizes: {
          revision: layoutRef.current.revision,
          rows: layoutRef.current.rows.flatMap(({ id }) => {
            const known = sizes.current.get(id);
            return known ? [{ id, ...known }] : [];
          }),
        },
      });
    });
  });
  const report = (id: string, size: Size) => {
    const previous = sizes.current.get(id);
    if (
      previous?.height === size.height &&
      previous.original === size.original &&
      previous.originalTop === size.originalTop
    )
      return;
    sizes.current.set(id, size);
    schedule();
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sizes always answer the layout on screen
  useLayoutEffect(() => {
    layoutRef.current = layout;
    const ids = new Set(layout.rows.map(({ id }) => id));
    for (const id of sizes.current.keys()) if (!ids.has(id)) sizes.current.delete(id);
    schedule();
  }, [layout, layoutRef, sizes, schedule]);
  const admitted = new Set(
    mount.admitted.map(({ pluginId, releaseId }) => `${pluginId}@${releaseId}`),
  );
  return (
    <FeatureClientProvider client={unavailableFeatureClient}>
      <div className="pointer-events-none fixed inset-0 overflow-hidden">
        {layout.rows.map((row) =>
          rowDataMatches(row.view ?? mount.view, row.data) ? (
            <RowSlot
              key={row.id}
              row={row}
              mount={mount}
              registry={props.registry}
              locale={props.locale}
              allow={(pluginId, releaseId) => admitted.has(`${pluginId}@${releaseId}`)}
              onSize={(size) => report(row.id, size)}
            />
          ) : null,
        )}
      </div>
    </FeatureClientProvider>
  );
}

function RowSlot(props: {
  readonly row: Row;
  readonly mount: RowsMount;
  readonly registry: ComposerUiRegistry;
  readonly locale: string;
  readonly allow: (pluginId: string, releaseId: string) => boolean;
  readonly onSize: (size: Size) => void;
}) {
  const { row, mount } = props;
  const slot = useRef<HTMLDivElement>(null);
  const hostRow = useRef<HTMLDivElement | null>(null);
  const onSize = useRef(props.onSize);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measurements report to the latest layout's handler
  useLayoutEffect(() => {
    onSize.current = props.onSize;
  });
  const [measure] = useState(() => () => {
    const element = slot.current;
    if (!element) return;
    const placeholder = hostRow.current;
    onSize.current({
      height: Math.ceil(element.scrollHeight),
      original: placeholder !== null,
      originalTop:
        placeholder === null
          ? 0
          : Math.max(
              0,
              Math.round(
                placeholder.getBoundingClientRect().top - element.getBoundingClientRect().top,
              ),
            ),
    });
  });
  const [placeHostRow] = useState(() => (element: HTMLDivElement | null) => {
    hostRow.current = element;
    measure();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native host reserves the space this row's views take
  useLayoutEffect(() => {
    const element = slot.current;
    if (!element) return;
    measure();
    return observeResize(element, measure);
  }, [measure]);
  return (
    <div
      ref={slot}
      data-row={row.id}
      className="pointer-events-auto absolute"
      style={{ left: row.rect.x, top: row.rect.y, width: row.rect.width }}
    >
      <UiViewSurface
        registry={props.registry}
        surface={row.view ?? mount.view}
        scope={{ environmentId: mount.environmentId, ...row.scope }}
        data={row.data as UiViewData[RowsMount["view"]]}
        locale={props.locale}
        allowView={(view) => props.allow(view.pluginId, view.releaseId)}
      >
        <div
          ref={placeHostRow}
          data-host-row=""
          aria-hidden
          className="pointer-events-none"
          style={{ height: row.originalHeight }}
        />
      </UiViewSurface>
    </div>
  );
}
