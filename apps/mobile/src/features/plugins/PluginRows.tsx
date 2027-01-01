import type { PluginRowsLayout, RowsMount } from "@t3tools/client-runtime/pluginRuntime/protocol";
import {
  pluginRowFrame,
  type PluginRowPlacement,
  type PluginRowSize,
  pluginRowsOnScreen,
} from "@t3tools/client-runtime/pluginRuntime/rows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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
import { type LayoutChangeEvent, StyleSheet, View, type ViewInstance } from "react-native";

import { PluginRowsOverlay } from "./PluginRowsOverlay";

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
  readonly node: ViewInstance;
  readonly nativeHeight: number;
}

interface Rows {
  readonly active: boolean;
  readonly register: (id: string, entry: Entry) => () => void;
  readonly sizeOf: (environmentId: EnvironmentId, id: string) => PluginRowSize | undefined;
}

const PluginRowsContext = createContext<Rows | null>(null);

/**
 * One runtime page per environment over a list's visible rows. Wrap the list in `wrap`, render
 * `overlay` above it in the same parent, call `onScroll` from the list's scroll events, and wrap
 * each row in `PluginRowFrame`. While the list moves the page hides and takes no touches; once it
 * settles the rows are measured again and the page lays its views over them.
 */
export function usePluginRows(input: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  /** The views this list's rows host; the first is the page's own. */
  readonly views: readonly [RowsMount["view"], ...RowsMount["view"][]];
}) {
  const overlay = useRef<ViewInstance>(null);
  const entries = useRef(new Map<string, Entry>());
  const [active, setActive] = useState<ReadonlySet<EnvironmentId>>(() => new Set());
  const [moving, setMoving] = useState(false);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [rows, setRows] = useState<ReadonlyMap<EnvironmentId, ReadonlyArray<Row>>>(() => new Map());
  const [sizes, setSizes] = useState<ReadonlyMap<EnvironmentId, Sizes>>(() => new Map());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const measure = useEffectEvent(() => {
    const target = overlay.current;
    if (target === null) return;
    target.measureInWindow((originX, originY, width, height) => {
      const pending = [...entries.current];
      const placements: Array<PluginRowPlacement & { readonly environmentId: EnvironmentId }> = [];
      let remaining = pending.length;
      const finish = () => {
        const byEnvironment = new Map<EnvironmentId, Row[]>();
        for (const environmentId of new Set(placements.map((entry) => entry.environmentId))) {
          byEnvironment.set(environmentId, [
            ...pluginRowsOnScreen(
              placements.filter((entry) => entry.environmentId === environmentId),
              { height },
              OVERSCAN,
            ),
          ]);
        }
        setViewport({ width, height });
        setRows(byEnvironment);
      };
      if (remaining === 0) return finish();
      for (const [id, entry] of pending)
        entry.node.measureInWindow((x, y, rowWidth, rowHeight) => {
          placements.push({
            id,
            ...(entry.surface === undefined || entry.surface === input.views[0]
              ? {}
              : { view: entry.surface }),
            environmentId: entry.environmentId,
            rect: { x: x - originX, y: y - originY, width: rowWidth, height: rowHeight },
            originalHeight: entry.nativeHeight,
            scope: entry.scope,
            data: entry.data,
          });
          remaining -= 1;
          if (remaining === 0) finish();
        });
    });
  });
  const settleSoon = useEffectEvent(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      setMoving(false);
      measure();
    }, SETTLE_MS);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a pending settle must not fire after the list unmounts
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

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
    }),
    [isActive, register, sizes],
  );
  const activeNow = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scroll events read whether any plugin frames these rows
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
      <View
        ref={overlay}
        pointerEvents="box-none"
        style={[StyleSheet.absoluteFill, { opacity: moving ? 0 : 1 }]}
        onLayout={() => settleSoon()}
      >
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
      </View>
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
  const frameView = useRef<ViewInstance>(null);
  const [nativeHeight, setNativeHeight] = useState(0);
  const frame = pluginRowFrame(rows.sizeOf(props.environmentId, props.id), nativeHeight);
  const dataJson = JSON.stringify([props.environmentId, props.scope, props.data]);
  const register = useEffectEvent((id: string, height: number, json: string) => {
    const node = frameView.current;
    if (node === null) return () => {};
    const [environmentId, scope, data]: [EnvironmentId, Row["scope"], Row["data"]] =
      JSON.parse(json);
    return rows.register(id, {
      environmentId,
      surface: props.surface,
      scope,
      data,
      node,
      nativeHeight: height,
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the list's row registers with the page that lays views over it, again whenever its data or height changes
  useEffect(() => register(props.id, nativeHeight, dataJson), [props.id, dataJson, nativeHeight]);
  return (
    <View
      ref={frameView}
      style={
        frame ? { paddingTop: frame.paddingTop, paddingBottom: frame.paddingBottom } : undefined
      }
    >
      <View
        style={frame?.hidden ? HIDDEN : undefined}
        accessibilityElementsHidden={frame?.hidden === true}
        importantForAccessibility={frame?.hidden ? "no-hide-descendants" : "auto"}
        onLayout={(event: LayoutChangeEvent) => {
          // A hidden row keeps the height it had, for when a replacement shows it again.
          if (!frame?.hidden) setNativeHeight(Math.round(event.nativeEvent.layout.height));
        }}
      >
        {props.children}
      </View>
    </View>
  );
}

const HIDDEN = { height: 0, overflow: "hidden", opacity: 0 } as const;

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
