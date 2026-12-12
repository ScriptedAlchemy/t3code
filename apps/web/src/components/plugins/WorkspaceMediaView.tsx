import type { WorkspaceResourceViewProps } from "@t3tools/plugin-api/ui";
import { T } from "gt-react";
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { randomUUID } from "~/lib/utils";
import { useWorkspaceHost } from "./workspaceHostContext";
import {
  createWorkspaceMediaSession,
  type WorkspaceMediaEvents,
  type WorkspaceMediaSource,
} from "./workspaceMediaSession";

export function WorkspaceMediaView(
  props: WorkspaceResourceViewProps & {
    readonly label: string;
    readonly source: WorkspaceMediaSource;
    readonly sourceKey: string;
  },
) {
  const host = useWorkspaceHost();
  const source = useStableCallback((canvas: HTMLCanvasElement, events: WorkspaceMediaEvents) =>
    props.source(canvas, events),
  );
  const readLabel = useStableCallback(() => props.label);
  const [session] = useState(() => createWorkspaceMediaSession(source, props.label, readLabel));
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const label = state.label;
  const [resource] = useState(props.resource);
  const { captures, connection, canCapture, canReadScreens } = host;
  const image = state.image;
  const notify = useStableCallback(
    (observation: Parameters<NonNullable<typeof props.onObservationChange>>[0]) => {
      props.onObservationChange?.(observation);
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases this mounted observer and fences pending image encoding before any replacement scope can use it
  useLayoutEffect(() => () => session.suspend(), [session]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts or pauses the existing media transport while preserving this view's last painted canvas
  useLayoutEffect(() => {
    if (canReadScreens) session.start(props.live === true, props.sourceKey);
    else session.suspend();
  }, [session, props.live, props.sourceKey, canReadScreens]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes only a frozen host-owned image reference; resuming invalidates it synchronously in the media owner
  useEffect(() => {
    if (!image || !connection || !canCapture || !canReadScreens) {
      notify(null);
      return;
    }
    const captured = captures.capture({
      id: randomUUID(),
      resource,
      label,
      text: "",
      image,
      connection,
      isCurrent: () => session.isCurrentImage(image),
    });
    notify(captured?.observation ?? null);
    return () => {
      if (captured) captures.revoke(captured.observation.id);
      notify(null);
    };
  }, [captures, connection, canCapture, canReadScreens, image, resource, label, session, notify]);
  const mountCanvas = (element: HTMLDivElement | null) => {
    if (!element) return;
    element.append(session.canvas);
    return () => session.canvas.remove();
  };
  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      onPointerDownCapture={session.pause}
      onWheelCapture={session.pause}
      onKeyDownCapture={session.pause}
    >
      <div className="border-b px-3 py-2 text-xs text-muted-foreground">{label}</div>
      <div className="px-3 py-2 text-xs text-muted-foreground" role="status">
        {state.status === "paused" ? (
          !state.hasFrame ? (
            <T>No frame is available yet. Resume to view this screen.</T>
          ) : state.captureFailed ? (
            <T>This frame can be viewed but couldn't be attached.</T>
          ) : image ? (
            <T>Paused frame</T>
          ) : (
            <T>Preparing this frame…</T>
          )
        ) : state.status === "unavailable" ? (
          <T>This screen is unavailable. Open its existing session to continue.</T>
        ) : state.status === "disconnected" ? (
          <T>The screen disconnected. Showing its last available frame.</T>
        ) : state.hasFrame ? (
          <T>Pause to attach this frame</T>
        ) : (
          <T>Loading screen…</T>
        )}
      </div>
      <div
        ref={mountCanvas}
        role="img"
        aria-label={label}
        className="min-h-0 flex-1 overflow-hidden bg-black"
      />
    </div>
  );
}
