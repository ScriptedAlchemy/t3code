import { useAtomValue } from "@effect/atom-react";
import { admittedRuntimeReleases } from "@t3tools/client-runtime/pluginRuntime/admission";
import type { PluginRowsLayout, RowsMount } from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  createPluginRowsSession,
  type PluginRowSize,
  pluginRowTouchSlots,
} from "@t3tools/client-runtime/pluginRuntime/rows";
import {
  flattenTouchRegions,
  touchRegionsFor,
} from "@t3tools/client-runtime/pluginRuntime/touchRegions";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect, useEffectEvent, useMemo, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { PluginRuntimeView } from "./PluginRuntimeView";
import { usePluginRuntimeContributions } from "./usePluginRuntimeContributions";

const NO_HANDLERS = {};

type Rows = PluginRowsLayout["rows"];
export type PluginRowSizes = ReadonlyMap<string, PluginRowSize>;

/**
 * One runtime page over a list's visible rows, instead of one per row. The list places each row's
 * slot in this overlay's coordinates and reserves the height `onSizes` reports. The page takes
 * touches only in slots with content, and none while the list scrolls.
 */
export function PluginRowsOverlay(props: {
  readonly environmentId: EnvironmentId;
  readonly view: RowsMount["view"];
  /** Every view the page serves, when its rows belong to more than one; just `view` otherwise. */
  readonly views?: ReadonlyArray<RowsMount["view"]>;
  readonly rows: Rows;
  readonly scrolling: boolean;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly onSizes: (sizes: PluginRowSizes) => void;
  /** Whether any admitted plugin has views for these rows, so the list frames them. */
  readonly onActive?: (active: boolean) => void;
}) {
  const { environmentId, view } = props;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const views: ReadonlyArray<string> = props.views ?? [view];
  const contributions = usePluginRuntimeContributions(environmentId, "view").filter(
    (contribution) => contribution.view !== undefined && views.includes(contribution.view),
  );
  const admitted = admittedRuntimeReleases(config, environmentId).filter(
    ({ pluginId, releaseId }) =>
      contributions.some(
        (contribution) =>
          contribution.pluginId === pluginId && contribution.releaseId === releaseId,
      ),
  );
  const isActive = admitted.length > 0;
  const announce = useEffectEvent((next: boolean) => props.onActive?.(next));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the list frames its rows only while a plugin has views for them
  useEffect(() => {
    announce(isActive);
    return () => announce(false);
  }, [isActive]);
  if (!isActive) return null;
  // A changed set of admitted releases is a new page, with nothing measured yet.
  const pageKey = JSON.stringify([environmentId, views, admitted]);
  return <RowsPage key={pageKey} {...props} admitted={admitted} pageKey={pageKey} />;
}

function RowsPage(
  props: Parameters<typeof PluginRowsOverlay>[0] & {
    readonly admitted: RowsMount["admitted"];
    readonly pageKey: string;
  },
) {
  const [session] = useState(createPluginRowsSession);
  const [sizes, setSizes] = useState<PluginRowSizes>(() => new Map());
  const rowsJson = JSON.stringify(props.rows);
  const layout = useMemo(
    () => session.next(props.view, JSON.parse(rowsJson)),
    [session, props.view, rowsJson],
  );
  const [mount] = useState<RowsMount>(() => ({
    surface: "rows",
    view: props.view,
    environmentId: props.environmentId,
    admitted: props.admitted,
    layout,
  }));
  const regions = touchRegionsFor({
    slots: pluginRowTouchSlots(props.pageKey, layout, sizes),
    pageKey: props.pageKey,
    viewport: props.viewport,
    scrolling: props.scrolling,
  });
  return (
    <PluginRuntimeView
      environmentId={props.environmentId}
      mount={mount}
      handlers={NO_HANDLERS}
      label={props.admitted.map(({ pluginId }) => pluginId).join(", ")}
      touchRegions={flattenTouchRegions(regions)}
      overlayHidden={props.scrolling}
      rowsLayout={layout}
      onRowSizes={(answer) => {
        const accepted = session.accept(answer);
        if (accepted === null) return;
        setSizes(accepted);
        props.onSizes(accepted);
      }}
      onFailed={() => {
        setSizes(new Map());
        props.onSizes(new Map());
      }}
    />
  );
}
