import type { CommandOutputView } from "@t3tools/client-runtime/state/command-output";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { TERMINAL_PALETTES, terminalOutputSpans } from "@t3tools/shared/terminalOutput";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { T, Var, useGT } from "gt-react";
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

import { useViewportSize } from "../../hooks/useViewportSize";
import { cn } from "../../lib/utils";
import { observeResize } from "../../lib/observeResize";
import { useTheme } from "../../hooks/useTheme";
import { serverEnvironment } from "../../state/server";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import type { TurnItemSource } from "./timelineRowContext";

const FOLLOW_SLACK_PX = 8;

const commandOutputStreamingAtomFamily = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .commandOutputStreaming === true,
  ).pipe(Atom.withLabel(`web-command-output-streaming:${environmentId}`)),
);

export function useCommandOutputStreaming(environmentId: EnvironmentId): boolean {
  return useAtomValue(commandOutputStreamingAtomFamily(environmentId));
}

/**
 * Output of one expanded command row: streams while the command runs, then
 * shows its final output. Mount it only when `useCommandOutputStreaming` holds
 * or a `source` serves the output.
 * It subscribes only while mounted, so collapsed rows and other threads receive nothing.
 */
export function CommandOutputPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly resizable?: "compact" | "full";
  readonly source?: TurnItemSource["commandOutput"] | undefined;
  readonly onOutputChange?:
    | ((output: { readonly text: string; readonly truncated: boolean } | null) => void)
    | undefined;
  readonly live?: boolean | undefined;
}) {
  const input = { threadId: props.threadId, itemId: props.itemId };
  const { data, error } = useEnvironmentQuery<CommandOutputView, unknown>(
    props.source
      ? props.source(input)
      : orchestrationEnvironment.v2.commandOutput({ environmentId: props.environmentId, input }),
  );
  const [held, setHeld] = useState(data);
  if (props.live !== undefined && data !== held && (props.live || held === null)) setHeld(data);
  const displayed = props.live === false ? held : data;
  const [height, setHeight] = useState<number>();
  const scrollRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const text = displayed?.output.text ?? "";
  const { resolvedTheme } = useTheme();
  const onOutputChange = props.onOutputChange;
  const output = onOutputChange ? (displayed?.output ?? null) : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- exposes only the mounted output's current snapshot to its host capture owner
  useEffect(() => {
    if (!onOutputChange) return;
    onOutputChange(output);
    return () => onOutputChange(null);
  }, [onOutputChange, output]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pins the output scroller's scrollTop to the bottom after each commit while the user follows
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element && followRef.current) element.scrollTop = element.scrollHeight;
  });

  if (text.length === 0) {
    if (error) {
      return (
        <div className="text-destructive">
          <T>
            Couldn&apos;t load output: <Var>{error}</Var>
          </T>
        </div>
      );
    }
    if (displayed === null) {
      return (
        <div className="text-muted-foreground italic">
          <T>Loading output…</T>
        </div>
      );
    }
    return displayed?.running ? null : (
      <div className="text-muted-foreground italic">
        <T>No output.</T>
      </div>
    );
  }
  // Parse after all hooks to preserve the text/theme compiler cache.
  const spans = terminalOutputSpans(text, TERMINAL_PALETTES[resolvedTheme]);
  return (
    <>
      <div
        ref={scrollRef}
        onScroll={(event) => {
          const element = event.currentTarget;
          followRef.current =
            element.scrollHeight - element.scrollTop - element.clientHeight <= FOLLOW_SLACK_PX;
        }}
        className={cn(
          "overflow-auto text-muted-foreground",
          props.resizable === "compact" ? "max-h-16 whitespace-pre" : "max-h-80",
          height !== undefined && "max-h-[60dvh]",
        )}
        style={{ height }}
      >
        {displayed?.output.truncated ? (
          <div className="italic">
            <T>Earlier output not shown</T>
          </div>
        ) : null}
        {spans.map((span, index) =>
          span.style === null ? (
            span.text
          ) : (
            // Spans never reorder and are rebuilt on each update.
            // oxlint-disable-next-line react/no-array-index-key
            <span key={index} style={span.style}>
              {span.text}
            </span>
          ),
        )}
      </div>
      {props.resizable ? <OutputResizeHandle output={scrollRef} onResize={setHeight} /> : null}
    </>
  );
}

const MIN_OUTPUT_HEIGHT = 16;
const MAX_OUTPUT_HEIGHT = 640;

function OutputResizeHandle({
  output,
  onResize,
}: {
  output: RefObject<HTMLDivElement | null>;
  onResize: (height: number | undefined) => void;
}) {
  const gt = useGT();
  const drag = useRef<{ id: number; offset: number } | null>(null);
  const [height, setHeight] = useState(MIN_OUTPUT_HEIGHT);
  const [minHeight, setMinHeight] = useState(MIN_OUTPUT_HEIGHT);
  const viewport = useViewportSize();
  const maxHeight = Math.min(MAX_OUTPUT_HEIGHT, Math.floor(viewport.height * 0.6));
  const resize = (next: number) => onResize(Math.max(minHeight, Math.min(maxHeight, next)));
  const label = gt`Resize command output`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- track the actual panel size, including any horizontal scrollbar, for keyboard resizing
  useLayoutEffect(() => {
    const log = output.current;
    if (!log) return;
    const measure = () => {
      setHeight(log.offsetHeight);
      setMinHeight(MIN_OUTPUT_HEIGHT + log.offsetHeight - log.clientHeight);
    };
    measure();
    return observeResize(log, measure);
  }, [output]);

  return (
    <div
      role="separator"
      aria-orientation="horizontal"
      aria-label={label}
      aria-valuemin={minHeight}
      aria-valuemax={Math.max(height, maxHeight)}
      aria-valuenow={height}
      tabIndex={0}
      className="group -mx-3 -mb-1.5 flex h-3 cursor-row-resize touch-none items-center justify-center outline-none select-none any-pointer-coarse:h-5"
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current || !output.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, offset: event.clientY - output.current.offsetHeight };
      }}
      onPointerMove={(event) => {
        if (drag.current?.id === event.pointerId) resize(event.clientY - drag.current.offset);
      }}
      onLostPointerCapture={(event) => {
        if (drag.current?.id === event.pointerId) drag.current = null;
      }}
      onDoubleClick={() => onResize(undefined)}
      onKeyDown={(event) => {
        switch (event.key) {
          case "ArrowUp":
            resize(height - 16);
            break;
          case "ArrowDown":
            resize(height + 16);
            break;
          case "Home":
            resize(minHeight);
            break;
          case "End":
            resize(maxHeight);
            break;
          case "Enter":
            onResize(undefined);
            break;
          default:
            return;
        }
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <span
        aria-hidden
        className="h-0.5 w-8 rounded-full bg-muted-foreground/35 group-hover:bg-muted-foreground group-focus-visible:bg-primary group-active:bg-primary"
      />
    </div>
  );
}
