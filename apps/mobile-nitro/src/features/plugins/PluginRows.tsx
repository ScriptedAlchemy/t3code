import type { PluginRowsLayout, RowsMount } from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  createPluginRowsBoundsWatch,
  pluginRowFrame,
  type PluginRowPlacement,
  type PluginRowSize,
  pluginRowsOnScreen,
} from "@t3tools/client-runtime/pluginRuntime/rows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { View, type ViewRef } from "nitro-ui-renderer";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";

import { useSafeArea } from "../../ui/safeArea.ts";
import { useScreenSize } from "../thread/embedWidth.ts";
import { PluginRowsOverlay } from "./PluginRowsOverlay.tsx";

type Row = PluginRowsLayout["rows"][number];
type Sizes = ReadonlyMap<string, PluginRowSize>;

/** Rows re-measure once the list has stopped moving for this long. */
const SETTLE_MS = 150;
/** Rows this far off screen keep their slots, so a short scroll back finds them ready. */
const OVERSCAN = 200;

interface Entry {
  readonly environmentId: EnvironmentId;
  readonly surface: RowsMount["view"] | undefined;
  readonly scope: Row["scope"];
  readonly data: Row["data"];
  readonly frame: ViewRef;
  readonly content: ViewRef;
}

interface Rows {
  readonly active: boolean;
  readonly register: (id: string, entry: Entry) => () => void;
  readonly sizeOf: (environmentId: EnvironmentId, id: string) => PluginRowSize | undefined;
  readonly nativeHeightOf: (id: string) => number;
}

const PluginRowsContext = createContext<Rows | null>(null);

/**
 * One runtime page per environment over a list's visible rows. Wrap the list in `wrap`, render
 * `overlay` in the list's parent after it, call `onScroll` from the list, and wrap each row in
 * `PluginRowFrame`. While the list moves the page hides and takes no touches; once it settles
 * the rows are measured again and the page lays its views over them.
 */
export function usePluginRows(input: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  /** The views this list's rows host; the first is the page's own. */
  readonly views: readonly [RowsMount["view"], ...RowsMount["view"][]];
}) {
  const origin = useRef<ViewRef | null>(null);
  const entries = useRef(new Map<string, Entry>());
  const [active, setActive] = useState<ReadonlySet<EnvironmentId>>(() => new Set());
  const [moving, setMoving] = useState(false);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [rows, setRows] = useState<ReadonlyMap<EnvironmentId, ReadonlyArray<Row>>>(() => new Map());
  const [nativeHeights, setNativeHeights] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [sizes, setSizes] = useState<ReadonlyMap<EnvironmentId, Sizes>>(() => new Map());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const measure = useEffectEvent(() => {
    const marker = origin.current;
    if (marker === null) return;
    const base = marker.getFrameInWindow();
    const parent = marker.getFrame();
    const placements: Array<PluginRowPlacement & { readonly environmentId: EnvironmentId }> = [];
    const heights = new Map<string, number>();
    for (const [id, entry] of entries.current) {
      const frame = entry.frame.getFrameInWindow();
      const content = entry.content.getFrame();
      heights.set(id, Math.round(content.height));
      placements.push({
        id,
        ...(entry.surface === undefined || entry.surface === input.views[0]
          ? {}
          : { view: entry.surface }),
        environmentId: entry.environmentId,
        rect: {
          x: frame.x - base.x,
          y: frame.y - base.y,
          width: frame.width,
          height: frame.height,
        },
        originalHeight: Math.round(content.height),
        scope: entry.scope,
        data: entry.data,
      });
    }
    const byEnvironment = new Map<EnvironmentId, Row[]>();
    for (const environmentId of new Set(placements.map((entry) => entry.environmentId)))
      byEnvironment.set(environmentId, [
        ...pluginRowsOnScreen(
          placements.filter((entry) => entry.environmentId === environmentId),
          { height: parent.height },
          OVERSCAN,
        ),
      ]);
    setViewport({ width: parent.width, height: parent.height });
    setNativeHeights(heights);
    setRows(byEnvironment);
  });
  const settleSoon = useEffectEvent(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      setMoving(false);
      measure();
    }, SETTLE_MS);
  });
  // A pending settle must not fire after the list unmounts.
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  // Folding, unfolding or rotating a Duo, or its rail moving sides, moves every row without a
  // scroll or a new registration; the overlay's origin has no layout event, so watch the screen.
  const screen = useScreenSize();
  const sides = useSafeArea("left", "right");
  const [boundsWatch] = useState(createPluginRowsBoundsWatch);
  useEffect(() => {
    if (boundsWatch.changed({ ...screen, left: sides.left, right: sides.right })) settleSoon();
  }, [boundsWatch, screen, sides.left, sides.right]);

  const [register] = useState(() => (id: string, entry: Entry) => {
    entries.current.set(id, entry);
    settleSoon();
    return () => {
      if (entries.current.get(id) === entry) entries.current.delete(id);
      settleSoon();
    };
  });
  const isActive = active.size > 0;
  const context = useMemo<Rows>(
    () => ({
      active: isActive,
      register,
      sizeOf: (environmentId, id) => sizes.get(environmentId)?.get(id),
      nativeHeightOf: (id) => nativeHeights.get(id) ?? 0,
    }),
    [isActive, register, sizes, nativeHeights],
  );
  const activeNow = useRef(false);
  // Scroll events read whether any plugin frames these rows.
  useEffect(() => {
    activeNow.current = isActive;
  }, [isActive]);
  const [onScroll] = useState(() => () => {
    if (!activeNow.current) return;
    setMoving(true);
    settleSoon();
  });
  return {
    wrap: (children: ReactNode) => (
      <PluginRowsContext value={context}>{children}</PluginRowsContext>
    ),
    /** Call from the list's scroll events, including the list's own scrolls. Stable. */
    onScroll,
    overlay: (
      <>
        {/* Marks the overlay's origin; a Nitro container would take the touches the page passes. */}
        <View
          ref={origin}
          isUserInteractionEnabled={false}
          layout={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
        />
        {input.environmentIds.map((environmentId) => (
          <PluginRowsOverlay
            key={environmentId}
            environmentId={environmentId}
            view={input.views[0]}
            views={input.views}
            rows={rows.get(environmentId) ?? []}
            scrolling={moving}
            viewport={viewport}
            onActive={(isActive) =>
              setActive((previous) => {
                if (previous.has(environmentId) === isActive) return previous;
                const next = new Set(previous);
                if (isActive) next.add(environmentId);
                else next.delete(environmentId);
                return next;
              })
            }
            onSizes={(next) => {
              setSizes((previous) => new Map(previous).set(environmentId, next));
              // The rows' reserved space changed, so they sit somewhere new.
              settleSoon();
            }}
          />
        ))}
      </>
    ),
  };
}

/**
 * One list row under its plugin views: room above and below for what they draw around it, or
 * none when a replacement draws instead. Without an active plugin it renders the row as it is.
 */
export function PluginRowFrame(props: {
  readonly id: string;
  /** The view this row's slot belongs to, when the list hosts more than one. */
  readonly surface?: RowsMount["view"];
  readonly environmentId: EnvironmentId;
  readonly scope: Row["scope"];
  readonly data: Row["data"];
  readonly children: ReactNode;
}) {
  const rows = useContext(PluginRowsContext);
  if (rows === null || !rows.active) return props.children;
  return <ActiveRowFrame {...props} rows={rows} />;
}

function ActiveRowFrame(props: Parameters<typeof PluginRowFrame>[0] & { readonly rows: Rows }) {
  const { rows } = props;
  const frameView = useRef<ViewRef | null>(null);
  const contentView = useRef<ViewRef | null>(null);
  const frame = pluginRowFrame(
    rows.sizeOf(props.environmentId, props.id),
    rows.nativeHeightOf(props.id),
  );
  const dataJson = JSON.stringify([props.environmentId, props.scope, props.data]);
  const register = useEffectEvent((id: string, json: string) => {
    const outer = frameView.current;
    const content = contentView.current;
    if (outer === null || content === null) return () => {};
    const [environmentId, scope, data]: [EnvironmentId, Row["scope"], Row["data"]] =
      JSON.parse(json);
    return rows.register(id, {
      environmentId,
      surface: props.surface,
      scope,
      data,
      frame: outer,
      content,
    });
  });
  // The list's row registers with the page that lays views over it, again whenever its data changes.
  useEffect(() => register(props.id, dataJson), [props.id, dataJson]);
  return (
    <View
      ref={frameView}
      layout={frame ? { paddingTop: frame.paddingTop, paddingBottom: frame.paddingBottom } : {}}
    >
      <View
        ref={contentView}
        isUserInteractionEnabled={!frame?.hidden}
        layout={frame?.hidden ? { height: 0 } : {}}
        style={frame?.hidden ? { opacity: 0 } : undefined}
      >
        {props.children}
      </View>
    </View>
  );
}

/** The environment and thread a list's rows belong to, for rows that do not carry them. */
export const PluginRowScope = createContext<{
  readonly environmentId: EnvironmentId;
  readonly projectId: string | null;
  readonly threadId: string;
} | null>(null);

/** A `PluginRowFrame` in the scope its list provides through `PluginRowScope`. */
export function ScopedPluginRowFrame(props: {
  readonly id: string;
  readonly surface?: RowsMount["view"];
  readonly data: Row["data"];
  readonly children: ReactNode;
}) {
  const scope = useContext(PluginRowScope);
  if (scope === null) return props.children;
  return (
    <PluginRowFrame
      id={props.id}
      {...(props.surface === undefined ? {} : { surface: props.surface })}
      environmentId={scope.environmentId}
      scope={{ projectId: scope.projectId, threadId: scope.threadId }}
      data={props.data}
    >
      {props.children}
    </PluginRowFrame>
  );
}
